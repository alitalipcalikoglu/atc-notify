import addressparser from 'nodemailer/lib/addressparser';
import { ApiKeyAuth as CoreApiKeyAuth } from '@atc-web/atc-service-core/auth';
import { ConfigError, EnvReader, parseApiKeys, parseAudit, parseTrustedProxies } from '@atc-web/atc-service-core/config';
import { WebhookOutClient } from '@atc-web/atc-service-core/events';

/** @typedef {import('./types.js').ApiKey} ApiKey */

export { ConfigError };

/**
 * Validated service configuration. Build with {@link Config.fromEnv}; the constructor takes
 * already-validated values (tests use it directly through `fromEnv` as well).
 */
export class Config {
  static MIN_SECRET_LENGTH = 32;

  // Stage 6.2: single source of truth for the two shutdown-timer margins, so `application.js`
  // never re-derives this arithmetic by hand (that duplication is exactly how the Stage 6.1
  // forceExitMs bug — sized off LOCK_TTL_MS instead of the real call ceiling — happened in the
  // first place). `externalCallCeiling < drainMs < forceExitMs` holds unconditionally for any
  // valid call ceiling — the margins are fixed, not operator-configurable — so there is no invalid
  // combination for config validation to reject here; `test/config.test.js` locks the ordering in.
  static DRAIN_MARGIN_MS = 5_000;
  static FORCE_EXIT_MARGIN_MS = 10_000;
  /** Attachment types allowed by default; `ATTACHMENT_MIME_TYPES` replaces the list. */
  static DEFAULT_ATTACHMENT_MIME_TYPES = ['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'text/plain', 'text/csv', 'application/zip',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'];

  /** @param {import('./types.js').ConfigValues} values */
  constructor(values) {
    this.port = values.port;
    this.host = values.host;
    this.logLevel = values.logLevel;
    this.trustedProxies = values.trustedProxies;
    this.tls = values.tls;
    this.audit = values.audit;
    this.auditDrainMs = values.auditDrainMs;
    this.bodyLimit = values.bodyLimit;
    this.dbPath = values.dbPath;
    this.dbBackupDir = values.dbBackupDir;
    this.apiKeys = values.apiKeys;
    this.smtpUrl = values.smtpUrl;
    this.smtpFrom = values.smtpFrom;
    this.maxAttempts = values.maxAttempts;
    this.backoffBaseMs = values.backoffBaseMs;
    this.backoffCapMs = values.backoffCapMs;
    this.workerConcurrency = values.workerConcurrency;
    this.workerPollMs = values.workerPollMs;
    this.lockTtlMs = values.lockTtlMs;
    this.heartbeatMs = values.heartbeatMs;
    this.retentionDays = values.retentionDays;
    this.rateLimitMax = values.rateLimitMax;
    this.bounceWebhookSecret = values.bounceWebhookSecret;
    this.softBounceLimit = values.softBounceLimit;
    this.softBounceWindowDays = values.softBounceWindowDays;
    this.dailySendLimit = values.dailySendLimit;
    this.keyDailyLimits = values.keyDailyLimits;
    this.recipientHourlyLimit = values.recipientHourlyLimit;
    this.unsubscribe = values.unsubscribe;
    this.maxScheduleDays = values.maxScheduleDays;
    this.media = values.media;
    this.maxAttachmentBytes = values.maxAttachmentBytes;
    this.attachmentMimeTypes = values.attachmentMimeTypes;
    this.webhookOut = values.webhookOut;
    Object.freeze(this);
  }

  /**
   * Shutdown timers derived from the real worst-case external call duration (not `lockTtlMs` — see
   * the Stage 6.1 fix in `application.js` for why the lease TTL is the wrong basis once a heartbeat
   * decouples call duration from lease renewal). Callers pass the same `callCeilingMs`
   * (`EmailChannel.SMTP_WORST_CASE_MS`) they use to size the
   * worker's own drain wait. The worker drain stops waiting at `drainMs`; the audit backlog may then
   * keep being delivered for `auditDrainMs`; the process force-exits at `forceExitMs` = call ceiling +
   * audit drain + margin. PM2's `kill_timeout` must exceed `forceExitMs`.
   * @param {number} callCeilingMs
   */
  shutdownTimers(callCeilingMs) {
    return { drainMs: callCeilingMs + Config.DRAIN_MARGIN_MS, forceExitMs: callCeilingMs + this.auditDrainMs + Config.FORCE_EXIT_MARGIN_MS };
  }

  /**
   * Parse and validate environment variables. Throws {@link ConfigError} on the first problem.
   * @param {NodeJS.ProcessEnv} [env]
   * @returns {Config}
   */
  static fromEnv(env = process.env) {
    const r = new EnvReader(env);

    const smtpUrl = r.required('SMTP_URL');
    if (smtpUrl !== 'json:' && !/^smtps?:\/\//.test(smtpUrl)) {
      throw new ConfigError('SMTP_URL must start with smtp://, smtps:// or be "json:"');
    }
    // `docker run --env-file` keeps the quotes of `SMTP_FROM="Name <user@host>"`; `node --env-file` drops them.
    const smtpFrom = r.required('SMTP_FROM').replace(/^(["'])([^"']*)\1$/, '$2');
    if (/[\r\n]/.test(smtpFrom)) throw new ConfigError('SMTP_FROM must be a single line');
    const senders = addressparser(smtpFrom, { flatten: true });
    if (senders.length !== 1 || !senders[0].address?.includes('@')) throw new ConfigError('SMTP_FROM must be one address, as user@host or Name <user@host>');

    const certPath = r.optional('TLS_CERT_PATH');
    const keyPath = r.optional('TLS_KEY_PATH');
    if (Boolean(certPath) !== Boolean(keyPath)) throw new ConfigError('TLS_CERT_PATH and TLS_KEY_PATH must be set together');

    const backoffBaseMs = r.integer('BACKOFF_BASE_MS', 5_000, { min: 100 });
    const backoffCapMs = r.integer('BACKOFF_CAP_MS', 3_600_000, { min: backoffBaseMs });
    // Bounded (Stage 6): ecosystem.config.cjs's kill_timeout is a static value derived from this
    // ceiling — see its comment for why an unbounded LOCK_TTL_MS would defeat that derivation.
    const lockTtlMs = r.integer('LOCK_TTL_MS', 30_000, { min: 5_000, max: 600_000 });
    // Stage 6: lease ownership. heartbeatMs must stay well under lockTtlMs — a single missed
    // heartbeat (event loop stall, DB busy) must not itself be enough to lose the lock. The
    // heartbeat is what actually protects a long SMTP send (it renews the lock every heartbeatMs
    // regardless of how long the call takes) — see README's "Clock model".
    const heartbeatMs = r.integer('HEARTBEAT_MS', 10_000, { min: 250 });
    if (heartbeatMs >= lockTtlMs) throw new ConfigError('HEARTBEAT_MS must be less than LOCK_TTL_MS');

    const apiKeys = Config.#parseApiKeys(r.required('NOTIFY_API_KEYS'));
    const bounceWebhookSecret = r.optional('BOUNCE_WEBHOOK_SECRET') || null;
    if (bounceWebhookSecret && bounceWebhookSecret.length < Config.MIN_SECRET_LENGTH) throw new ConfigError(`BOUNCE_WEBHOOK_SECRET must be at least ${Config.MIN_SECRET_LENGTH} characters`);
    /** @type {Record<string, number>} */
    const keyDailyLimits = {};
    for (const part of (r.optional('KEY_DAILY_LIMIT') || '').split(',').map((x) => x.trim()).filter(Boolean)) {
      const m = /^([^=\s]+)=(\d{1,9})$/.exec(part);
      if (!m) throw new ConfigError(`KEY_DAILY_LIMIT entry "${part}" must look like keyId=number`);
      if (!apiKeys.some((k) => k.id === m[1])) throw new ConfigError(`KEY_DAILY_LIMIT names "${m[1]}", which is not a key in NOTIFY_API_KEYS`);
      keyDailyLimits[m[1]] = Number(m[2]);
    }
    // https only; http needs ALLOW_INSECURE_URLS=true (a local install), see EnvReader#url.
    const publicBaseUrl = r.url('PUBLIC_BASE_URL');
    const unsubscribeSecret = r.optional('UNSUBSCRIBE_SECRET');
    if (Boolean(publicBaseUrl) !== Boolean(unsubscribeSecret)) throw new ConfigError('PUBLIC_BASE_URL and UNSUBSCRIBE_SECRET must be set together');
    if (publicBaseUrl && !/^https?:\/\/[^\s/]+(\/[^\s]*)?$/.test(publicBaseUrl)) throw new ConfigError('PUBLIC_BASE_URL must be an absolute http(s) URL');
    if (unsubscribeSecret && unsubscribeSecret.length < Config.MIN_SECRET_LENGTH) throw new ConfigError(`UNSUBSCRIBE_SECRET must be at least ${Config.MIN_SECRET_LENGTH} characters`);
    const attachmentMimeTypes = r.list('ATTACHMENT_MIME_TYPES', Config.DEFAULT_ATTACHMENT_MIME_TYPES.join(','));
    for (const m of attachmentMimeTypes) if (!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(m)) throw new ConfigError(`ATTACHMENT_MIME_TYPES entry "${m}" is not a MIME type`);

    return new Config({
      port: r.port('PORT', 3001),
      host: r.optional('HOST') || '0.0.0.0',
      logLevel: r.optional('LOG_LEVEL') || 'info',
      trustedProxies: parseTrustedProxies(r),
      tls: certPath ? { certPath, keyPath } : null,
      audit: parseAudit(r),
      auditDrainMs: r.duration('AUDIT_DRAIN_MS', 5_000, { min: 0, max: 60_000 }),
      bodyLimit: r.integer('BODY_LIMIT', 65_536, { min: 1_024 }),
      dbPath: r.optional('DB_PATH') || './data/notify.db',
      dbBackupDir: r.optional('DB_BACKUP_DIR') || undefined,
      apiKeys,
      smtpUrl,
      smtpFrom,
      maxAttempts: r.integer('MAX_ATTEMPTS', 16, { min: 1, max: 50 }),
      backoffBaseMs,
      backoffCapMs,
      workerConcurrency: r.integer('WORKER_CONCURRENCY', 5, { min: 1, max: 100 }),
      workerPollMs: r.integer('WORKER_POLL_MS', 500, { min: 50 }),
      lockTtlMs,
      heartbeatMs,
      retentionDays: r.integer('RETENTION_DAYS', 30, { min: 1 }),
      rateLimitMax: r.integer('RATE_LIMIT_MAX', 600, { min: 1 }),
      bounceWebhookSecret,
      softBounceLimit: r.integer('SOFT_BOUNCE_LIMIT', 3, { min: 1, max: 100 }),
      softBounceWindowDays: r.integer('SOFT_BOUNCE_WINDOW_DAYS', 30, { min: 1, max: 365 }),
      dailySendLimit: r.integer('DAILY_SEND_LIMIT', 0, { min: 0 }),
      keyDailyLimits,
      recipientHourlyLimit: r.integer('RECIPIENT_HOURLY_LIMIT', 20, { min: 0 }),
      unsubscribe: publicBaseUrl ? { secret: /** @type {string} */ (unsubscribeSecret), baseUrl: publicBaseUrl } : null,
      maxScheduleDays: r.integer('MAX_SCHEDULE_DAYS', 30, { min: 1, max: 365 }),
      media: Config.#parsePeer(r, 'MEDIA'),
      maxAttachmentBytes: r.integer('MAX_ATTACHMENT_BYTES', 10 * 1024 * 1024, { min: 1_024, max: 100 * 1024 * 1024 }),
      attachmentMimeTypes,
      webhookOut: WebhookOutClient.parseEnv(r, { timeoutMs: 10_000, maxTimeoutMs: 30_000, minKeyLength: Config.MIN_SECRET_LENGTH }),
    });
  }

  /**
   * `<PREFIX>_URL` + `<PREFIX>_API_KEY` (both or neither; https only unless `ALLOW_INSECURE_URLS=true`)
   * and `<PREFIX>_TIMEOUT_MS` (default 10 000, 500..30 000). Null when the peer is not configured.
   * @param {EnvReader} r @param {string} prefix
   * @returns {{ url: string, apiKey: string, timeoutMs: number }|null}
   */
  static #parsePeer(r, prefix) {
    const url = r.url(`${prefix}_URL`);
    const apiKey = r.optional(`${prefix}_API_KEY`);
    if (!url && !apiKey) return null;
    if (!url || !apiKey) throw new ConfigError(`${prefix}_URL and ${prefix}_API_KEY must be set together`);
    if (apiKey.length < Config.MIN_SECRET_LENGTH) throw new ConfigError(`${prefix}_API_KEY must be at least ${Config.MIN_SECRET_LENGTH} characters`);
    return { url, apiKey, timeoutMs: r.integer(`${prefix}_TIMEOUT_MS`, 10_000, { min: 500, max: 30_000 }) };
  }

  /**
   * Parse `id:secret,id2:secret2`.
   * @param {string} raw
   * @returns {ApiKey[]}
   */
  static #parseApiKeys(raw) {
    return /** @type {import('./types.js').ApiKey[]} */ (parseApiKeys(raw, 'NOTIFY_API_KEYS', { roles: [...CoreApiKeyAuth.ROLES], minSecretLength: Config.MIN_SECRET_LENGTH }));
  }
}
