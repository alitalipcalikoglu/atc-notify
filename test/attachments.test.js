import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Ids } from '@atc-web/atc-service-core/ids';
import { NotifyApi } from '../src/app.js';
import { EmailChannel } from '../src/channels/email.js';
import { AttachmentError, MediaClient } from '../src/net/media-client.js';
import { Worker } from '../src/worker.js';
import { API_KEY, emailBody, silentLog, templates, testConfig, testEmailChannel, testPolicy, testPresence, testQueue } from './helpers.js';

const MEDIA = 'https://media.local';
const WRITE_KEY = 'w'.repeat(40);
const config = testConfig({ NOTIFY_API_KEYS: `test:${API_KEY},writer:${WRITE_KEY}:write`, MEDIA_URL: MEDIA, MEDIA_API_KEY: 'm'.repeat(40), MAX_ATTACHMENT_BYTES: '2048', RECIPIENT_HOURLY_LIMIT: '0' });
const pdf = Ids.create('fil');
const png = Ids.create('fil');
const exe = Ids.create('fil');
const big = Ids.create('fil');
const gone = Ids.create('fil');
const liar = Ids.create('fil');
/** @type {Record<string, { name: string, mime: string, size: number, deletedAt: string|null, bytes: Buffer }>} */
const files = {
  [pdf]: { name: 'invoice.pdf', mime: 'application/pdf', size: 1000, deletedAt: null, bytes: Buffer.alloc(1000, 1) },
  [png]: { name: 'logo.png', mime: 'image/png', size: 1000, deletedAt: null, bytes: Buffer.alloc(1000, 2) },
  [exe]: { name: 'setup.exe', mime: 'application/x-msdownload', size: 10, deletedAt: null, bytes: Buffer.alloc(10) },
  [big]: { name: 'big.pdf', mime: 'application/pdf', size: 4096, deletedAt: null, bytes: Buffer.alloc(4096) },
  [gone]: { name: 'old.pdf', mime: 'application/pdf', size: 10, deletedAt: '2025-01-01T00:00:00.000Z', bytes: Buffer.alloc(10) },
  [liar]: { name: 'liar.pdf', mime: 'application/pdf', size: 100, deletedAt: null, bytes: Buffer.alloc(3000) },
};
/** @type {{ method: string, url: string, auth: string|null }[]} */
const calls = [];
/** @type {typeof fetch} */
const fakeFetch = async (input, init) => {
  const url = String(input);
  const headers = /** @type {Record<string, string>} */ (init?.headers ?? {});
  calls.push({ method: init?.method ?? 'GET', url, auth: headers.authorization ?? null });
  if (url === 'https://down.local/v1/files/x') throw new TypeError('fetch failed');
  const u = new URL(url);
  let m = /^\/v1\/files\/([^/]+)$/.exec(u.pathname);
  if (m) {
    const f = files[m[1]];
    if (!f) return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'file not found' } }), { status: 404 });
    return Response.json({ file: { id: m[1], name: f.name, mime: f.mime, size: f.size, deletedAt: f.deletedAt } });
  }
  m = /^\/v1\/files\/([^/]+)\/urls$/.exec(u.pathname);
  if (m) return Response.json({ urls: { original: { url: `${MEDIA}/files/${m[1]}/original?sig=abc&exp=1`, expiresAt: null } } });
  m = /^\/files\/([^/]+)\/original$/.exec(u.pathname);
  if (m) return new Response(new Uint8Array(files[m[1]].bytes), { headers: { 'content-type': files[m[1]].mime } });
  return new Response('nope', { status: 500 });
};
const media = new MediaClient(/** @type {NonNullable<typeof config.media>} */ (config.media), fakeFetch);
const queue = testQueue(config);
const policy = testPolicy(config, queue);
const { channel, sent } = testEmailChannel(config, { media });
const worker = new Worker({ queue, presence: testPresence(), channels: [channel], log: silentLog, outbox: policy.outbox, options: { concurrency: 5, pollMs: 50, retentionDays: 1, heartbeatMs: 1000, drainMs: 1000 } });
/** @type {import('fastify').FastifyInstance} */
let app;
const auth = { authorization: `Bearer ${API_KEY}` };
const send = (/** @type {object[]} */ attachments) => app.inject({ method: 'POST', url: '/v1/messages', headers: auth, payload: { ...emailBody, attachments } });

before(async () => {
  app = await new NotifyApi({ config, queue, ...policy, presence: testPresence(), templates, channels: [channel], version: '1.0.0', logger: silentLog }).build();
  await app.ready();
});
after(() => app.close());

test('attachments: fetched from atc-media at send time (record, signed URL, bytes) and attached with the file name and type', async () => {
  const res = await send([{ mediaId: pdf }, { mediaId: png, filename: 'brand.png' }]);
  assert.equal(res.statusCode, 202, res.body);
  assert.deepEqual(res.json().attachments, [{ mediaId: pdf }, { mediaId: png, filename: 'brand.png' }]);
  await worker.tick();
  assert.equal(queue.get(res.json().id, 'test')?.status, 'sent');
  const mail = /** @type {any} */ (sent.at(-1));
  assert.equal(mail.attachments.length, 2);
  assert.equal(mail.attachments[0].filename, 'invoice.pdf');
  assert.equal(mail.attachments[0].contentType, 'application/pdf');
  assert.equal(Buffer.compare(mail.attachments[0].content, files[pdf].bytes), 0);
  assert.equal(mail.attachments[1].filename, 'brand.png');
  const forPdf = calls.filter((c) => c.url.includes(pdf));
  assert.deepEqual(forPdf.map((c) => `${c.method} ${new URL(c.url).pathname}`), [`GET /v1/files/${pdf}`, `POST /v1/files/${pdf}/urls`, `GET /files/${pdf}/original`]);
  assert.equal(forPdf[0].auth, `Bearer ${'m'.repeat(40)}`);
  assert.equal(forPdf[2].auth, null, 'the signed URL carries its own authorisation');
  assert.ok(forPdf.every((c) => c.url.startsWith(MEDIA)), 'every request goes through MEDIA_URL');
  assert.match((await app.inject({ url: '/v1/info' })).body, /"attachments"/);
});

test('attachments: a missing, deleted, disallowed or oversized file fails the message for good with ATTACHMENT_UNAVAILABLE', async () => {
  const cases = [
    { att: [{ mediaId: Ids.create('fil') }], re: /not found/ },
    { att: [{ mediaId: gone }], re: /is deleted/ },
    { att: [{ mediaId: exe }], re: /not an allowed attachment type/ },
    { att: [{ mediaId: big }], re: /budget/ },
    { att: [{ mediaId: pdf }, { mediaId: pdf }, { mediaId: pdf }], re: /budget left for this message/ },
    { att: [{ mediaId: liar }], re: /larger than its record says/ },
  ];
  for (const c of cases) {
    const id = (await send(c.att)).json().id;
    await worker.tick();
    const row = queue.get(id, 'test');
    assert.equal(row?.status, 'failed', JSON.stringify(c.att));
    assert.equal(row?.attempts, 1, 'never retried');
    assert.match(row?.last_error ?? '', /^ATTACHMENT_UNAVAILABLE: /);
    assert.match(row?.last_error ?? '', c.re);
  }
  const failed = policy.outbox.due(Date.now() + 1, 100).filter((e) => e.type === 'message.failed');
  assert.equal(failed.length, cases.length);
  assert.match(JSON.parse(failed[0].data).lastError ?? '', /ATTACHMENT_UNAVAILABLE/);
});

test('attachments: readwrite and admin keys only; a write key is refused before anything is read from atc-media', async () => {
  const before = calls.length;
  const res = await app.inject({ method: 'POST', url: '/v1/messages', headers: { authorization: `Bearer ${WRITE_KEY}` }, payload: { ...emailBody, attachments: [{ mediaId: pdf }] } });
  assert.equal(res.statusCode, 403);
  assert.equal(res.json().error.code, 'FORBIDDEN');
  assert.equal(calls.length, before, 'no call to atc-media');
  const plain = await app.inject({ method: 'POST', url: '/v1/messages', headers: { authorization: `Bearer ${WRITE_KEY}` }, payload: emailBody });
  assert.equal(plain.statusCode, 202, 'the same key still sends mail without attachments');
});

test('attachments: request validation (id pattern, filename, count), refused without MEDIA_URL, and atc-media being down is also final', async () => {
  assert.equal((await send([{ mediaId: 'not-an-id' }])).statusCode, 400);
  assert.equal((await send([{ mediaId: pdf, filename: '../x.pdf' }])).statusCode, 400);
  assert.equal((await send([])).statusCode, 400);
  assert.equal((await send(Array.from({ length: 6 }, () => ({ mediaId: pdf })))).statusCode, 400);

  const plain = testConfig();
  const q = testQueue(plain);
  const bare = await new NotifyApi({ config: plain, queue: q, ...testPolicy(plain, q), presence: testPresence(), templates, channels: [testEmailChannel(plain).channel], version: '1.0.0', logger: silentLog }).build();
  const refused = await bare.inject({ method: 'POST', url: '/v1/messages', headers: auth, payload: { ...emailBody, attachments: [{ mediaId: pdf }] } });
  assert.equal(refused.statusCode, 400);
  assert.equal(refused.json().error.code, 'ATTACHMENTS_UNAVAILABLE');
  await bare.close();

  const down = new MediaClient({ url: 'https://down.local', apiKey: 'x'.repeat(40), timeoutMs: 500 }, fakeFetch);
  await assert.rejects(() => down.attachment({ mediaId: 'x' }, { maxBytes: 10, mimeTypes: ['application/pdf'] }), (e) => e instanceof AttachmentError && e.retryable === false && /unreachable/.test(e.message));
  const noMedia = new EmailChannel({ templates, from: 'x@y.z', transport: { async sendMail() { return { messageId: 'm' }; }, async verify() {}, close() {} } });
  await assert.rejects(() => noMedia.deliver('msg', /** @type {any} */ ({ ...emailBody, attachments: [{ mediaId: pdf }] })), /MEDIA_URL/);
  assert.equal(noMedia.isRetryable(new AttachmentError('x')), false);
});

test('config: MEDIA_URL and MEDIA_API_KEY come together, https only, MIME list validated', () => {
  assert.throws(() => testConfig({ MEDIA_URL: MEDIA }), /MEDIA_URL and MEDIA_API_KEY must be set together/);
  assert.throws(() => testConfig({ MEDIA_URL: 'http://media.local', MEDIA_API_KEY: 'm'.repeat(40) }), /https/);
  assert.equal(testConfig({ MEDIA_URL: 'http://media.local', MEDIA_API_KEY: 'm'.repeat(40), ALLOW_INSECURE_URLS: 'true' }).media?.url, 'http://media.local');
  assert.throws(() => testConfig({ MEDIA_URL: MEDIA, MEDIA_API_KEY: 'short' }), /at least 32/);
  assert.throws(() => testConfig({ ATTACHMENT_MIME_TYPES: 'pdf' }), /not a MIME type/);
  assert.deepEqual(testConfig({ ATTACHMENT_MIME_TYPES: 'application/pdf, image/png' }).attachmentMimeTypes, ['application/pdf', 'image/png']);
  assert.equal(testConfig().maxAttachmentBytes, 10 * 1024 * 1024);
  assert.equal(testConfig().maxScheduleDays, 30);
  assert.equal(config.media?.timeoutMs, 10_000);
});

test('attachments: an answer of atc-media that breaks off, at any of the three steps, is ATTACHMENT_UNAVAILABLE too', async () => {
  const cut = () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"file":')); }, pull(c) { c.error(new TypeError('terminated')); } }));
  for (const step of [/\/files\/[^/]+$/, /\/urls\?/, /\/original\?/]) {
    const client = new MediaClient({ url: MEDIA, apiKey: 'm'.repeat(40), timeoutMs: 1_000 }, async (input, init) => (step.test(String(input)) ? cut() : fakeFetch(input, init)));
    await assert.rejects(client.attachment({ mediaId: pdf }, { maxBytes: 2048, mimeTypes: ['application/pdf'] }), (err) => err instanceof AttachmentError && err.message === 'ATTACHMENT_UNAVAILABLE: atc-media: terminated', String(step));
  }
});
