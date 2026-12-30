import { NotifyApi } from './app.js';
import { AuditClient } from '@atc-web/atc-service-core/audit';
import { readServiceVersion } from '@atc-web/atc-service-core/fastify';
import { Lifecycle } from '@atc-web/atc-service-core/lifecycle';
import { ConsoleLogger } from '@atc-web/atc-service-core/log';
import { EmailChannel } from './channels/email.js';
import { Config } from './config.js';
import { Database } from './db.js';
import { HeartbeatStore } from './heartbeat-store.js';
import { MediaClient } from './net/media-client.js';
import { WebhookPublisher } from './net/webhook-publisher.js';
import { Outbox } from './outbox.js';
import { Backoff, Queue } from './queue.js';
import { TemplateRegistry } from './templates/registry.js';
import { TemplateStore } from './templates/template-store.js';
import { Worker } from './worker.js';
import { SendQuota } from './send-quota.js';
import { SuppressionStore } from './suppressions.js';
import { UnsubscribeLinks } from './unsubscribe.js';

/** @typedef {'combined'|'api'|'worker'} Role */

/**
 * Composition root: wires configuration, storage, channels, HTTP API and worker together
 * and owns the process lifecycle (start, signals, graceful shutdown).
 *
 * `role` (Stage 6) picks which of the two runtimes this process actually runs — see `atc-scheduler`'s
 * `Application` module doc for the identical reasoning (`'combined'` default, `'api'`: HTTP only
 * no `Worker`, `'worker'`: `Worker` only no HTTP listener at all). Notify's `/ready` and `/metrics`
 * were already DB-backed before this stage (never read an in-process `Worker` field), so the API
 * role needed no readiness/stats rework beyond the additive `worker_heartbeat` presence signal.
 */
export class Application {
  /** How often due outbox events are pushed to atc-webhook-out. */
  static PUBLISH_MS = 2_000;

  /**
   * @param {Config} config
   * @param {{ role?: Role }} [opts]
   */
  constructor(config, { role = 'combined' } = {}) {
    this.config = config;
    this.role = role;
    this.version = readServiceVersion(import.meta.url);
    this.audit = new AuditClient({ target: config.audit });
    this.db = new Database(config.dbPath, { backupDir: config.dbBackupDir });
    this.presence = new HeartbeatStore(this.db);
    this.queue = new Queue(this.db, {
      maxAttempts: config.maxAttempts,
      lockTtlMs: config.lockTtlMs,
      backoff: new Backoff(config.backoffBaseMs, config.backoffCapMs),
    });
    this.templateStore = new TemplateStore(this.db);
    this.templates = TemplateRegistry.withDefaults(this.templateStore);
    this.suppressions = new SuppressionStore(this.db, { softBounceLimit: config.softBounceLimit, softBounceWindowMs: config.softBounceWindowDays * 86_400_000 });
    this.quota = new SendQuota(this.db, { dailyDefault: config.dailySendLimit, perKey: config.keyDailyLimits, recipientHourly: config.recipientHourlyLimit });
    this.unsubscribe = config.unsubscribe ? new UnsubscribeLinks(config.unsubscribe) : null;
    this.outbox = new Outbox(this.db, { enabled: config.webhookOut !== null });
    this.publisher = config.webhookOut ? new WebhookPublisher(config.webhookOut) : null;
    /** The outbox delivery pass in flight, awaited at shutdown. @type {Promise<unknown>} */
    this.publishing = Promise.resolve();
    /** @type {NodeJS.Timeout|null} */
    this.publishTimer = null;
    this.media = config.media ? new MediaClient(config.media) : null;
    this.channels = [new EmailChannel({
      templates: this.templates, from: config.smtpFrom, smtpUrl: config.smtpUrl, unsubscribe: this.unsubscribe,
      media: this.media, attachmentLimits: { maxBytes: config.maxAttachmentBytes, mimeTypes: config.attachmentMimeTypes },
    })];
    /** @type {import('fastify').FastifyInstance|null} */
    this.app = null;
    /** @type {Worker|null} */
    this.worker = null;
    /** @type {(reason: string) => Promise<void>} */
    this.shutdown = async () => {};
  }

  /**
   * Build from `process.env`; exits the process with a readable message on bad configuration.
   * @param {{ role?: Role }} [opts]
   */
  static fromEnv(opts) {
    try {
      return new Application(Config.fromEnv(), opts);
    } catch (err) {
      if (err instanceof Error && err.name === 'ConfigError') {
        console.error(`configuration error: ${err.message}`);
        process.exit(1);
      }
      throw err;
    }
  }

  async start() {
    const { config, role } = this;
    const runsApi = role !== 'worker';
    const runsWorker = role !== 'api';

    /** @type {import('./types.js').MinimalLogger} */
    let log = new ConsoleLogger({ level: /** @type {any} */ (config.logLevel) });

    // Stage 6.1: the worst-case duration of one real call — not LOCK_TTL_MS (the lease TTL, now
    // decoupled from call duration by the heartbeat) — is what bounds both the worker's own drain
    // wait and the process-wide force-exit timer below. v1.37: a delivery may first fetch
    // attachments (bounded by ATTACHMENT_WORST_CASE_MS), and an outbox delivery to atc-webhook-out
    // in flight at shutdown adds its own timeout.
    const callCeilingMs = Application.callCeilingMs(config);
    const { drainMs, forceExitMs } = config.shutdownTimers(callCeilingMs);

    if (runsWorker) {
      this.worker = new Worker({
        queue: this.queue,
        presence: this.presence,
        channels: this.channels,
        suppressions: this.suppressions,
        quota: this.quota,
        outbox: this.outbox,
        log: log.child({ component: 'worker' }),
        options: { concurrency: config.workerConcurrency, pollMs: config.workerPollMs, retentionDays: config.retentionDays, heartbeatMs: config.heartbeatMs, drainMs },
      });
    }

    /** @type {(() => (void|Promise<void>))[]} */
    const steps = [];

    if (runsApi) {
      const api = new NotifyApi({ config, audit: this.audit, queue: this.queue, presence: this.presence, templates: this.templates, templateStore: this.templateStore, channels: this.channels, suppressions: this.suppressions, quota: this.quota, unsubscribe: this.unsubscribe, outbox: this.outbox, version: this.version });
      const app = await api.build();
      this.app = app;
      log = app.log;
      if (this.worker) this.worker.log = app.log.child({ component: 'worker' });
    }

    // Shutdown order (Stage 6 fix): stop claiming new work first, then stop HTTP intake, THEN
    // drain whatever the worker already had in flight, THEN close the channels (only meaningful
    // once nothing is still sending through them), THEN flush audit, THEN close the DB. Audit
    // used to flush before the worker drained — see `atc-scheduler`'s `application.js` for the full
    // reasoning (identical fix, same bug class). `worker.stop()` now has its own bounded drain
    // wait (`drainMs` above, Stage 6.1) strictly shorter than `forceExitMs` below, so a stuck drain
    // logs and moves on to the remaining steps before the whole process gets force-killed.
    if (this.worker) steps.push(() => /** @type {Worker} */ (this.worker).stopClaiming());
    if (this.app) steps.push(() => this.app?.close());
    if (this.worker) steps.push(() => /** @type {Worker} */ (this.worker).stop());
    steps.push(() => { for (const ch of this.channels) ch.close(); });
    // The outbox publisher runs where the worker runs; the pass in flight finishes (bounded by WEBHOOK_OUT_TIMEOUT_MS) before audit drains.
    steps.push(async () => { if (this.publishTimer) clearInterval(this.publishTimer); this.publishTimer = null; await this.publishing; });
    steps.push(async () => { const left = await this.audit.drain({ timeoutMs: config.auditDrainMs }); if (left.pending) log.warn(left, 'audit backlog not delivered within AUDIT_DRAIN_MS; the remaining events are lost'); });
    steps.push(() => this.audit.close());
    steps.push(() => this.db.close());

    // Stage 6.1 fix: previously `config.lockTtlMs + 10_000` — the lease TTL, not the call
    // duration. With the heartbeat, a legitimate call can run far longer than LOCK_TTL_MS, so
    // bounding shutdown by LOCK_TTL_MS could force-exit while a healthy, still-heartbeating send
    // was genuinely still in flight. Bounding it by the real worst-case call duration instead
    // (same `callCeilingMs` the worker's own drain uses, plus a larger margin) fixes that.
    const { shutdown } = Lifecycle.install({ forceExitMs, log, steps });
    this.shutdown = shutdown;
    this.audit.logger = log;
    this.audit.start();

    if (this.app) {
      await this.app.listen({ port: config.port, host: config.host });
      this.app.log.info({ tls: config.tls !== null, role }, config.tls ? 'serving HTTPS' : 'serving plain HTTP, terminate TLS at a reverse proxy');
    } else {
      log.info({ role }, 'worker-only process: no HTTP listener');
    }
    if (this.worker) this.worker.start();
    if (runsWorker && this.publisher) {
      const publisher = this.publisher;
      const publishLog = log.child({ component: 'outbox' });
      let busy = false;
      const publish = () => {
        if (busy) return;
        busy = true;
        this.publishing = this.outbox.publishDue(publisher, publishLog).catch((err) => publishLog.error({ err }, 'outbox delivery failed')).finally(() => { busy = false; });
      };
      this.publishTimer = setInterval(publish, Application.PUBLISH_MS);
      this.publishTimer.unref();
      publish();
    }
    if (process.send) process.send('ready'); // PM2 wait_ready
  }

  /**
   * The longest operation shutdown may have to wait for: one delivery (attachments + SMTP) plus,
   * when delivery events are on, one outbox push to atc-webhook-out.
   * @param {Config} config
   */
  static callCeilingMs(config) {
    return EmailChannel.WORST_CASE_MS + (config.webhookOut?.timeoutMs ?? 0);
  }
}
