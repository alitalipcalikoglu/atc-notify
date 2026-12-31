import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { NotifyApi } from '../src/app.js';
import { Worker } from '../src/worker.js';
import { API_KEY, emailBody, OTHER_KEY, silentLog, templates, testConfig, testEmailChannel, testPolicy, testPresence, testQueue } from './helpers.js';

const ADMIN_KEY = 'a'.repeat(40);
const HOOK_SECRET = 'h'.repeat(40);

/** @param {Record<string, string>} [env] */
async function setup(env = {}) {
  const config = testConfig({ NOTIFY_API_KEYS: `test:${API_KEY},other:${OTHER_KEY},ops:${ADMIN_KEY}:admin`, BOUNCE_WEBHOOK_SECRET: HOOK_SECRET, SOFT_BOUNCE_LIMIT: '2', PUBLIC_BASE_URL: 'https://notify.example.test', UNSUBSCRIBE_SECRET: 'u'.repeat(40), ...env });
  const queue = testQueue(config);
  const policy = testPolicy(config, queue);
  const { channel, sent } = testEmailChannel(config, { unsubscribe: policy.unsubscribe });
  const app = await new NotifyApi({ config, queue, ...policy, presence: testPresence(), templates, channels: [channel], version: '1.0.0', logger: silentLog }).build();
  await app.ready();
  const worker = new Worker({ queue, presence: testPresence(), channels: [channel], suppressions: policy.suppressions, quota: policy.quota, log: silentLog, options: { concurrency: 2, pollMs: 50, retentionDays: 30, heartbeatMs: 1000, drainMs: 1000 } });
  const call = (/** @type {string} */ method, /** @type {string} */ url, /** @type {any} */ payload = undefined, key = API_KEY, /** @type {Record<string, string>} */ extra = {}) => app.inject({ method: /** @type {any} */ (method), url, payload, headers: { authorization: `Bearer ${key}`, ...extra } });
  return { app, queue, policy, sent, worker, call };
}

const sign = (/** @type {string} */ body, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${createHmac('sha256', HOOK_SECRET).update(`${t}.${body}`).digest('hex')}`;

test('suppression list: admin only, manual add and remove, sends to suppressed addresses are dropped or refused', async (t) => {
  const s = await setup();
  t.after(() => s.app.close());
  assert.equal((await s.call('GET', '/v1/suppressions')).statusCode, 403, 'a readwrite key cannot see the list');
  let res = await s.call('POST', '/v1/suppressions', { email: 'Gone@Example.com', note: 'asked by phone' }, ADMIN_KEY);
  assert.equal(res.statusCode, 201);
  assert.deepEqual([res.json().suppression.email, res.json().suppression.reason], ['gone@example.com', 'manual']);
  res = await s.call('POST', '/v1/messages', { ...emailBody, to: ['gone@example.com'] });
  assert.deepEqual([res.statusCode, res.json().error.code], [422, 'RECIPIENTS_SUPPRESSED']);
  res = await s.call('POST', '/v1/messages', { ...emailBody, to: ['ok@example.com', 'GONE@example.com'], cc: ['gone@example.com'] });
  assert.equal(res.statusCode, 202);
  assert.deepEqual([res.json().to, res.json().suppressed], [['ok@example.com'], ['GONE@example.com', 'gone@example.com']]);
  res = await s.call('GET', '/v1/suppressions?q=gone', undefined, ADMIN_KEY);
  assert.deepEqual([res.json().items.length, res.json().counts.manual], [1, 1]);
  assert.equal((await s.call('DELETE', '/v1/suppressions/gone%40example.com', undefined, ADMIN_KEY)).statusCode, 204);
  assert.equal((await s.call('DELETE', '/v1/suppressions/gone%40example.com', undefined, ADMIN_KEY)).statusCode, 404);
  assert.equal((await s.call('POST', '/v1/messages', { ...emailBody, to: ['gone@example.com'] })).statusCode, 202, 'deliverable again');
});

test('transactional mail: reaches unsubscribed and complaining addresses, never bounced or operator-suppressed ones; trusted keys only', async (t) => {
  const s = await setup({ NOTIFY_API_KEYS: `test:${API_KEY},other:${OTHER_KEY}:read,ops:${ADMIN_KEY}:admin` });
  t.after(() => s.app.close());
  for (const [email, reason] of [['left@example.com', 'unsubscribe'], ['angry@example.com', 'complaint'], ['dead@example.com', 'hard_bounce'], ['byhand@example.com', 'manual']]) s.policy.suppressions.add({ email, reason: /** @type {any} */ (reason), source: 'test' });
  let res = await s.call('POST', '/v1/messages', { ...emailBody, to: ['left@example.com', 'angry@example.com', 'dead@example.com', 'byhand@example.com'], transactional: true });
  assert.equal(res.statusCode, 202, res.body);
  assert.deepEqual([res.json().to, res.json().suppressed], [['left@example.com', 'angry@example.com'], ['dead@example.com', 'byhand@example.com']]);
  res = await s.call('POST', '/v1/messages', { ...emailBody, to: ['left@example.com'] });
  assert.equal(res.json().error.code, 'RECIPIENTS_SUPPRESSED', 'ordinary mail still respects the unsubscribe');
  assert.equal((await s.call('POST', '/v1/messages', { ...emailBody, to: ['dead@example.com'], transactional: true })).json().error.code, 'RECIPIENTS_SUPPRESSED', 'a bounced address gets nothing either way');
  assert.equal((await s.call('POST', '/v1/messages', { ...emailBody, to: ['left@example.com'], transactional: true, unsubscribe: true })).statusCode, 400, 'not both');
  assert.equal((await s.call('POST', '/v1/messages', { ...emailBody, to: ['left@example.com'], transactional: true }, OTHER_KEY)).statusCode, 403, 'a read key cannot send at all, so it cannot mark transactional mail');
});

test('bounce reports: hard bounces and complaints suppress at once, soft ones after the limit; the signed hook checks its signature', async (t) => {
  const s = await setup();
  t.after(() => s.app.close());
  const events = [{ type: 'bounce', email: 'hard@example.com' }, { type: 'complaint', email: 'spam@example.com' }, { type: 'bounce', email: 'soft@example.com', permanent: false }];
  let res = await s.call('POST', '/v1/suppressions/events', { events }, ADMIN_KEY);
  assert.deepEqual(res.json(), { received: 3, suppressed: 2, duplicates: 0 });
  assert.equal(s.policy.suppressions.get('soft@example.com'), undefined, 'one soft bounce is not enough');
  const body = JSON.stringify({ events: [{ type: 'bounce', email: 'soft@example.com', permanent: false, detail: 'mailbox full' }] });
  res = await s.app.inject({ method: 'POST', url: '/v1/hooks/bounces', payload: body, headers: { 'content-type': 'application/json', 'x-notify-signature': sign(body) } });
  assert.deepEqual([res.statusCode, res.json().suppressed], [200, 1]);
  assert.equal(s.policy.suppressions.get('soft@example.com')?.reason, 'soft_bounce');
  const bad = await s.app.inject({ method: 'POST', url: '/v1/hooks/bounces', payload: body, headers: { 'content-type': 'application/json', 'x-notify-signature': sign(body).replace(/.$/, (c) => (c === '0' ? '1' : '0')) } }); // one in sixteen signatures already ends in 0
  assert.equal(bad.statusCode, 401);
  const old = await s.app.inject({ method: 'POST', url: '/v1/hooks/bounces', payload: body, headers: { 'content-type': 'application/json', 'x-notify-signature': sign(body, Math.floor(Date.now() / 1000) - 600) } });
  assert.equal(old.statusCode, 401, 'replays older than five minutes are refused');
  const off = await setup({ BOUNCE_WEBHOOK_SECRET: '' });
  t.after(() => off.app.close());
  assert.equal((await off.app.inject({ method: 'POST', url: '/v1/hooks/bounces', payload: body, headers: { 'x-notify-signature': sign(body) } })).statusCode, 404, 'off without a secret');
});

test('quotas: recipients per key per day and mails per recipient per hour; replays do not count', async (t) => {
  const s = await setup({ KEY_DAILY_LIMIT: 'test=3', RECIPIENT_HOURLY_LIMIT: '2' });
  t.after(() => s.app.close());
  assert.equal((await s.call('POST', '/v1/messages', { ...emailBody, to: ['r@example.com'] }, undefined, { 'idempotency-key': 'quota-k1' })).statusCode, 202);
  assert.equal((await s.call('POST', '/v1/messages', { ...emailBody, to: ['r@example.com'] }, undefined, { 'idempotency-key': 'quota-k1' })).statusCode, 200, 'replay');
  assert.equal((await s.call('POST', '/v1/messages', { ...emailBody, to: ['r@example.com'] })).statusCode, 202);
  let res = await s.call('POST', '/v1/messages', { ...emailBody, to: ['r@example.com'] });
  assert.deepEqual([res.statusCode, res.json().error.details[0].scope], [429, 'recipient']);
  assert.ok(Number(res.headers['retry-after']) > 0);
  assert.equal((await s.call('POST', '/v1/messages', { ...emailBody, to: ['x@example.com'] })).statusCode, 202, 'third recipient today');
  res = await s.call('POST', '/v1/messages', { ...emailBody, to: ['y@example.com'] });
  assert.deepEqual([res.statusCode, res.json().error.details[0].scope], [429, 'key']);
  assert.equal((await s.call('POST', '/v1/messages', { ...emailBody, to: ['y@example.com'] }, OTHER_KEY)).statusCode, 202, 'another key has its own budget');
});

test('one-click unsubscribe: header on the mail, GET shows a page, POST suppresses; forged tokens fail; suppressed meanwhile is not sent', async (t) => {
  const s = await setup();
  t.after(() => s.app.close());
  assert.equal((await s.call('POST', '/v1/messages', { ...emailBody, to: ['a@example.com', 'b@example.com'], unsubscribe: true })).statusCode, 400, 'one recipient only');
  assert.equal((await s.call('POST', '/v1/messages', { ...emailBody, to: ['news@example.com'], unsubscribe: true })).statusCode, 202);
  await s.worker.tick();
  const headers = /** @type {Record<string, string>} */ (s.sent[0].headers);
  assert.equal(headers['List-Unsubscribe-Post'], 'List-Unsubscribe=One-Click');
  const url = new URL(/** @type {string} */ (/^<(.+)>$/.exec(headers['List-Unsubscribe'])?.[1]));
  assert.equal(url.origin, 'https://notify.example.test');
  const page = await s.app.inject({ method: 'GET', url: url.pathname });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /<form method="post">/);
  assert.equal(s.policy.suppressions.get('news@example.com'), undefined, 'GET alone changes nothing (link scanners)');
  const done = await s.app.inject({ method: 'POST', url: url.pathname, payload: 'List-Unsubscribe=One-Click', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(done.statusCode, 200);
  assert.equal(s.policy.suppressions.get('news@example.com')?.reason, 'unsubscribe');
  const forged = url.pathname.replace(/\.[^.]+$/, '.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA');
  assert.equal((await s.app.inject({ method: 'POST', url: forged })).statusCode, 404);

  const { row } = s.queue.enqueue({ apiKeyId: 'test', channel: 'email', payload: { ...emailBody, to: ['late@example.com'] } });
  s.policy.suppressions.add({ email: 'late@example.com', reason: 'hard_bounce', source: 'test' });
  await s.worker.tick();
  const after = s.queue.get(row.id, null);
  assert.deepEqual([after?.status, after?.last_error], ['failed', 'every recipient is suppressed']);
});

test('bounce hook: a provider retrying one event (same id) counts once; an idempotent replay survives a suppression in between', async (t) => {
  const s = await setup();
  t.after(() => s.app.close());
  const post = (/** @type {object} */ body) => { const raw = JSON.stringify(body); return s.app.inject({ method: 'POST', url: '/v1/hooks/bounces', payload: raw, headers: { 'content-type': 'application/json', 'x-notify-signature': sign(raw) } }); };
  const soft = { type: 'bounce', email: 'retry@example.com', permanent: false, id: 'evt-1' };
  for (let i = 0; i < 3; i++) await post({ events: [soft] });
  const r = await post({ events: [soft] });
  assert.deepEqual(r.json(), { received: 1, suppressed: 0, duplicates: 1 });
  assert.equal(s.policy.suppressions.get('retry@example.com'), undefined, 'four deliveries of one soft bounce are one soft bounce');
  await post({ events: [{ ...soft, id: 'evt-2' }] });
  assert.equal(s.policy.suppressions.get('retry@example.com')?.reason, 'soft_bounce', 'a second distinct event reaches the limit of 2');
  assert.equal((await post({ events: [{ ...soft, id: '' }] })).statusCode, 400, 'an empty id is refused');
  assert.equal((await post({ events: [{ type: 'bounce', email: 'noid@example.com', permanent: false }] })).json().duplicates, 0, 'without an id every delivery counts, as before');

  const headers = { authorization: `Bearer ${API_KEY}`, 'idempotency-key': 'order-77', 'content-type': 'application/json' };
  const payload = { ...emailBody, to: ['keep@example.com', 'gone@example.com'] };
  const first = await s.app.inject({ method: 'POST', url: '/v1/messages', headers, payload });
  assert.equal(first.statusCode, 202);
  await s.call('POST', '/v1/suppressions/events', { events: [{ type: 'bounce', email: 'gone@example.com' }] }, ADMIN_KEY);
  const replay = await s.app.inject({ method: 'POST', url: '/v1/messages', headers, payload });
  assert.deepEqual([replay.statusCode, replay.headers['idempotent-replayed'], replay.json().id], [200, 'true', first.json().id], 'the same body replays although one recipient is now suppressed');
  const changed = await s.app.inject({ method: 'POST', url: '/v1/messages', headers, payload: { ...payload, to: ['keep@example.com'] } });
  assert.equal(changed.json().error.code, 'IDEMPOTENCY_MISMATCH', 'a different body is still a conflict');
});

test('suppression list pages with the core opaque cursor; garbage, wrong-shape and old-format cursors are 400 INVALID_CURSOR', async (t) => {
  const s = await setup();
  t.after(() => s.app.close());
  for (const e of ['a@example.com', 'b@example.com', 'c@example.com']) s.policy.suppressions.add({ email: e, reason: 'manual', source: 'test' });
  const first = await s.call('GET', '/v1/suppressions?limit=2', undefined, ADMIN_KEY);
  assert.equal(first.json().items.length, 2);
  const next = await s.call('GET', `/v1/suppressions?limit=2&cursor=${encodeURIComponent(first.json().nextCursor)}`, undefined, ADMIN_KEY);
  assert.equal(next.json().items.length, 1);
  assert.equal(next.json().nextCursor, null);
  const seen = [...first.json().items, ...next.json().items].map((/** @type {{ email: string }} */ i) => i.email).sort();
  assert.deepEqual(seen, ['a@example.com', 'b@example.com', 'c@example.com']);
  const oldFormat = Buffer.from(`${Date.now()}:a@example.com`).toString('base64url');
  for (const bad of ['garbage', 'not!base64', Buffer.from('{"at":1}').toString('base64url'), Buffer.from('[1,2]').toString('base64url'), oldFormat]) {
    const res = await s.call('GET', `/v1/suppressions?cursor=${encodeURIComponent(bad)}`, undefined, ADMIN_KEY);
    assert.deepEqual([res.statusCode, res.json().error.code], [400, 'INVALID_CURSOR'], bad);
  }
});

test('bounce reports: one notification may name several recipients; its repetition counts for none of them', async (t) => {
  const s = await setup();
  t.after(() => s.app.close());
  const events = ['a@example.com', 'b@example.com'].flatMap((email) => [{ type: 'bounce', email, id: 'n1' }, { type: 'complaint', email, id: 'n1' }]);
  assert.deepEqual((await s.call('POST', '/v1/suppressions/events', { events }, ADMIN_KEY)).json(), { received: 4, suppressed: 4, duplicates: 0 });
  assert.deepEqual((await s.call('POST', '/v1/suppressions/events', { events }, ADMIN_KEY)).json(), { received: 4, suppressed: 0, duplicates: 4 });
  assert.equal(s.policy.suppressions.get('b@example.com')?.reason, 'hard_bounce');
});

test('bounce reports: when the event cannot be written nothing is, so the repetition of the notification counts', async (t) => {
  const s = await setup();
  t.after(() => s.app.close());
  const event = { type: /** @type {const} */ ('bounce'), email: 'a@example.com', id: 'n2' };
  assert.throws(() => s.policy.suppressions.report(event, 'hook', Date.now(), () => { throw new Error('disk full'); }), /disk full/);
  assert.equal(s.policy.suppressions.get('a@example.com'), undefined);
  assert.equal(s.policy.suppressions.report(event, 'hook').duplicate, false);
});

test('an opt-out outlives a bounce or a block on the same address, in either order', async (t) => {
  const s = await setup();
  t.after(() => s.app.close());
  const url = '/v1/suppressions/reader%40example.com';
  const at = async () => { const r = (await s.call('GET', url, undefined, ADMIN_KEY)).json().suppression; return r && [r.reason, r.optOut?.reason ?? null]; };
  const remove = async () => (await s.call('DELETE', url, undefined, ADMIN_KEY)).statusCode;
  const { suppressions } = s.policy;
  suppressions.add({ email: 'reader@example.com', reason: 'unsubscribe', source: 'link' });
  suppressions.report({ type: 'bounce', email: 'reader@example.com' }, 'hook');
  assert.deepEqual(await at(), ['hard_bounce', 'unsubscribe']);
  assert.equal(await remove(), 204);
  assert.deepEqual(await at(), ['unsubscribe', 'unsubscribe'], 'the bounce is gone, the wish of the reader is not');
  assert.deepEqual([await remove(), await at(), await remove()], [204, undefined, 404]);

  suppressions.add({ email: 'reader@example.com', reason: 'manual', source: 'ops' });
  const token = s.policy.unsubscribe?.url('reader@example.com').split('/').pop();
  assert.equal((await s.app.inject({ method: 'POST', url: `/v1/unsubscribe/${token}` })).statusCode, 200);
  assert.deepEqual(await at(), ['manual', 'unsubscribe'], 'an unsubscribe of a blocked address is noted');
  suppressions.add({ email: 'reader@example.com', reason: 'complaint', source: 'hook' });
  suppressions.add({ email: 'reader@example.com', reason: 'unsubscribe', source: 'link' });
  assert.deepEqual(await at(), ['manual', 'complaint'], 'the stronger opt-out stays');
});
