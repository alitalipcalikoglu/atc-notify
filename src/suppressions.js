import { Cursor, Page } from '@atc-web/atc-service-core/pagination';

/** @typedef {import('./db.js').Database} Database */
/** @typedef {'hard_bounce'|'complaint'|'soft_bounce'|'unsubscribe'|'manual'} SuppressionReason */

/**
 * @typedef {object} SuppressionRow
 * @property {string} email
 * @property {SuppressionReason} reason
 * @property {string} source
 * @property {string|null} note
 * @property {number} created_at
 */

/**
 * Addresses that must not receive mail. Fed by bounce and complaint reports, one-click
 * unsubscribes and operators; checked when a message is accepted and again right before it is
 * sent. Addresses are compared lower-cased.
 */
export class SuppressionStore {
  /**
   * @param {Database} db
   * @param {{ softBounceLimit: number, softBounceWindowMs: number }} opts  Soft bounces (mailbox full, greylisting) before an address is suppressed, none of them longer than the window after the one before.
   */
  constructor(db, { softBounceLimit, softBounceWindowMs }) {
    this.db = db;
    this.softBounceLimit = softBounceLimit;
    this.softBounceWindowMs = softBounceWindowMs;
    const rank = (/** @type {string} */ column) => `CASE ${column} ${SuppressionStore.STRENGTH.map((r, i) => `WHEN '${r}' THEN ${i}`).join(' ')} END`;
    this.stmt = {
      get: db.prepare('SELECT email, reason, source, note, created_at FROM suppressions WHERE email = ?'),
      add: db.prepare(`INSERT INTO suppressions (email, reason, source, note, created_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (email) DO UPDATE SET reason = excluded.reason, source = excluded.source, note = excluded.note, created_at = excluded.created_at
        WHERE ${rank('excluded.reason')} >= ${rank('suppressions.reason')}`),
      remove: db.prepare('DELETE FROM suppressions WHERE email = ?'),
      soft: db.prepare(`INSERT INTO soft_bounces (email, count, last_at) VALUES (?, 1, ?)
        ON CONFLICT (email) DO UPDATE SET count = CASE WHEN last_at < ? THEN 1 ELSE count + 1 END, last_at = excluded.last_at RETURNING count`),
      softPurge: db.prepare('DELETE FROM soft_bounces WHERE last_at < ?'),
      softClear: db.prepare('DELETE FROM soft_bounces WHERE email = ?'),
      seen: db.prepare('INSERT OR IGNORE INTO bounce_events (id, at) VALUES (?, ?)'),
      purgeSeen: db.prepare('DELETE FROM bounce_events WHERE at < ?'),
      count: db.prepare('SELECT COUNT(*) AS n FROM suppressions'),
      byReason: db.prepare('SELECT reason, COUNT(*) AS n FROM suppressions GROUP BY reason'),
    };
  }

  /** Reasons from weakest to strongest. The last three also stop transactional mail, so a later, weaker report must not take their place. */
  static STRENGTH = Object.freeze(['unsubscribe', 'complaint', 'soft_bounce', 'hard_bounce', 'manual']);

  /** How long a handled provider event id is remembered. */
  static SEEN_TTL_MS = 7 * 86_400_000;

  /**
   * Records a provider event id; false when it was handled before (a provider retrying its notification).
   * @param {string} id  Scoped by the caller (`<source>:<provider id>`).
   * @param {number} [now]
   */
  seen(id, now = Date.now()) {
    this.stmt.purgeSeen.run(now - SuppressionStore.SEEN_TTL_MS);
    return Number(this.stmt.seen.run(id, now).changes) === 1;
  }

  /** @param {string} email */
  static norm(email) {
    return email.trim().toLowerCase();
  }

  /** @param {string} email @returns {SuppressionRow|undefined} */
  get(email) { return /** @type {SuppressionRow|undefined} */ (this.stmt.get.get(SuppressionStore.norm(email))); }

  /**
   * Suppress an address. An entry with a stronger reason stays as it is (see {@link STRENGTH}) and is
   * returned; to weaken one, remove it first.
   * @param {{ email: string, reason: SuppressionReason, source: string, note?: string|null }} s
   * @param {number} [now]
   */
  add(s, now = Date.now()) {
    const email = SuppressionStore.norm(s.email);
    this.stmt.add.run(email, s.reason, s.source, s.note ?? null, now);
    this.stmt.softClear.run(email);
    return /** @type {SuppressionRow} */ (this.get(email));
  }

  /** Soft-bounce counters that would start over anyway. @param {number} now */
  purge(now) {
    return Number(this.stmt.softPurge.run(now - this.softBounceWindowMs).changes);
  }

  /** @param {string} email */
  remove(email) {
    const e = SuppressionStore.norm(email);
    this.stmt.softClear.run(e);
    return Number(this.stmt.remove.run(e).changes) === 1;
  }

  /**
   * One bounce or complaint report. Hard bounces and complaints suppress at once; soft bounces
   * after `softBounceLimit` of them, where a bounce longer than the window after the last starts over.
   * @param {{ type: 'bounce'|'complaint', email: string, permanent?: boolean, detail?: string }} event
   * @param {string} source
   * @param {number} [now]
   * @returns {SuppressionRow|null} the suppression, when the event created or refreshed one
   */
  report(event, source, now = Date.now()) {
    const email = SuppressionStore.norm(event.email);
    const note = event.detail ? event.detail.slice(0, 500) : null;
    return this.db.transaction(() => {
      if (event.type === 'complaint') return this.add({ email, reason: 'complaint', source, note }, now);
      if (event.permanent !== false) return this.add({ email, reason: 'hard_bounce', source, note }, now);
      const r = /** @type {{ count: number }} */ (this.stmt.soft.get(email, now, now - this.softBounceWindowMs));
      return r.count >= this.softBounceLimit ? this.add({ email, reason: 'soft_bounce', source, note: note ?? `${r.count} soft bounces` }, now) : null;
    });
  }

  /**
   * Split recipients into allowed and suppressed.
   * @param {string[]} emails
   */
  /** Reasons that keep blocking transactional mail: the address itself is dead or an operator said so. */
  static ALWAYS = new Set(['hard_bounce', 'soft_bounce', 'manual']);

  /**
   * Split addresses into deliverable and suppressed. Transactional mail (account security) ignores
   * `unsubscribe` and `complaint` entries: those are about wanting less mail, not about a dead address.
   * @param {string[]} emails @param {{ transactional?: boolean }} [o]
   */
  partition(emails, { transactional = false } = {}) {
    /** @type {string[]} */ const allowed = [];
    /** @type {string[]} */ const suppressed = [];
    for (const e of emails) {
      const row = this.get(e);
      (row && (!transactional || SuppressionStore.ALWAYS.has(row.reason)) ? suppressed : allowed).push(e);
    }
    return { allowed, suppressed };
  }

  /**
   * Newest first, keyset paginated, optional address prefix filter.
   * @param {{ limit: number, cursor?: string, q?: string }} o
   */
  list({ limit, cursor, q }) {
    /** @type {string[]} */ const where = [];
    /** @type {(string|number)[]} */ const params = [];
    if (q) { where.push("email LIKE ? ESCAPE '\\'"); params.push(`%${SuppressionStore.norm(q).replace(/[\\%_]/g, '\\$&')}%`); }
    if (cursor) {
      const c = Cursor.decode(cursor, SuppressionStore.#isCursor);
      where.push('(created_at < ? OR (created_at = ? AND email < ?))');
      params.push(c.at, c.at, c.email);
    }
    params.push(limit + 1);
    const rows = /** @type {SuppressionRow[]} */ (this.db.prepare(`SELECT email, reason, source, note, created_at FROM suppressions ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, email DESC LIMIT ?`).all(...params));
    return Page.of(rows, limit, (last) => ({ at: last.created_at, email: last.email }));
  }

  /**
   * Keyset position behind the suppression list's opaque cursor.
   * @param {Record<string, unknown>} p
   * @returns {p is { at: number, email: string }}
   */
  static #isCursor(p) {
    return Number.isSafeInteger(p.at) && typeof p.email === 'string' && p.email.length > 0 && p.email.length <= 254;
  }

  /** @returns {Record<string, number>} */
  counts() {
    /** @type {Record<string, number>} */ const out = { hard_bounce: 0, complaint: 0, soft_bounce: 0, unsubscribe: 0, manual: 0 };
    for (const r of /** @type {{ reason: string, n: number }[]} */ (this.stmt.byReason.all())) out[r.reason] = r.n;
    return out;
  }
}
