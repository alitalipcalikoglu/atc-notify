import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { createServer as createTlsServer } from 'node:tls';
import { EmailChannel } from '../src/channels/email.js';
import { emailBody, templates } from './helpers.js';

// A real SMTP conversation over a socket: what nodemailer sends, and what its errors carry, is what the channel sees.

const dir = mkdtempSync(join(tmpdir(), 'notify-smtp-'));
after(() => rmSync(dir, { recursive: true, force: true }));

/**
 * A minimal local mail server.
 * @param {{ rcpt?: Record<string, string>, data?: string, auth?: string, mail?: string, tls?: { key: Buffer, cert: Buffer } }} [replies]  `rcpt` by address; the rest replaces the success reply.
 */
async function smtpServer({ rcpt = {}, data = '250 2.0.0 queued', auth = '235 2.7.0 ok', mail = '250 2.1.0 ok', tls } = {}) {
  /** @type {string[]} */ const commands = [];
  /** @type {string[]} */ const messages = [];
  /** @type {Set<import('node:net').Socket>} */ const sockets = new Set();
  const serve = (/** @type {import('node:net').Socket} */ socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    socket.setEncoding('utf8');
    let buffer = '';
    let body = /** @type {string[]|null} */ (null);
    let accepted = 0;
    socket.write('220 fake ESMTP\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk;
      for (let at = buffer.indexOf('\r\n'); at >= 0; at = buffer.indexOf('\r\n')) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        if (body) {
          if (line === '.') { messages.push(body.join('\r\n')); body = null; socket.write(`${data}\r\n`); } else body.push(line.startsWith('..') ? line.slice(1) : line);
          continue;
        }
        commands.push(line);
        if (/^EHLO/i.test(line)) socket.write('250-fake\r\n250-PIPELINING\r\n250-8BITMIME\r\n250 AUTH PLAIN\r\n');
        else if (/^AUTH/i.test(line)) socket.write(`${auth}\r\n`);
        else if (/^MAIL FROM/i.test(line)) { accepted = 0; socket.write(`${mail}\r\n`); }
        else if (/^RCPT TO/i.test(line)) {
          const reply = rcpt[/<(.*)>/.exec(line)?.[1] ?? ''] ?? '250 2.1.5 ok';
          if (reply.startsWith('2')) accepted += 1;
          socket.write(`${reply}\r\n`);
        } else if (/^DATA/i.test(line)) {
          // A pipelining client sends DATA before it has read the replies; with nobody accepted the server refuses it.
          if (accepted) { body = []; socket.write('354 go\r\n'); } else socket.write('554 5.5.1 no valid recipients\r\n');
        }
        else if (/^QUIT/i.test(line)) socket.end('221 bye\r\n');
        else socket.write('250 ok\r\n');
      }
    });
  };
  const server = tls ? createTlsServer(tls, serve) : createServer(serve);
  server.on('tlsClientError', () => {});
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    port,
    commands,
    messages,
    close: () => { for (const s of sockets) s.destroy(); return new Promise((resolve) => server.close(resolve)); },
  };
}

/** The channel as the worker builds it: pooled nodemailer transport from a URL. @param {string} smtpUrl */
const channelFor = (smtpUrl) => new EmailChannel({ templates, from: 'Shop A.Ş. <no-reply@example.com>', smtpUrl });

/** @param {import('node:test').TestContext} t @param {Parameters<typeof smtpServer>[0]} [replies] */
async function system(t, replies) {
  const server = await smtpServer(replies);
  const channel = channelFor(`smtp://user:p%40ss@127.0.0.1:${server.port}`);
  t.after(async () => { channel.close(); await server.close(); });
  return { server, channel };
}

const payload = { .../** @type {any} */ (emailBody), to: ['a@example.com'], cc: ['b@example.com'], bcc: ['c@example.com'] };

test('SMTP: the pool and every timeout reach the transport', () => {
  const channel = channelFor('smtp://user:pass@127.0.0.1:2525');
  const { options } = /** @type {any} */ (channel.transport).transporter;
  assert.deepEqual(
    [options.host, options.port, options.pool, options.maxConnections, options.connectionTimeout, options.greetingTimeout, options.socketTimeout],
    ['127.0.0.1', 2525, true, 5, 10_000, 10_000, 30_000],
  );
  channel.close();
});

test('SMTP: a full conversation logs in, names every recipient in the envelope and delivers the message', async (t) => {
  const { server, channel } = await system(t);
  await channel.verify();
  const result = await channel.deliver('m1', { ...payload, replyTo: 'help@example.com' });
  assert.deepEqual(result, { providerId: '<m1@example.com>', rejected: [] });
  assert.ok(server.commands.includes(`AUTH PLAIN ${Buffer.from('\0user\0p@ss').toString('base64')}`), server.commands.join(' | '));
  assert.ok(server.commands.some((c) => c.startsWith('MAIL FROM:<no-reply@example.com>')));
  assert.deepEqual(server.commands.filter((c) => c.startsWith('RCPT TO')).map((c) => /<(.*)>/.exec(c)?.[1]), payload.to.concat(payload.cc, payload.bcc));
  const [message] = server.messages;
  for (const header of ['Message-ID: <m1@example.com>', 'X-Notify-Id: m1', 'Reply-To: help@example.com', 'Subject: Hi', 'Cc: b@example.com']) assert.ok(message.toLowerCase().includes(header.toLowerCase()), header);
  assert.equal(/^Bcc:/m.test(message), false, 'the blind copy is not named in the message');
  assert.match(message, /Line one/);
});

test('SMTP: partial rejection reports who was refused and whether it is final', async (t) => {
  const { server, channel } = await system(t, { rcpt: { 'b@example.com': '550 5.1.1 no such user', 'c@example.com': '450 4.2.0 greylisted' } });
  const result = await channel.deliver('m2', payload);
  assert.deepEqual(result.rejected, [{ email: 'b@example.com', error: '550 5.1.1', permanent: true }, { email: 'c@example.com', error: '450 4.2.0', permanent: false }]);
  assert.equal(server.messages.length, 1);
});

test('SMTP: when every recipient is refused nothing is sent and each keeps its own answer', async (t) => {
  const { server, channel } = await system(t, { rcpt: { 'a@example.com': '550 5.1.1 gone', 'b@example.com': '452 4.2.2 full', 'c@example.com': '552 5.2.2 quota' } });
  const result = await channel.deliver('m3', payload);
  assert.equal(result.providerId, null);
  assert.deepEqual(result.rejected.map((r) => [r.email, r.permanent]), [['a@example.com', true], ['b@example.com', false], ['c@example.com', false]]);
  assert.equal(server.messages.length, 0);
});

test('SMTP: refusals of the message, the sender and the login are told apart', async (t) => {
  /** @param {Parameters<typeof smtpServer>[0]} replies */
  const failure = async (replies) => {
    const { channel } = await system(t, replies);
    const err = await channel.deliver('m4', /** @type {any} */ (emailBody)).then(() => assert.fail('delivery should fail'), (e) => e);
    return [channel.describe(err), channel.isRetryable(err)];
  };
  assert.deepEqual(await failure({ data: '554 5.7.1 rejected by policy' }), ['mail server refused DATA: 554 5.7.1', false]);
  assert.deepEqual(await failure({ data: '451 4.3.0 try later' }), ['mail server refused DATA: 451 4.3.0', true]);
  assert.deepEqual(await failure({ mail: '550 5.7.1 sender not allowed' }), ['mail server refused MAIL FROM: 550 5.7.1', true]);
  assert.deepEqual(await failure({ auth: '535 5.7.8 bad credentials' }), ['mail server refused AUTH PLAIN: 535 5.7.8', true]);
});

test('SMTP: a server that cannot be reached is retried', async () => {
  const server = await smtpServer();
  await server.close();
  const channel = channelFor(`smtp://127.0.0.1:${server.port}`);
  const err = await channel.deliver('m5', /** @type {any} */ (emailBody)).then(() => assert.fail('delivery should fail'), (e) => e);
  assert.equal(channel.isRetryable(err), true);
  channel.close();
});

test('SMTP: smtps checks the server certificate unless the URL turns that off', async (t) => {
  const cert = join(dir, 'cert.pem');
  const key = join(dir, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
  const server = await smtpServer({ tls: { key: readFileSync(key), cert: readFileSync(cert) } });
  const strict = channelFor(`smtps://127.0.0.1:${server.port}`);
  const lax = channelFor(`smtps://127.0.0.1:${server.port}?tls.rejectUnauthorized=false`);
  t.after(async () => { strict.close(); lax.close(); await server.close(); });
  await assert.rejects(strict.verify(), /certificate|ESOCKET|ETLS|unexpected/i);
  assert.equal(server.commands.length, 0, 'nothing is said over an unverified connection');
  await lax.verify();
});

test('SMTP: an address the library will not put in an envelope fails for good, and the others get the mail', async (t) => {
  const { server, channel } = await system(t);
  // The API's validation lets no such address in; a row written by an older release or by hand still must not be retried forever.
  const some = await channel.deliver('m6', { ...payload, to: ['a@example.com'], cc: ['x@example.com junk'], bcc: [] });
  assert.deepEqual(some.rejected, [{ email: 'x@example.com junk', error: 'rejected', permanent: true }]);
  assert.equal(server.messages.length, 1);
  const none = await channel.deliver('m7', { ...payload, to: ['x@example.com junk'], cc: [], bcc: [] });
  assert.deepEqual(none, { providerId: null, rejected: [{ email: 'x@example.com junk', error: 'rejected', permanent: true }] });
});
