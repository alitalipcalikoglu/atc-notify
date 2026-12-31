import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { requestOptions } from '@atc-web/atc-service-core/fastify';
import { NotifyApi } from '../src/app.js';
import { EmailChannel } from '../src/channels/email.js';
import { Backoff } from '../src/queue.js';
import { SuppressionStore } from '../src/suppressions.js';
import { Worker } from '../src/worker.js';
import { API_KEY, emailBody, silentLog, templates, testConfig, testDeps, testEmailChannel, testPresence } from './helpers.js';

const DAY = 86_400_000;
const auth = { authorization: `Bearer ${API_KEY}` };

/**
 * A small SMTP server; `reply` answers a command line, or undefined for the usual reply.
 * @param {import('node:test').TestContext} t
 * @param {(line: string) => string|undefined} reply
 */
async function smtp(t, reply) {
  /** @type {{ rcpt: string[], data: string }[]} Mails taken. */
  const mails = [];
  /** @type {Set<import('node:net').Socket>} */
  const sockets = new Set();
  const server = createServer((c) => {
    sockets.add(c);
    let buffer = '';
    let inData = false;
    let mail = { rcpt: /** @type {string[]} */ ([]), data: '' };
    c.on('error', () => {});
    c.on('close', () => sockets.delete(c));
    const usual = (/** @type {string} */ line) => {
      if (line.startsWith('EHLO')) return '250-test\r\n250 AUTH PLAIN';
      if (line.startsWith('AUTH')) return '235 ok';
      if (line === 'DATA') return '354 go';
      return '250 ok';
    };
    c.write('220 test\r\n');
    c.on('data', (chunk) => {
      buffer += chunk;
      for (let i = buffer.indexOf('\r\n'); i >= 0; i = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        if (inData) {
          if (line !== '.') { mail.data += `${line}\n`; continue; }
          inData = false;
          mails.push(mail);
          mail = { rcpt: [], data: '' };
          c.write('250 taken\r\n');
          continue;
        }
        if (line.startsWith('MAIL FROM')) mail = { rcpt: [], data: '' };
        const answer = reply(line) ?? usual(line);
        if (line.startsWith('RCPT TO') && answer.startsWith('250')) mail.rcpt.push(/<(.+)>/.exec(line)?.[1] ?? '');
        if (answer.startsWith('354')) inData = true;
        c.write(`${answer}\r\n`);
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(null)));
  t.after(() => { for (const s of sockets) s.destroy(); server.close(); });
  return { mails, url: `smtp://user:pass@127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}` };
}

/** API, worker and a clock moved by hand, sending through `smtpUrl` or a recording transport. @param {import('node:test').TestContext} t @param {{ smtpUrl?: string, env?: Record<string, string>, log?: import('../src/types.js').MinimalLogger }} [o] */
async function system(t, { smtpUrl, env = {}, log = silentLog } = {}) {
  const config = testConfig(env);
  const deps = testDeps(config);
  const recording = testEmailChannel(config);
  const channel = smtpUrl ? new EmailChannel({ templates, from: config.smtpFrom, smtpUrl }) : recording.channel;
  const clock = { t: Date.now() + 60_000 }; // ahead of the API's own clock, however slowly it starts: what it accepts is due
  const worker = new Worker({
    queue: deps.queue, presence: testPresence(), channels: [channel], log, suppressions: deps.suppressions, quota: deps.quota, outbox: deps.outbox, now: () => clock.t,
    options: { concurrency: config.workerConcurrency, pollMs: 50, retentionDays: 30, heartbeatMs: 1_000, drainMs: 1_000 },
  });
  const app = await new NotifyApi({ config, ...deps, presence: testPresence(), templates, channels: [channel], version: '1.0.0', logger: silentLog }).build();
  await app.ready();
  t.after(async () => { channel.close(); await app.close(); });
  const post = (/** @type {object} */ payload, /** @type {string} */ url = '/v1/messages', headers = {}) => app.inject({ method: 'POST', url, headers: { ...auth, ...headers }, payload });
  const get = async (/** @type {string} */ id) => (await app.inject({ url: `/v1/messages/${id}`, headers: auth })).json();
  return { ...deps, config, worker, clock, post, get, app, sent: recording.sent };
}

test('a refused login, greeting or sender keeps the mail queued; a refused recipient or content fails it', async (t) => {
  /** @type {[string, (line: string) => string|undefined, string][]} */
  const cases = [
    ['login', (l) => (l.startsWith('AUTH') ? '535 5.7.8 bad credentials' : undefined), 'queued'],
    ['sender', (l) => (l.startsWith('MAIL FROM') ? '550 5.7.1 sender not allowed' : undefined), 'queued'],
    ['authentication required at RCPT', (l) => (l.startsWith('RCPT') ? '530 5.7.0 authentication required' : undefined), 'queued'],
    ['recipient', (l) => (l.startsWith('RCPT') ? '550 5.1.1 no such user' : undefined), 'failed'],
    ['content', (l) => (l === 'DATA' ? '554 5.7.1 rejected' : undefined), 'failed'],
  ];
  for (const [name, reply, status] of cases) {
    const { url } = await smtp(t, reply);
    const s = await system(t, { smtpUrl: url });
    const { id } = (await s.post(emailBody)).json();
    await s.worker.tick();
    const m = await s.get(id);
    assert.deepEqual([m.status, m.attempts], [status, 1], `${name}: ${m.lastError}`);
  }
});

test('a deferred recipient is tried again alone, a refused one fails the message, nobody gets it twice', async (t) => {
  let full = true;
  const server = await smtp(t, (l) => {
    if (l.includes('bad@')) return '550 5.1.1 no such user';
    if (l.includes('full@') && full) return '451 4.2.2 mailbox busy';
    return undefined;
  });
  const s = await system(t, { smtpUrl: server.url });
  const { id } = (await s.post({ ...emailBody, to: ['good@example.com', 'full@example.com'], bcc: ['bad@example.com'] })).json();
  await s.worker.tick();
  let m = await s.get(id);
  assert.deepEqual([m.status, m.attempts, m.sentAt], ['queued', 1, null]);
  assert.equal(m.lastError, '2 of 3 recipients rejected (451 4.2.2, 550 5.1.1)');
  assert.deepEqual(m.rejected, [{ field: 'to', email: 'full@example.com', error: '451 4.2.2', permanent: false }, { field: 'bcc', error: '550 5.1.1', permanent: true }]);

  full = false;
  s.clock.t += 10_000;
  await s.worker.tick();
  m = await s.get(id);
  assert.deepEqual(server.mails.map((x) => x.rcpt), [['good@example.com'], ['full@example.com']]);
  assert.match(server.mails[1].data, /^To: good@example\.com, full@example\.com$/m, 'the headers still name everyone');
  assert.doesNotMatch(server.mails[1].data, /bad@example\.com/);
  assert.equal(m.status, 'failed');
  assert.deepEqual(m.rejected, [{ field: 'bcc', error: '550 5.1.1', permanent: true }]);
  const event = JSON.parse(s.outbox.due(s.clock.t).at(-1)?.data ?? '{}');
  assert.deepEqual([event.status, event.rejected.length], ['failed', 1]);

  const ids = server.mails.map((x) => /^Message-ID: (.+)$/mi.exec(x.data)?.[1]);
  assert.deepEqual(ids, [`<${id}@test.local>`, `<${id}@test.local>`]);

  // A manual retry goes to whoever has not got it, and only they count against the quota.
  const before = s.queue.db.prepare("SELECT n FROM send_counts WHERE scope = 'rcpt:good@example.com'").get();
  assert.equal((await s.post({}, `/v1/messages/${id}/retry`)).statusCode, 200);
  assert.deepEqual(s.queue.db.prepare("SELECT n FROM send_counts WHERE scope = 'rcpt:good@example.com'").get(), before);
  await s.worker.tick();
  assert.equal(server.mails.length, 2);
  assert.deepEqual((await s.get(id)).rejected, m.rejected);
});

test('a message every recipient deferred is retried; the last attempt fails it', async (t) => {
  const server = await smtp(t, (l) => (l.startsWith('RCPT') ? '451 4.3.0 later' : undefined));
  const s = await system(t, { smtpUrl: server.url, env: { MAX_ATTEMPTS: '2' } });
  const { id } = (await s.post(emailBody)).json();
  await s.worker.tick();
  assert.equal((await s.get(id)).status, 'queued');
  s.clock.t += 10_000;
  await s.worker.tick();
  const m = await s.get(id);
  assert.deepEqual([m.status, m.attempts, m.rejected.length, m.providerId], ['failed', 2, 1, null]);
});

test('the default retry window covers an outage of hours', () => {
  const c = testConfig({ MAX_ATTEMPTS: '', BACKOFF_BASE_MS: '', BACKOFF_CAP_MS: '' });
  const w = new Backoff(c.backoffBaseMs, c.backoffCapMs).window(c.maxAttempts);
  assert.deepEqual([c.maxAttempts, w], [16, { minMs: 11_557_500, maxMs: 23_115_000 }]);
  assert.ok(w.minMs > 3 * 3_600_000 && w.maxMs < 6.5 * 3_600_000, 'the "3 to 6.5 hours" of the documentation');
});

test('a weaker report never replaces a stronger suppression', () => {
  const { suppressions } = testDeps(testConfig());
  const blocked = (/** @type {string} */ e) => suppressions.partition([e], { transactional: true }).suppressed.length === 1;
  for (const reason of /** @type {const} */ (['manual', 'hard_bounce', 'soft_bounce'])) {
    const email = `${reason}@example.com`;
    suppressions.add({ email, reason, source: 'first' });
    assert.equal(suppressions.report({ type: 'complaint', email }, 'hook').row?.reason, reason);
    assert.equal(suppressions.add({ email, reason: 'unsubscribe', source: 'link' }).source, 'first');
    assert.ok(blocked(email), reason);
  }
  suppressions.add({ email: 'c@example.com', reason: 'complaint', source: 'hook' });
  assert.equal(suppressions.report({ type: 'bounce', email: 'c@example.com' }, 'hook').row?.reason, 'hard_bounce', 'a stronger one does');
  assert.ok(blocked('c@example.com'));
});

test('soft bounces far apart do not add up, and their counters do not stay for ever', () => {
  const { queue } = testDeps(testConfig());
  const s = new SuppressionStore(queue.db, { softBounceLimit: 3, softBounceWindowMs: 30 * DAY });
  const soft = (/** @type {number} */ day) => s.report({ type: 'bounce', permanent: false, email: 'a@example.com' }, 'hook', day * DAY).row;
  assert.deepEqual([soft(0), soft(200), soft(400), soft(401)], [null, null, null, null]);
  assert.equal(soft(402)?.reason, 'soft_bounce');
  s.report({ type: 'bounce', permanent: false, email: 'b@example.com' }, 'hook', 0);
  assert.deepEqual([s.purge(30 * DAY), s.purge(31 * DAY)], [0, 1]);
});

test('transactional mail is sent before bulk mail that has waited longer', async (t) => {
  const s = await system(t, { env: { WORKER_CONCURRENCY: '2' } });
  for (let i = 0; i < 4; i++) s.queue.enqueue({ apiKeyId: 'test', channel: 'email', payload: { ...emailBody, to: [`bulk${i}@example.com`] } }, 1_000 + i);
  await s.post({ ...emailBody, to: ['reset@example.com'], transactional: true });
  await s.worker.tick();
  assert.deepEqual(s.sent.map((m) => /** @type {string[]} */ (m.to)[0]).sort(), ['bulk0@example.com', 'reset@example.com']);
});

test('an idempotent repeat with another sendAt is a conflict; the same one replays, also when the recipient is suppressed by now', async (t) => {
  const s = await system(t);
  const at = (/** @type {number} */ h) => new Date(Date.now() + h * 3_600_000).toISOString();
  const [one, two] = [at(1), at(2)];
  const key = { 'idempotency-key': 'order-42-mail' };
  const first = await s.post({ ...emailBody, sendAt: one }, undefined, key);
  assert.equal(first.statusCode, 202);
  for (const body of [{ ...emailBody, sendAt: two }, emailBody]) {
    const r = await s.post(body, undefined, key);
    assert.deepEqual([r.statusCode, r.json().error.code], [409, 'IDEMPOTENCY_MISMATCH']);
  }
  s.suppressions.add({ email: 'a@example.com', reason: 'manual', source: 'test' });
  const again = await s.post({ ...emailBody, sendAt: one }, undefined, key);
  assert.deepEqual([again.statusCode, again.json().id], [200, first.json().id]);
});

test('retrying one message counts against the quota like a fresh send', async (t) => {
  const s = await system(t, { env: { RECIPIENT_HOURLY_LIMIT: '1' } });
  const { id } = (await s.post(emailBody)).json();
  const [row] = s.queue.claim(1);
  s.queue.markFailure(row, /** @type {string} */ (row.owner_token), 'x', { final: true });
  const r = await s.post({}, `/v1/messages/${id}/retry`);
  assert.deepEqual([r.statusCode, r.json().error.code, r.json().error.details[0].scope], [429, 'QUOTA_EXCEEDED', 'recipient']);
  assert.ok(Number(r.headers['retry-after']) > 0);
  assert.equal((await s.get(id)).status, 'failed');
});

test('a message a crashed worker held is taken up again within the default lock time', async (t) => {
  const s = await system(t);
  const { id } = (await s.post(emailBody)).json();
  s.queue.claim(1, s.clock.t);
  s.worker.recover();
  assert.equal(s.queue.get(id, null)?.status, 'processing', 'another worker may still hold it');
  s.clock.t += 30_001;
  await s.worker.tick();
  assert.equal((await s.get(id)).status, 'sent');
});

test('refused addresses reach neither logs, errors, events nor the views; only "to" is named, as everywhere', async (t) => {
  const hidden = ['cc@hidden.example', 'bcc@hidden.example'];
  /** @type {[string, (line: string) => string|undefined, RegExp][]} */
  const cases = [
    ['each recipient', (l) => (l.startsWith('RCPT') ? `550 5.1.1 ${l.slice(8)}: no such user` : undefined), /^3 of 3 recipients rejected \(550 5\.1\.1\)$/],
    ['one recipient', (l) => (l.includes('bcc@') ? '550-5.1.1 <bcc@hidden.example>\r\n550 5.1.1 unknown' : undefined), /^1 of 3 recipients rejected \(550 5\.1\.1\)$/],
    ['content', (l) => (l === 'DATA' ? '554 5.7.1 <bcc@hidden.example>: refused' : undefined), /^mail server refused DATA: 554 5\.7\.1$/],
    ['login', (l) => (l.startsWith('AUTH') ? '535 bcc@hidden.example unknown' : undefined), /^mail server refused AUTH.*: 535$/],
  ];
  for (const [name, reply, lastError] of cases) {
    const { url } = await smtp(t, reply);
    /** @type {string[]} */
    const lines = [];
    const keep = (/** @type {any[]} */ ...args) => { lines.push(inspect(args, { depth: 10, showHidden: false })); };
    const s = await system(t, { smtpUrl: url, env: { MAX_ATTEMPTS: '1' }, log: /** @type {any} */ ({ info: keep, warn: keep, error: keep, debug: keep }) });
    const { id } = (await s.post({ ...emailBody, cc: [hidden[0]], bcc: [hidden[1]] })).json();
    await s.worker.tick();
    const list = await s.app.inject({ url: '/v1/messages?status=failed', headers: auth });
    const event = s.outbox.due(s.clock.t).at(-1)?.data ?? '';
    const m = await s.get(id);
    assert.match(m.lastError, lastError, name);
    assert.ok(lines.length > 0 && event.includes(id) && list.body.includes(id));
    for (const text of [...lines, list.body, event, JSON.stringify(m)]) assert.doesNotMatch(text, /hidden\.example/, name);
    assert.doesNotMatch(lines.join('\n'), /a@example\.com/, `${name}: not even "to" in the logs`);
    const fields = m.rejected.map((/** @type {any} */ r) => [r.field, r.email]);
    assert.deepEqual(fields, { 'each recipient': [['to', 'a@example.com'], ['cc', undefined], ['bcc', undefined]], 'one recipient': [['bcc', undefined]] }[name] ?? []);
  }
});

test('one mailbox named twice in different spelling is refused and retried as one', async (t) => {
  let full = true;
  const server = await smtp(t, (l) => (l.startsWith('RCPT') && full ? '451 4.2.2 busy' : undefined));
  const s = await system(t, { smtpUrl: server.url });
  const { id } = (await s.post({ ...emailBody, to: ['A@example.com'], cc: ['a@example.com', 'b@example.com'] })).json();
  await s.worker.tick();
  assert.equal((await s.get(id)).rejected.length, 3);
  full = false;
  s.clock.t += 10_000;
  await s.worker.tick();
  assert.equal((await s.get(id)).status, 'sent');
  assert.ok(server.mails.some((m) => m.rcpt.some((r) => r.toLowerCase() === 'a@example.com')), 'sent means the mailbox got it');
});

test('the request log leaves out addresses and unsubscribe tokens; a failed probe the server text', async (t) => {
  const { stream } = /** @type {any} */ (requestOptions({ trustedProxies: [] }).logger); // the one stream every logger writes to
  const lines = t.mock.method(stream, 'write', () => true).mock;
  const { url } = await smtp(t, (l) => (l.startsWith('AUTH') ? '535 5.7.8 x@hidden.example unknown' : undefined));
  const config = testConfig({ LOG_LEVEL: 'info' });
  const channel = new EmailChannel({ templates, from: config.smtpFrom, smtpUrl: url });
  const app = await new NotifyApi({ config, ...testDeps(config), presence: testPresence(), templates, channels: [channel], version: '1.0.0' }).build();
  t.after(async () => { channel.close(); await app.close(); });
  for (const path of ['/v1/messages?to=x@hidden.example', '/v1/suppressions/x%40hidden.example', '/v1/unsubscribe/dG9rZW4.mac', '/nope/x@hidden.example']) await app.inject({ url: path, headers: auth });
  assert.equal((await app.inject({ url: '/ready' })).statusCode, 503);
  const text = lines.calls.map((/** @type {any} */ c) => String(c.arguments[0])).join('');
  assert.match(text, /"url":"\/v1\/messages"/);
  assert.match(text, /mail server refused AUTH[^"]*: 535 5\.7\.8/);
  assert.doesNotMatch(text, /hidden\.example|dG9rZW4/);
});
