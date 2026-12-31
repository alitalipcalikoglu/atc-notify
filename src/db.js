import { Database as CoreDatabase } from '@atc-web/atc-service-core/db';

/** SQLite connection with schema migrations applied on open. */
export class Database extends CoreDatabase {
  static MIGRATIONS = [
    `
    CREATE TABLE messages (
      id              TEXT PRIMARY KEY,
      api_key_id      TEXT NOT NULL,
      idempotency_key TEXT,
      channel         TEXT NOT NULL CHECK (channel IN ('email')),
      payload         TEXT NOT NULL,
      status          TEXT NOT NULL CHECK (status IN ('queued', 'processing', 'sent', 'failed')),
      attempts        INTEGER NOT NULL DEFAULT 0,
      max_attempts    INTEGER NOT NULL,
      next_attempt_at INTEGER NOT NULL,
      locked_until    INTEGER,
      last_error      TEXT,
      provider_id     TEXT,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL,
      sent_at         INTEGER
    );
    CREATE UNIQUE INDEX messages_idempotency
      ON messages (api_key_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
    CREATE INDEX messages_due ON messages (status, next_attempt_at);
    CREATE INDEX messages_list ON messages (api_key_id, created_at DESC, id DESC);
    CREATE INDEX messages_retention ON messages (status, updated_at);
    `,
    `
    -- Stage 6: lease ownership. owner_token is the fencing token — a fresh random value per claim
    -- batch, never reused, so a write guarded by "WHERE owner_token = ?" can only ever succeed for
    -- whoever currently holds the lease. NULL for every pre-migration 'processing' row (no legacy
    -- lease to compare against, so the reclaim query treats a NULL token as already reclaimable).
    ALTER TABLE messages ADD COLUMN owner_token TEXT;

    -- One row per live worker process (API-only processes have none of their own). Written on a
    -- timer by any process running a Worker loop; read by an API-only process's /ready and
    -- /metrics in place of the in-process Worker object it doesn't have (notify's readiness/stats
    -- were already DB-backed before this stage; this table adds the one signal that wasn't: is a
    -- worker alive at all).
    CREATE TABLE worker_heartbeat (
      instance TEXT PRIMARY KEY,
      seen_at  INTEGER NOT NULL
    );
    `,
    `
    -- Stage 6.1: distinguishes "claimed, never reached the delivery-attempt boundary" (an
    -- infra-only crash — release for a free retry, no attempt cost) from "crossed the boundary,
    -- external outcome unknown" (treated as a real attempt — reclaim costs one, same as any other
    -- failure). NULL means the boundary was never reached. Set once, right before the channel's
    -- deliver() call; cleared on every write that leaves 'processing' (finish or release). NOTE
    -- (Stage 6.2): a non-NULL value proves the process reached this write, NOT that the external
    -- SMTP call itself ever ran — the process can still crash in the gap between this
    -- write committing and deliver() actually being invoked. Counting that gap as a real attempt is
    -- a deliberate, conservative choice, not a claim that delivery definitely started.
    ALTER TABLE messages ADD COLUMN call_started_at INTEGER;
    `,
    `
    -- Addresses no mail goes to (hard bounces, complaints, repeated soft bounces, unsubscribes,
    -- manual entries), soft-bounce counters, and per-day / per-hour send counters for the quotas.
    CREATE TABLE suppressions (
      email       TEXT PRIMARY KEY,
      reason      TEXT NOT NULL CHECK (reason IN ('hard_bounce', 'complaint', 'soft_bounce', 'unsubscribe', 'manual')),
      source      TEXT NOT NULL,
      note        TEXT,
      created_at  INTEGER NOT NULL
    );
    CREATE INDEX suppressions_created ON suppressions (created_at DESC, email);
    CREATE TABLE soft_bounces (
      email    TEXT PRIMARY KEY,
      count    INTEGER NOT NULL,
      last_at  INTEGER NOT NULL
    );
    CREATE TABLE send_counts (
      scope   TEXT NOT NULL,
      bucket  INTEGER NOT NULL,
      n       INTEGER NOT NULL,
      PRIMARY KEY (scope, bucket)
    );
    `,
    `
    -- Provider event ids already handled by the bounce hook, so a provider's retries of one
    -- notification count once; and the hash of the caller's original request body, so an
    -- idempotent replay still matches after the suppression list changed between the two calls.
    CREATE TABLE bounce_events (
      id  TEXT PRIMARY KEY,
      at  INTEGER NOT NULL
    );
    CREATE INDEX bounce_events_at ON bounce_events (at);
    ALTER TABLE messages ADD COLUMN request_hash TEXT;
    `,
    `
    -- v1.37: scheduled sends and cancellation widen the status set; the table is rebuilt because
    -- SQLite cannot alter a CHECK constraint in place (messages has no foreign-key children, so a
    -- copy-and-rename is safe). Filter columns: template and the first "to" address (lower-cased)
    -- are copied out of the payload so GET /v1/messages can filter on them through an index.
    -- send_at: the caller's requested delivery time for a scheduled message (null = immediate).
    CREATE TABLE messages_v2 (
      id              TEXT PRIMARY KEY,
      api_key_id      TEXT NOT NULL,
      idempotency_key TEXT,
      channel         TEXT NOT NULL CHECK (channel IN ('email')),
      payload         TEXT NOT NULL,
      status          TEXT NOT NULL CHECK (status IN ('scheduled', 'queued', 'processing', 'sent', 'failed', 'cancelled')),
      attempts        INTEGER NOT NULL DEFAULT 0,
      max_attempts    INTEGER NOT NULL,
      next_attempt_at INTEGER NOT NULL,
      locked_until    INTEGER,
      last_error      TEXT,
      provider_id     TEXT,
      created_at      INTEGER NOT NULL,
      updated_at      INTEGER NOT NULL,
      sent_at         INTEGER,
      owner_token     TEXT,
      call_started_at INTEGER,
      request_hash    TEXT,
      send_at         INTEGER,
      template        TEXT NOT NULL DEFAULT '',
      recipient       TEXT NOT NULL DEFAULT ''
    );
    INSERT INTO messages_v2 (id, api_key_id, idempotency_key, channel, payload, status, attempts, max_attempts,
      next_attempt_at, locked_until, last_error, provider_id, created_at, updated_at, sent_at, owner_token,
      call_started_at, request_hash, send_at, template, recipient)
      SELECT id, api_key_id, idempotency_key, channel, payload, status, attempts, max_attempts,
        next_attempt_at, locked_until, last_error, provider_id, created_at, updated_at, sent_at, owner_token,
        call_started_at, request_hash, NULL,
        COALESCE(json_extract(payload, '$.template'), ''), lower(COALESCE(json_extract(payload, '$.to[0]'), ''))
      FROM messages;
    DROP TABLE messages;
    ALTER TABLE messages_v2 RENAME TO messages;
    CREATE UNIQUE INDEX messages_idempotency
      ON messages (api_key_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
    CREATE INDEX messages_due ON messages (status, next_attempt_at);
    CREATE INDEX messages_list ON messages (api_key_id, created_at DESC, id DESC);
    CREATE INDEX messages_retention ON messages (status, updated_at);
    CREATE INDEX messages_template ON messages (template, created_at DESC, id DESC);
    CREATE INDEX messages_recipient ON messages (recipient, created_at DESC, id DESC);

    -- Operator templates: one row per version, the highest version of a name is the live one. A DB
    -- template overrides the code template of the same name. content/schema/sample are JSON.
    CREATE TABLE templates (
      name        TEXT NOT NULL,
      version     INTEGER NOT NULL,
      description TEXT NOT NULL,
      schema      TEXT NOT NULL,
      content     TEXT NOT NULL,
      sample      TEXT NOT NULL,
      created_by  TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      PRIMARY KEY (name, version)
    );

    -- Delivery status events for atc-webhook-out, written in the same transaction as the state
    -- change and delivered later by the publisher (at-least-once).
    CREATE TABLE outbox (
      seq        INTEGER PRIMARY KEY AUTOINCREMENT,
      type       TEXT NOT NULL,
      data       TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      next_at    INTEGER NOT NULL,
      attempts   INTEGER NOT NULL DEFAULT 0,
      sent_at    INTEGER,
      last_error TEXT
    );
    CREATE INDEX outbox_due ON outbox (sent_at, next_at);
    `,
    // 7: v1.45. Events that used up their attempts are marked, so they can be listed, requeued and pruned.
    `
    ALTER TABLE outbox ADD COLUMN dead_at INTEGER;
    UPDATE outbox SET dead_at = next_at WHERE sent_at IS NULL AND attempts >= 20;
    DROP INDEX outbox_due;
    CREATE INDEX outbox_due ON outbox (next_at) WHERE sent_at IS NULL AND dead_at IS NULL;
    CREATE INDEX outbox_dead ON outbox (dead_at) WHERE dead_at IS NOT NULL;
    CREATE INDEX outbox_sent ON outbox (sent_at) WHERE sent_at IS NOT NULL;
    `,
    // 8: v1.47. priority 1 = transactional mail, claimed before everything else; delivery = JSON
    // { accepted: [address], rejected: [{ email, error, permanent }] } once a server answered per recipient.
    `
    ALTER TABLE messages ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE messages ADD COLUMN delivery TEXT;
    UPDATE messages SET priority = 1 WHERE json_extract(payload, '$.transactional') = 1;
    CREATE INDEX messages_claim ON messages (priority, next_attempt_at, created_at) WHERE status IN ('queued', 'scheduled');
    CREATE INDEX soft_bounces_last ON soft_bounces (last_at);
    `,
    // 9: v1.50. The idempotency key at atc-webhook-out is a random id, not the seq: a restored database
    // hands the same seqs out again. Existing rows keep the key they may already have been sent with.
    `
    ALTER TABLE outbox ADD COLUMN event_id TEXT NOT NULL DEFAULT '';
    UPDATE outbox SET event_id = CAST(seq AS TEXT);
    `,
    // 10: v1.51. The unfiltered and by-status message lists sorted the whole table. An opt-out (an unsubscribe
    // or a complaint) is kept beside a later bounce or block of the same address, whose removal must not undo it.
    `
    CREATE INDEX messages_created ON messages (created_at DESC, id DESC);
    CREATE INDEX messages_status_created ON messages (status, created_at DESC, id DESC);
    ALTER TABLE suppressions ADD COLUMN opt_out TEXT CHECK (opt_out IN ('unsubscribe', 'complaint'));
    ALTER TABLE suppressions ADD COLUMN opt_out_source TEXT;
    ALTER TABLE suppressions ADD COLUMN opt_out_note TEXT;
    ALTER TABLE suppressions ADD COLUMN opt_out_at INTEGER;
    UPDATE suppressions SET opt_out = reason, opt_out_source = source, opt_out_note = note, opt_out_at = created_at WHERE reason IN ('unsubscribe', 'complaint');
    `,
  ];
}
