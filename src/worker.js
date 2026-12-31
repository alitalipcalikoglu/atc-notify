import { setTimeout as sleep } from 'node:timers/promises';

/** @typedef {import('@atc-web/atc-service-core/outbox').Outbox} Outbox */
/** @typedef {import('./queue.js').Queue} Queue */
/** @typedef {import('./heartbeat-store.js').HeartbeatStore} HeartbeatStore */
/** @typedef {import('./types.js').MessageRow} MessageRow */
/** @typedef {import('./types.js').MinimalLogger} MinimalLogger */
/** @typedef {import('./channels/channel.js').Channel<any>} AnyChannel */
import { Queue as MessageQueue } from './queue.js';

/**
 * Some or all recipients were refused by the mail server; the others have the message. Who they are
 * stays out of the message and of the enumerable fields: both end up in logs and events.
 */
export class RecipientsRejectedError extends Error {
  /** @type {import('./types.js').Delivery} */
  #delivery;

  /** @param {import('./types.js').Delivery} delivery @param {string|null} providerId */
  constructor(delivery, providerId) {
    const { accepted, rejected } = delivery;
    super(`${rejected.length} of ${accepted.length + rejected.length} recipients rejected (${[...new Set(rejected.map((r) => r.error))].join(', ')})`);
    this.name = 'RecipientsRejectedError';
    this.#delivery = delivery;
    this.providerId = providerId;
    this.retryable = rejected.some((r) => !r.permanent);
  }

  get delivery() { return this.#delivery; }
}

/**
 * Background delivery loop. Claims due messages into a rolling pool (up to `concurrency` in
 * flight at any time — not a fixed batch awaited all at once, so one slow send no longer idles
 * the rest of the pool until it finishes), hands each to its channel and records the outcome.
 * Also reclaims messages whose lock expired (a previous process's crash, or this process's own
 * hung send) and purges retained history.
 *
 * Lease ownership: `claim()` (`queue.js`) hands each claimed batch a fresh `owner_token`. While a
 * send is in flight, `#startHeartbeat` renews `locked_until` every `heartbeatMs` — well inside
 * `lockTtlMs`, so a normal send, however long, never loses its lock on its own. Every write that
 * ends an attempt (`markSent`/`markFailure`) is guarded by that same `owner_token`, so a worker
 * that hung long enough to be reclaimed by someone else can never overwrite the row when it
 * eventually returns — its write simply matches zero rows and is discarded (logged, not thrown).
 * See `atc-scheduler`'s `worker.js` for the identical design, kept as an independent copy per service.
 */
export class Worker {
  static MAINTENANCE_INTERVAL_MS = 60_000;

  /**
   * @param {object} deps
   * @param {Queue} deps.queue
   * @param {HeartbeatStore} deps.presence
   * @param {AnyChannel[]} deps.channels
   * @param {MinimalLogger} deps.log
   * @param {import('./suppressions.js').SuppressionStore} [deps.suppressions]  Checked again right before sending.
   * @param {import('./send-quota.js').SendQuota} [deps.quota]  Its counters are purged with the history.
   * @param {Outbox} [deps.outbox]  Receives `message.sent` / `message.failed` in the same transaction as the status change.
   * @param {{ concurrency: number, pollMs: number, retentionDays: number, heartbeatMs: number, drainMs: number }} deps.options
   * @param {() => number} [deps.now]
   */
  constructor({ queue, presence, channels, log, options, suppressions, quota, outbox, now = Date.now }) {
    this.suppressions = suppressions ?? null;
    this.quota = quota ?? null;
    this.outbox = outbox ?? null;
    this.queue = queue;
    this.presence = presence;
    /** When the presence row was last written; it is renewed every `heartbeatMs`, not every poll. */
    this.lastBeat = -Infinity;
    this.channels = new Map(channels.map((c) => [c.name, c]));
    this.log = log;
    this.options = options;
    this.now = now;
    this.running = false;
    /** Guards claiming specifically, so shutdown can stop taking new work before it starts draining. Defaults true so `tick()` (no `start()` call) claims normally. */
    this.claiming = true;
    /** @type {Promise<void>|null} */
    this.loop = null;
    this.abort = new AbortController();
    /** @type {Set<Promise<void>>} */
    this.inFlight = new Set();
    this.lastMaintenance = 0;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.claiming = true;
    this.abort = new AbortController();
    this.recover();
    this.lastMaintenance = this.now();
    this.loop = this.#run();
    this.log.info({ concurrency: this.options.concurrency, pollMs: this.options.pollMs, heartbeatMs: this.options.heartbeatMs }, 'worker started');
  }

  /** Stop claiming new work; in-flight sends keep running until {@link stop} drains them. */
  stopClaiming() {
    this.claiming = false;
  }

  /**
   * Stop claiming (if not already) and wait for in-flight sends to finish, bounded by
   * `options.drainMs` (Stage 6.1) — under ordinary operation every in-flight send already has its
   * own real timeout (SMTP's hardcoded socket timeouts), so the drain
   * finishes well within `drainMs`. If it doesn't (a call somehow bypassed its own timeout), this
   * stops waiting and logs loudly rather than hanging the whole shutdown sequence forever — the
   * abandoned send(s) may still complete in the background and their eventual `markSent`/
   * `markFailure` write can fail against an already-closed DB after this point; that is the
   * accepted cost of never blocking shutdown indefinitely, not a silent one (logged, not thrown).
   */
  async stop() {
    if (!this.running) return;
    this.running = false;
    this.claiming = false;
    this.abort.abort();
    await this.loop;
    // The losing side of this race must be cancelled explicitly: node:timers/promises' sleep()
    // otherwise keeps its timer alive for the full drainMs even after the race already settled via
    // in-flight draining first — harmless in production (process.exit() doesn't wait on pending
    // timers) but it visibly hangs anything that inspects the event loop (tests included) for up to
    // drainMs. The abort rejection is caught, not left to become an unhandled rejection.
    const drainAbort = new AbortController();
    const outcome = await Promise.race([
      Promise.allSettled(this.inFlight).then(() => /** @type {const} */ ('drained')),
      sleep(this.options.drainMs, undefined, { signal: drainAbort.signal }).then(() => /** @type {const} */ ('timed-out')).catch(() => /** @type {const} */ ('timed-out')),
    ]);
    drainAbort.abort();
    if (outcome === 'timed-out') this.log.error({ inFlight: this.inFlight.size, drainMs: this.options.drainMs }, 'drain timed out; continuing shutdown with sends still in flight');
    this.loop = null;
    this.log.info('worker stopped');
  }

  /**
   * Messages left `processing` by a crash count as a failed attempt and follow the backoff
   * schedule. At startup this takes only rows whose lock has already run out: a younger one may belong
   * to another worker on the same database, and after a quick restart it is this process's own previous
   * life. Those wait for the in-loop sweep, which runs every poll, so a crash delays a message by at
   * most `LOCK_TTL_MS`.
   */
  recover() {
    const recovered = this.#reclaim('interrupted by restart');
    if (recovered.length) this.log.warn({ n: recovered.length }, 'recovered messages interrupted by a previous process');
  }

  /** Run exactly one maintenance + claim-and-deliver pass, awaiting everything claimed. Used by tests. */
  async tick() {
    this.#pass(this.now());
    await Promise.allSettled([...this.inFlight]);
  }

  /** @param {number} now */
  #pass(now) {
    if (now - this.lastBeat >= this.options.heartbeatMs) { this.presence.beat(now); this.lastBeat = now; }
    this.#reclaimStale();
    this.#maintenance(now);
    if (!this.claiming) return;
    const free = this.options.concurrency - this.inFlight.size;
    if (free <= 0) return;
    for (const row of this.queue.claim(free, now)) {
      const p = this.#deliver(row).finally(() => this.inFlight.delete(p));
      this.inFlight.add(p);
    }
  }

  async #run() {
    while (this.running) {
      try {
        this.#pass(this.now());
      } catch (err) {
        this.log.error({ err }, 'worker iteration failed');
      }
      try {
        await sleep(this.options.pollMs, undefined, { signal: this.abort.signal });
      } catch {
        // aborted by stop()
      }
    }
  }

  /**
   * Deliver one claimed message and persist the result.
   * @param {MessageRow} row
   */
  async #deliver(row) {
    const started = this.now();
    const ownerToken = /** @type {string} */ (row.owner_token);
    const meta = { messageId: row.id, channel: row.channel, attempt: row.attempts + 1 };
    const heartbeat = setInterval(() => {
      const ok = this.queue.heartbeat(row.id, ownerToken, this.now());
      if (!ok) this.log.warn(meta, 'heartbeat found the lock already reassigned; ownership lost mid-send');
    }, this.options.heartbeatMs).unref();
    const channel = this.channels.get(row.channel);
    try {
      if (!channel) throw Object.assign(new Error(`no channel registered for "${row.channel}"`), { retryable: false });
      // Stage 6.1: the delivery-attempt-start boundary — see Queue#reclaimExpired. If the lease is
      // already gone by this point (extremely rare: reclaimed between claim and here), don't start
      // the external call at all — a concurrent reclaim may already be retrying this same message,
      // and starting our own send too would risk a genuinely duplicate delivery for no benefit,
      // since our own result could never be recorded anyway. Stage 6.2 note: this write landing
      // does not itself prove `channel.deliver()` below ever runs — a crash in the next line is
      // still possible and is deliberately counted as a real attempt anyway (see Queue#reclaimExpired).
      if (!this.queue.markCallStarted(row.id, ownerToken, this.now())) {
        this.log.warn(meta, 'lock lost before the delivery-attempt boundary; not sending, another worker already reclaimed it');
        return;
      }
      const payload = JSON.parse(row.payload);
      if (this.suppressions) {
        // An address suppressed after the message was accepted (a bounce or complaint meanwhile) is dropped here.
        for (const field of /** @type {const} */ (['to', 'cc', 'bcc'])) if (payload[field]) payload[field] = this.suppressions.partition(payload[field], { transactional: payload.transactional === true }).allowed;
        if (!payload.to.length) throw Object.assign(new Error('every recipient is suppressed'), { retryable: false });
      }
      const providerId = await this.#send(channel, row, payload);
      const ok = this.queue.db.transaction(() => {
        const marked = this.queue.markSent(row.id, ownerToken, providerId, this.now());
        if (marked && this.outbox) this.outbox.add('message.sent', MessageQueue.eventData(/** @type {MessageRow} */ (this.queue.get(row.id, null))), { now: this.now() });
        return marked;
      });
      if (!ok) { this.log.warn(meta, 'lock lost before this delivery could be recorded; result discarded, another worker already reclaimed it'); return; }
      this.log.info({ ...meta, providerId, durationMs: this.now() - started }, 'delivered');
    } catch (err) {
      const message = channel ? channel.describe(err) : String(err);
      const retryable = /** @type {{ retryable?: boolean }} */ (err)?.retryable === false ? false : channel ? channel.isRetryable(err) : false;
      const updated = this.queue.db.transaction(() => {
        const { delivery, providerId } = err instanceof RecipientsRejectedError ? err : { delivery: undefined, providerId: null };
        const u = this.queue.markFailure(row, ownerToken, message, { final: !retryable, now: this.now(), delivery, providerId });
        if (u?.status === 'failed' && this.outbox) this.outbox.add('message.failed', MessageQueue.eventData(u), { now: this.now() });
        return u;
      });
      if (!updated) { this.log.warn(meta, 'lock lost before this failure could be recorded; result discarded, another worker already reclaimed it'); return; }
      const level = updated.status === 'failed' ? 'error' : 'warn';
      // Never `err` itself: a mail server's reply, on several of its fields, repeats the address.
      this.log[level]({ ...meta, error: message, stack: Worker.#frames(err), status: updated.status, nextAttemptAt: updated.next_attempt_at }, 'delivery failed');
    } finally {
      clearInterval(heartbeat);
    }
  }

  /** Where an error that is not a mail server's answer came from, without its message. @param {unknown} err */
  static #frames(err) {
    if (!(err instanceof Error) || err instanceof RecipientsRejectedError || 'response' in err) return undefined;
    return err.stack?.split('\n').filter((l) => l.startsWith('    at ')).join('\n');
  }

  /**
   * One attempt for the recipients nobody has settled yet. The message counts as sent only when every
   * one of them was accepted; a refusal is an error that carries who got it and who did not, so the next
   * attempt goes to the deferred ones alone.
   * @param {AnyChannel} channel @param {MessageRow} row @param {import('./types.js').EmailPayload} payload
   * @returns {Promise<string|null>}
   */
  async #send(channel, row, payload) {
    const before = MessageQueue.delivery(row);
    const refused = before.rejected.filter((r) => r.permanent);
    const skip = [...before.accepted, ...refused.map((r) => r.email)];
    const due = [...payload.to, ...(payload.cc ?? []), ...(payload.bcc ?? [])].filter((r) => !skip.includes(r));
    // Whoever was still due may have been suppressed since the last attempt.
    const result = due.length ? await channel.deliver(row.id, payload, skip) : { providerId: row.provider_id, rejected: [] };
    const rejected = [...refused, ...result.rejected];
    if (!rejected.length) return result.providerId;
    const names = new Set(result.rejected.map((r) => r.email));
    throw new RecipientsRejectedError({ accepted: [...before.accepted, ...due.filter((r) => !names.has(r))], rejected }, result.providerId);
  }

  /** In-loop counterpart to {@link recover}: catches a message whose lock expired without a heartbeat, without waiting for a restart. */
  #reclaimStale() {
    const recovered = this.#reclaim('lease expired');
    if (recovered.length) this.log.warn({ n: recovered.length }, 'reclaimed messages whose lock expired without a heartbeat');
  }

  /** Take back messages with an expired lease; one that has no attempt left fails, which subscribers are told like any other failure. @param {string} error */
  #reclaim(error) {
    const now = this.now();
    return this.queue.reclaimExpired(now, error, (row) => { this.outbox?.add('message.failed', MessageQueue.eventData(row), { now }); });
  }

  /** @param {number} now */
  #maintenance(now) {
    if (now - this.lastMaintenance < Worker.MAINTENANCE_INTERVAL_MS) return;
    this.lastMaintenance = now;
    const purged = this.queue.purge(now - this.options.retentionDays * 86_400_000);
    if (purged) this.log.info({ purged }, 'purged finished messages past retention');
    this.quota?.purge(now);
    this.suppressions?.purge(now);
    this.outbox?.prune(now - this.options.retentionDays * 86_400_000);
    const staleHeartbeats = this.presence.purgeStale(now, Worker.MAINTENANCE_INTERVAL_MS * 5);
    if (staleHeartbeats) this.log.debug({ staleHeartbeats }, 'purged stale worker_heartbeat rows');
  }
}
