import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { NotifyApi } from '../src/app.js';
import { Worker } from '../src/worker.js';
import { API_KEY, emailBody, OTHER_KEY, silentLog, templates, testConfig, testEmailChannel, testPolicy, testPresence, testQueue } from './helpers.js';

const config = testConfig({ RECIPIENT_HOURLY_LIMIT: '0', MAX_SCHEDULE_DAYS: '7' });
const queue = testQueue(config);
const policy = testPolicy(config, queue);
const { channel, sent } = testEmailChannel(config);
const worker = new Worker({ queue, presence: testPresence(), channels: [channel], log: silentLog, ...policy, options: { concurrency: 5, pollMs: 50, retentionDays: 1, heartbeatMs: 1000, drainMs: 1000 } });
/** @type {import('fastify').FastifyInstance} */
let app;
const auth = { authorization: `Bearer ${API_KEY}` };
const post = (/** @type {object} */ payload, headers = auth) => app.inject({ method: 'POST', url: '/v1/messages', headers, payload });

before(async () => {
  app = await new NotifyApi({ config, queue, ...policy, presence: testPresence(), templates, channels: [channel], version: '1.0.0', logger: silentLog }).build();
  await app.ready();
});
after(() => app.close());

test('sendAt: a future time schedules the message; the worker leaves it until due; past times send now; too far ahead is refused', async () => {
  const sendAt = new Date(Date.now() + 3_600_000).toISOString();
  const res = await post({ ...emailBody, sendAt });
  assert.equal(res.statusCode, 202);
  const msg = res.json();
  assert.equal(msg.status, 'scheduled');
  assert.equal(msg.sendAt, sendAt);
  assert.equal(msg.nextAttemptAt, sendAt);
  await worker.tick();
  assert.equal(queue.get(msg.id, 'test')?.status, 'scheduled', 'not due yet');
  assert.equal(sent.length, 0);
  const past = await post({ ...emailBody, sendAt: new Date(Date.now() - 60_000).toISOString() });
  assert.equal(past.json().status, 'queued', 'a past sendAt sends immediately');
  assert.equal(past.json().sendAt, null);

  const far = await post({ ...emailBody, sendAt: new Date(Date.now() + 8 * 86_400_000).toISOString() });
  assert.equal(far.statusCode, 400);
  assert.equal(far.json().error.code, 'VALIDATION_FAILED');
  assert.equal(far.json().error.details[0].path, '/sendAt');
  assert.equal((await post({ ...emailBody, sendAt: 'tomorrow' })).statusCode, 400);

  const list = await app.inject({ url: '/v1/messages?status=scheduled', headers: auth });
  assert.deepEqual(list.json().items.map((/** @type {any} */ m) => m.id), [msg.id]);
  const stats = queue.stats();
  assert.equal(stats.scheduled, 1);
  assert.match((await app.inject({ url: '/metrics', headers: auth })).body, /notify_messages\{status="scheduled"\} 1/);
  assert.ok(queue.claim(5, Date.now() + 3_600_001).some((r) => r.id === msg.id), 'claimable once due');
});

test('cancel: queued and scheduled messages become cancelled; processing, sent and cancelled ones are 409; scoped per key', async () => {
  const scheduled = (await post({ ...emailBody, sendAt: new Date(Date.now() + 3_600_000).toISOString() })).json();
  const res = await app.inject({ method: 'DELETE', url: `/v1/messages/${scheduled.id}`, headers: auth });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().status, 'cancelled');
  assert.equal(res.json().nextAttemptAt, null);
  const again = await app.inject({ method: 'DELETE', url: `/v1/messages/${scheduled.id}`, headers: auth });
  assert.equal(again.statusCode, 409);
  assert.equal(again.json().error.code, 'NOT_CANCELLABLE');
  assert.equal(queue.claim(5, Date.now() + 7_200_000).some((r) => r.id === scheduled.id), false, 'a cancelled message is never claimed');

  const queued = (await post(emailBody)).json();
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/messages/${queued.id}`, headers: { authorization: `Bearer ${OTHER_KEY}` } })).statusCode, 404, 'another key cannot see it');
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/messages/${queued.id}`, headers: auth })).json().status, 'cancelled');

  const delivered = (await post(emailBody)).json();
  await worker.tick();
  assert.equal(queue.get(delivered.id, 'test')?.status, 'sent');
  assert.equal((await app.inject({ method: 'DELETE', url: `/v1/messages/${delivered.id}`, headers: auth })).statusCode, 409);
  assert.equal((await app.inject({ method: 'DELETE', url: '/v1/messages/msg_mgx1k2ab0123456789abcdef', headers: auth })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: `/v1/messages/${scheduled.id}/retry`, headers: auth })).statusCode, 409, 'cancelled is not retryable');

  const events = policy.outbox.due(Date.now() + 1, 100).map((e) => e.type);
  assert.ok(events.includes('message.cancelled'));
  assert.ok(events.includes('message.sent'));
});

test('list filters: template, to (first recipient, case-insensitive), from/to_date; combined with status and the cursor', async () => {
  const other = (await post({ ...emailBody, template: 'password-reset', to: ['Reset@Example.com'], data: { appName: 'Shop', resetUrl: 'https://shop.example/r', expiresInMinutes: 15 } })).json();
  const byTemplate = await app.inject({ url: '/v1/messages?template=password-reset', headers: auth });
  assert.deepEqual(byTemplate.json().items.map((/** @type {any} */ m) => m.id), [other.id]);
  const byTo = await app.inject({ url: '/v1/messages?to=reset@example.com', headers: auth });
  assert.deepEqual(byTo.json().items.map((/** @type {any} */ m) => m.id), [other.id]);
  const none = await app.inject({ url: `/v1/messages?to=reset@example.com&status=sent`, headers: auth });
  assert.equal(none.json().items.length, 0);
  const future = await app.inject({ url: `/v1/messages?from=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}`, headers: auth });
  assert.equal(future.json().items.length, 0);
  const until = await app.inject({ url: `/v1/messages?to_date=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}&limit=2`, headers: auth });
  assert.equal(until.json().items.length, 2);
  assert.ok(until.json().nextCursor);
  const page2 = await app.inject({ url: `/v1/messages?to_date=${encodeURIComponent(new Date(Date.now() + 60_000).toISOString())}&limit=2&cursor=${encodeURIComponent(until.json().nextCursor)}`, headers: auth });
  assert.ok(page2.json().items.length >= 1);
  assert.equal((await app.inject({ url: '/v1/messages?template=Bad Name', headers: auth })).statusCode, 400);
  assert.equal((await app.inject({ url: '/v1/messages?from=yesterday', headers: auth })).statusCode, 400);
});

test('bulk retry: re-queues failed messages (filter by template and since, bounded by limit) and stops at the quota', async () => {
  const failing = testEmailChannel(config, { fail: Object.assign(new Error('550 no such user'), { responseCode: 550 }) });
  const failWorker = new Worker({ queue, presence: testPresence(), channels: [failing.channel], log: silentLog, options: { concurrency: 5, pollMs: 50, retentionDays: 1, heartbeatMs: 1000, drainMs: 1000 } });
  await worker.tick(); // deliver what earlier tests left queued, so only the messages below fail
  const ids = [];
  for (let i = 0; i < 3; i++) ids.push((await post({ ...emailBody, to: [`bulk${i}@example.com`] })).json().id);
  ids.push((await post({ ...emailBody, template: 'password-reset', to: ['bulk-pr@example.com'], data: { appName: 'Shop', resetUrl: 'https://shop.example/r', expiresInMinutes: 15 } })).json().id);
  await failWorker.tick();
  for (const id of ids) assert.equal(queue.get(id, 'test')?.status, 'failed');

  assert.equal((await app.inject({ method: 'POST', url: '/v1/messages/retry', headers: auth, payload: { status: 'queued' } })).statusCode, 400);
  const one = await app.inject({ method: 'POST', url: '/v1/messages/retry', headers: auth, payload: { status: 'failed', template: 'password-reset' } });
  assert.deepEqual(one.json(), { retried: 1, stoppedByQuota: false });
  assert.equal(queue.get(ids[3], 'test')?.status, 'queued');
  const limited = await app.inject({ method: 'POST', url: '/v1/messages/retry', headers: auth, payload: { status: 'failed', limit: 2 } });
  assert.deepEqual(limited.json(), { retried: 2, stoppedByQuota: false });
  const nothingSince = await app.inject({ method: 'POST', url: '/v1/messages/retry', headers: auth, payload: { status: 'failed', since: new Date(Date.now() + 60_000).toISOString() } });
  assert.deepEqual(nothingSince.json(), { retried: 0, stoppedByQuota: false });
  assert.equal((await app.inject({ method: 'POST', url: '/v1/messages/retry', headers: { authorization: `Bearer ${OTHER_KEY}` }, payload: { status: 'failed' } })).json().retried, 0, 'scoped per key');
  const rest = await app.inject({ method: 'POST', url: '/v1/messages/retry', headers: auth, payload: { status: 'failed' } });
  assert.deepEqual(rest.json(), { retried: 1, stoppedByQuota: false });
  assert.equal(queue.stats().failed, 0);

  // Quota: with one mail per recipient per hour, the retry of an already-counted recipient is over the limit.
  const strict = testConfig({ RECIPIENT_HOURLY_LIMIT: '1' });
  const q2 = testQueue(strict);
  const p2 = testPolicy(strict, q2);
  const app2 = await new NotifyApi({ config: strict, queue: q2, ...p2, presence: testPresence(), templates, channels: [failing.channel], version: '1.0.0', logger: silentLog }).build();
  await app2.ready();
  const w2 = new Worker({ queue: q2, presence: testPresence(), channels: [failing.channel], log: silentLog, options: { concurrency: 5, pollMs: 50, retentionDays: 1, heartbeatMs: 1000, drainMs: 1000 } });
  const m = (await app2.inject({ method: 'POST', url: '/v1/messages', headers: auth, payload: emailBody })).json();
  await w2.tick();
  assert.equal(q2.get(m.id, 'test')?.status, 'failed');
  const blocked = await app2.inject({ method: 'POST', url: '/v1/messages/retry', headers: auth, payload: { status: 'failed' } });
  assert.deepEqual(blocked.json(), { retried: 0, stoppedByQuota: true });
  assert.equal(q2.get(m.id, 'test')?.status, 'failed');
  await app2.close();
});
