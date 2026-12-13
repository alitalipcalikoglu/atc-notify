import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NotifyApi } from '../src/app.js';
import { Outbox } from '../src/outbox.js';
import { WebhookPublisher } from '../src/net/webhook-publisher.js';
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
  assert.equal(outbox.prune(Date.now() + 10_000_000), 3);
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
