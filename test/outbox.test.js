import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NotifyApi } from '../src/app.js';
import { Application } from '../src/application.js';
import { Database } from '../src/db.js';
import { Outbox } from '../src/outbox.js';
import { WebhookPublisher } from '../src/net/webhook-publisher.js';
import { AuditClient } from '@atc-web/atc-service-core/audit';
import { Database as CoreDatabase } from '@atc-web/atc-service-core/db';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { API_KEY, emailBody, silentLog, templates, testConfig, testEmailChannel, testPolicy, testPresence, testQueue } from './helpers.js';

test('outbox: events are delivered in order with a stable idempotency key; a failure stops the pass, backs off and gives up after MAX_ATTEMPTS', async () => {
  const q = testQueue(testConfig());
  const outbox = new Outbox(q.db);
  outbox.add('message.sent', { id: 'a' }, 1000);
  outbox.add('message.failed', { id: 'b' }, 1001);
  /** @type {{ url: string, key: string, body: any }[]} */
  const got = [];
  let fail = false;
  const publisher = new WebhookPublisher({ url: 'https://hooks.local', apiKey: 'w'.repeat(40), timeoutMs: 1000 }, async (input, init) => {
    const h = /** @type {Record<string, string>} */ (init?.headers);
    got.push({ url: String(input), key: h['idempotency-key'], body: JSON.parse(String(init?.body)) });
    if (fail) return new Response(JSON.stringify({ error: { code: 'X', message: 'busy' } }), { status: 503 });
    return new Response(null, { status: 202 });
  });
  assert.equal(await outbox.publishDue(publisher, silentLog, 2000), 2);
  assert.deepEqual(got.map((g) => g.key), ['atc-notify:1', 'atc-notify:2']);
  assert.equal(got[0].url, 'https://hooks.local/v1/events');
  assert.deepEqual(got[1].body, { type: 'message.failed', data: { id: 'b' } });
  assert.deepEqual(outbox.stats(), { pending: 0, dead: 0 });

  fail = true;
  outbox.add('message.cancelled', { id: 'c' }, 3000);
  outbox.add('message.bounced', { email: 'x@y.z' }, 3001);
  assert.equal(await outbox.publishDue(publisher, silentLog, 4000), 0);
  assert.equal(got.length, 3, 'the second event waits behind the failed one');
  assert.deepEqual(outbox.stats(), { pending: 2, dead: 0 });
  const [c] = outbox.due(Date.now() + 10_000);
  assert.equal(c.attempts, 1);
  assert.match(c.last_error ?? '', /busy/);
  assert.ok(c.next_at > 4000, 'backed off');
  assert.deepEqual(outbox.due(4000).map((e) => e.type), ['message.bounced'], 'the failed event waits out its backoff; the next one is due');
  fail = false;
  assert.equal(await outbox.publishDue(publisher, silentLog, 4000), 1, 'a failing event delays but does not block the rest');
  fail = true;
  for (let i = 1; i < Outbox.MAX_ATTEMPTS; i++) outbox.markFailed({ ...c, attempts: i }, 'still busy', 5000);
  assert.deepEqual(outbox.stats(), { pending: 0, dead: 1 });
  assert.equal(await outbox.publishDue(publisher, silentLog, Date.now() + 10_000_000), 0, 'a dead event is never retried');
  assert.equal(outbox.prune(Date.now() + 10_000_000), 4, 'three delivered, one dead');
});

test('outbox: a bounce report writes message.bounced; the metrics expose the pending and dead counters; both-or-neither config', async () => {
  const config = testConfig({ NOTIFY_API_KEYS: `ops:${API_KEY}:admin`, WEBHOOK_OUT_URL: 'https://hooks.local', WEBHOOK_OUT_API_KEY: 'w'.repeat(40) });
  const queue = testQueue(config);
  const policy = testPolicy(config, queue);
  const app = await new NotifyApi({ config, queue, ...policy, presence: testPresence(), templates, channels: [testEmailChannel(config).channel], version: '1.0.0', logger: silentLog }).build();
  await app.ready();
  const auth = { authorization: `Bearer ${API_KEY}` };
  const res = await app.inject({ method: 'POST', url: '/v1/suppressions/events', headers: auth, payload: { events: [{ type: 'bounce', email: 'Gone@Example.com', permanent: true, detail: '550' }, { type: 'complaint', email: 'c@example.com' }, { type: 'bounce', email: 'soft@example.com', permanent: false }] } });
  assert.equal(res.statusCode, 200);
  const events = policy.outbox.due(Date.now() + 1);
  assert.deepEqual(events.map((e) => e.type), ['message.bounced', 'message.bounced']);
  const first = JSON.parse(events[0].data);
  assert.equal(first.email, 'gone@example.com');
  assert.equal(first.permanent, true);
  assert.equal(first.suppressed, true);
  assert.equal(first.source, 'key:ops');
  assert.equal(JSON.parse(events[1].data).suppressed, false, 'a first soft bounce does not suppress yet');
  const metrics = (await app.inject({ url: '/metrics', headers: auth })).body;
  assert.match(metrics, /notify_outbox\{state="pending"\} 2/);
  assert.match(metrics, /notify_outbox\{state="dead"\} 0/);
  assert.match((await app.inject({ url: '/v1/info' })).body, /"delivery-events"/);
  const msg = (await app.inject({ method: 'POST', url: '/v1/messages', headers: auth, payload: { ...emailBody, sendAt: new Date(Date.now() + 60_000).toISOString() } })).json();
  await app.inject({ method: 'DELETE', url: `/v1/messages/${msg.id}`, headers: auth });
  const cancelled = policy.outbox.due(Date.now() + 1).find((e) => e.type === 'message.cancelled');
  assert.ok(cancelled);
  const data = JSON.parse(cancelled.data);
  assert.equal(data.id, msg.id);
  assert.equal(data.status, 'cancelled');
  assert.equal('data' in data, false, 'template data is never published');
  await app.close();

  assert.throws(() => testConfig({ WEBHOOK_OUT_URL: 'https://hooks.local' }), /WEBHOOK_OUT_URL and WEBHOOK_OUT_API_KEY must be set together/);
  assert.throws(() => testConfig({ WEBHOOK_OUT_URL: 'https://hooks.local', WEBHOOK_OUT_API_KEY: 'w'.repeat(40), WEBHOOK_OUT_TIMEOUT_MS: '100' }), /WEBHOOK_OUT_TIMEOUT_MS/);
  assert.equal(testConfig().webhookOut, null);
});

const OPS = 'o'.repeat(40);
const DAY = 86_400_000;

/** Fail an event until it is dead. @param {Outbox} outbox @param {number} now */
const kill = (outbox, now) => { for (const e of outbox.due(now)) for (let i = 0; i < Outbox.MAX_ATTEMPTS; i++) outbox.markFailed({ ...e, attempts: i }, 'atc-webhook-out responded 503', now); };

test('outbox: dead events are listed and requeued over the API with an admin key, and the requeue is audited', async (t) => {
  const audit = new AuditClient({ target: { url: 'http://audit.test', apiKey: 'a'.repeat(40) }, logger: silentLog, fetch: async () => new Response('{}', { status: 200 }) });
  const config = testConfig({ NOTIFY_API_KEYS: `ops:${OPS}:admin,shop:${API_KEY}`, WEBHOOK_OUT_URL: 'https://hooks.local', WEBHOOK_OUT_API_KEY: 'w'.repeat(40) });
  const queue = testQueue(config);
  const policy = testPolicy(config, queue);
  const app = await new NotifyApi({ config, audit, queue, ...policy, presence: testPresence(), templates, channels: [testEmailChannel(config).channel], version: '1.0.0', logger: silentLog }).build();
  t.after(() => app.close());
  const now = Date.now();
  for (const id of ['a', 'b', 'c']) policy.outbox.add('message.sent', { id }, now - 1000);
  kill(policy.outbox, now);
  assert.deepEqual(policy.outbox.stats(), { pending: 0, dead: 3 });
  const get = (/** @type {string} */ q = '', key = OPS) => app.inject({ url: `/v1/outbox/dead${q}`, headers: { authorization: `Bearer ${key}` } });
  const requeue = (/** @type {any} */ payload, key = OPS) => app.inject({ method: 'POST', url: '/v1/outbox/dead/requeue', headers: { authorization: `Bearer ${key}` }, payload });

  const page = (await get('?limit=2')).json();
  assert.deepEqual(page.items.map((/** @type {any} */ e) => e.data.id), ['c', 'b'], 'newest first');
  assert.deepEqual([page.items[0].attempts, page.items[0].lastError, page.items[0].deadAt], [20, 'atc-webhook-out responded 503', new Date(now).toISOString()]);
  const rest = (await get(`?limit=2&cursor=${page.nextCursor}`)).json();
  assert.deepEqual([rest.items.map((/** @type {any} */ e) => e.data.id), rest.nextCursor], [['a'], null]);
  assert.deepEqual([(await get('?cursor=nonsense')).statusCode, (await get('?limit=0')).statusCode], [400, 400]);
  assert.deepEqual([(await get('', API_KEY)).statusCode, (await requeue({ all: true }, API_KEY)).statusCode], [403, 403], 'events name every sender’s recipients: admin only');
  for (const bad of [{}, { all: false }, { all: true, seqs: [1] }, { seqs: [] }, { seqs: ['1'] }]) assert.equal((await requeue(bad)).statusCode, 400, JSON.stringify(bad));

  const [{ seq }] = rest.items;
  assert.deepEqual((await requeue({ seqs: [seq, 999_999] })).json(), { requeued: 1 }, 'a seq that is not dead is skipped');
  /** @type {string[]} */ const keys = [];
  const publisher = new WebhookPublisher({ url: 'https://hooks.local', apiKey: 'w'.repeat(40), timeoutMs: 1000 }, async (_u, init) => { keys.push(/** @type {any} */ (init?.headers)['idempotency-key']); return new Response(null, { status: 202 }); });
  assert.equal(await policy.outbox.publishDue(publisher, silentLog), 1);
  assert.deepEqual([keys, policy.outbox.stats()], [[`atc-notify:${seq}`], { pending: 0, dead: 2 }], 'the key towards atc-webhook-out is the same');
  assert.deepEqual([(await requeue({ all: true })).json(), (await requeue({ all: true })).json()], [{ requeued: 2 }, { requeued: 0 }]);
  const [event] = policy.outbox.due(Date.now() + 1);
  assert.deepEqual([event.attempts, event.dead_at], [0, null], 'a full new set of attempts');
  const done = audit.buffer.filter((e) => e.action === 'atc-notify.outbox.requeue' && e.outcome !== 'denied');
  assert.deepEqual(done.map((e) => /** @type {any} */ (e.meta).requeued), [1, 2, 0]);
});

test('outbox: dead events are pruned after the retention time like delivered ones; pending ones stay', () => {
  const outbox = new Outbox(testQueue(testConfig()).db);
  outbox.add('message.sent', { id: 'dead' }, 1000);
  kill(outbox, 2000);
  outbox.add('message.sent', { id: 'pending' }, 1000);
  assert.equal(outbox.prune(2000), 0);
  assert.equal(outbox.prune(2001), 1);
  assert.deepEqual(outbox.stats(), { pending: 1, dead: 0 });
});

test('outbox: without WEBHOOK_OUT_URL nothing is written, and events left from before it was switched off are pruned', () => {
  const app = new Application(testConfig());
  app.outbox.add('message.sent', { id: 'x' });
  assert.deepEqual(app.outbox.stats(), { pending: 0, dead: 0 });
  new Outbox(app.db).add('message.sent', { id: 'old' }, Date.now() - 40 * DAY);
  assert.equal(app.outbox.prune(Date.now() - 30 * DAY), 1);
  app.db.close();
});

/** The schema of v1.44 (migrations 1-6). */
class V6Database extends CoreDatabase {
  static MIGRATIONS = Database.MIGRATIONS.slice(0, 6);
}

test('migration 7: events that had used up their attempts become dead, the others stay pending', () => {
  const dir = mkdtempSync(join(tmpdir(), 'notify-mig7-'));
  try {
    const old = new V6Database(join(dir, 'n.db'));
    const insert = old.prepare('INSERT INTO outbox (type, data, created_at, next_at, attempts, sent_at) VALUES (?, ?, 1, ?, ?, ?)');
    insert.run('message.sent', '{}', 5000, 20, null);
    insert.run('message.sent', '{}', 6000, 19, null);
    insert.run('message.sent', '{}', 7000, 20, 6500);
    old.close();
    const db = new Database(join(dir, 'n.db'));
    assert.equal(db.schemaVersion, Database.MIGRATIONS.length);
    const outbox = new Outbox(db);
    assert.deepEqual([outbox.stats(), outbox.listDead({ limit: 10 }).items.map((e) => [e.seq, e.dead_at])], [{ pending: 1, dead: 1 }, [[1, 5000]]]);
    db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
