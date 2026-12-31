import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Database as CoreDatabase } from '@atc-web/atc-service-core/db';
import { Database } from '../src/db.js';
import { Backoff, Queue } from '../src/queue.js';

/** The schema as it was before v1.37 (migrations 1-5), to upgrade from. */
class V5Database extends CoreDatabase {
  static MIGRATIONS = Database.MIGRATIONS.slice(0, 5);
}

test('migration 6 rebuilds messages with the wider status set, copies template and first recipient out of the payload and keeps the rows claimable', () => {
  const dir = mkdtempSync(join(tmpdir(), 'notify-mig-'));
  const path = join(dir, 'notify.db');
  try {
    const old = new V5Database(path);
    assert.equal(old.schemaVersion, 5);
    const payload = JSON.stringify({ channel: 'email', template: 'generic', to: ['Ali@Example.com', 'b@example.com'], data: { appName: 'Shop', subject: 's', title: 't', paragraphs: ['p'] } });
    old.prepare(`INSERT INTO messages (id, api_key_id, idempotency_key, channel, payload, status, attempts, max_attempts, next_attempt_at, created_at, updated_at, request_hash)
      VALUES ('msg_mgx1k2ab0123456789abcdef', 'shop', 'k-1', 'email', ?, 'queued', 0, 8, 1000, 1000, 1000, 'h')`).run(payload);
    old.prepare(`INSERT INTO messages (id, api_key_id, channel, payload, status, attempts, max_attempts, next_attempt_at, created_at, updated_at, sent_at, provider_id)
      VALUES ('msg_mgx1k2ab0123456789abcde0', 'shop', 'email', ?, 'sent', 1, 8, 900, 900, 950, 950, '<x@y>')`).run(payload);
    old.close();

    const db = new Database(path);
    assert.equal(db.schemaVersion, Database.MIGRATIONS.length);
    const rows = /** @type {any[]} */ (db.prepare('SELECT id, status, template, recipient, send_at, idempotency_key FROM messages ORDER BY created_at').all()).map((r) => ({ ...r }));
    assert.deepEqual(rows, [
      { id: 'msg_mgx1k2ab0123456789abcde0', status: 'sent', template: 'generic', recipient: 'ali@example.com', send_at: null, idempotency_key: null },
      { id: 'msg_mgx1k2ab0123456789abcdef', status: 'queued', template: 'generic', recipient: 'ali@example.com', send_at: null, idempotency_key: 'k-1' },
    ]);
    const indexes = /** @type {{ name: string }[]} */ (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'messages' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()).map((r) => r.name);
    assert.deepEqual(indexes, ['messages_claim', 'messages_created', 'messages_due', 'messages_idempotency', 'messages_list', 'messages_recipient', 'messages_retention', 'messages_status_created', 'messages_template']);
    assert.throws(() => db.prepare("UPDATE messages SET status = 'bogus' WHERE id = 'msg_mgx1k2ab0123456789abcdef'").run(), /CHECK/);
    db.prepare("UPDATE messages SET status = 'scheduled' WHERE id = 'msg_mgx1k2ab0123456789abcdef'").run();

    const queue = new Queue(db, { maxAttempts: 3, lockTtlMs: 1000, backoff: new Backoff(10, 100) });
    const claimed = queue.claim(5, 2000);
    assert.deepEqual(claimed.map((r) => r.id), ['msg_mgx1k2ab0123456789abcdef'], 'the old queued row (now scheduled, due) is claimed; the sent one is not');
    assert.equal(queue.findIdempotent('shop', 'k-1')?.id, 'msg_mgx1k2ab0123456789abcdef', 'the unique idempotency index survived the rebuild');
    assert.equal(queue.list({ apiKeyId: 'shop', recipient: 'ALI@example.com', limit: 10 }).items.length, 2);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
