import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Config, ConfigError } from '../src/config.js';
import { EmailChannel } from '../src/channels/email.js';

const loadConfig = Config.fromEnv;
import { testConfig } from './helpers.js';

test('defaults apply and required values are enforced', () => {
  const c = testConfig();
  assert.equal(c.port, 3001);
  assert.equal(c.tls, null);
  assert.equal(c.maxAttempts, 3);
  assert.deepEqual(c.apiKeys.map((k) => k.id), ['test', 'other']);
  for (const missing of ['NOTIFY_API_KEYS', 'SMTP_URL', 'SMTP_FROM']) {
    assert.throws(() => loadConfig({ ...fullEnv(), [missing]: '' }), ConfigError, missing);
  }
});

test('rejects malformed values', () => {
  const bad = [
    { NOTIFY_API_KEYS: 'nocolon' }, { NOTIFY_API_KEYS: 'a:short' }, { NOTIFY_API_KEYS: `a:${'x'.repeat(40)},a:${'y'.repeat(40)}` },
    { SMTP_URL: 'http://x' }, { PORT: '70000' }, { PORT: 'abc' },
    { TRUSTED_PROXIES: 'yes' }, { TLS_CERT_PATH: '/c.pem' }, { MAX_ATTEMPTS: '0' },
  ];
  for (const override of bad) assert.throws(() => loadConfig({ ...fullEnv(), ...override }), ConfigError, JSON.stringify(override));
});

test('TLS paths are read as a pair', () => {
  const c = loadConfig({ ...fullEnv(), TLS_CERT_PATH: '/c.pem', TLS_KEY_PATH: '/k.pem' });
  assert.deepEqual(c.tls, { certPath: '/c.pem', keyPath: '/k.pem' });
});

test('Config: 0 < HEARTBEAT_MS < LOCK_TTL_MS invariant (Stage 6.2)', () => {
  const bad = (/** @type {Record<string,string>} */ o, /** @type {RegExp} */ re) => assert.throws(() => loadConfig({ ...fullEnv(), ...o }), (e) => e instanceof ConfigError && re.test(e.message));
  bad({ HEARTBEAT_MS: '5000', LOCK_TTL_MS: '5000' }, /HEARTBEAT_MS must be less than LOCK_TTL_MS/);
  bad({ HEARTBEAT_MS: '6000', LOCK_TTL_MS: '5000' }, /HEARTBEAT_MS must be less than LOCK_TTL_MS/);
  bad({ HEARTBEAT_MS: '0' }, /HEARTBEAT_MS must be >= 250/);
  bad({ LOCK_TTL_MS: '0' }, /LOCK_TTL_MS must be >= 5000/);
  const c = loadConfig({ ...fullEnv(), HEARTBEAT_MS: '1000', LOCK_TTL_MS: '5000' });
  assert.equal(c.heartbeatMs, 1_000);
  assert.equal(c.lockTtlMs, 5_000);
});

test('Config: externalCallCeiling < drainMs < forceExitMs (Stage 6.2)', () => {
  const c = loadConfig(fullEnv());
  const callCeilingMs = EmailChannel.SMTP_WORST_CASE_MS;
  const { drainMs, forceExitMs } = c.shutdownTimers(callCeilingMs);
  assert.equal(drainMs, callCeilingMs + 5_000);
  assert.equal(forceExitMs, callCeilingMs + c.auditDrainMs + 10_000);
  assert.equal(c.auditDrainMs, 5_000);
  assert.ok(callCeilingMs < drainMs && drainMs < forceExitMs);
  assert.equal(loadConfig({ ...fullEnv(), AUDIT_DRAIN_MS: '30s' }).shutdownTimers(callCeilingMs).forceExitMs, callCeilingMs + 40_000);
});

function fullEnv() {
  return {
    NOTIFY_API_KEYS: `a:${'x'.repeat(40)}`, SMTP_URL: 'json:', SMTP_FROM: 'x@y.z',
  };
}

test('Config: TRUSTED_PROXIES lists the proxies whose headers count, a leftover TRUST_PROXY or TRUST_PROXY_HOPS stops the start', () => {
  const load = (/** @type {Record<string, string>} */ o) => testConfig(o);
  assert.deepEqual(load({}).trustedProxies, []);
  assert.deepEqual(load({ TRUSTED_PROXIES: '127.0.0.1, 10.0.0.0/24' }).trustedProxies, ['127.0.0.1', '10.0.0.0/24']);
  for (const [name, value] of [['TRUST_PROXY', 'true'], ['TRUST_PROXY', 'false'], ['TRUST_PROXY_HOPS', '1'], ['TRUST_PROXY_HOPS', '0'], ['TRUSTED_PROXIES', 'atc-gateway'], ['TRUSTED_PROXIES', '0.0.0.0/0']]) assert.throws(() => load({ [name]: value }), ConfigError);
});

test('SMTP_FROM must be exactly one mailbox: the mail library sends nothing from anything else', () => {
  for (const value of ['a@example.com', 'Shop A.Ş. <no-reply@example.com>', 'Shop, Inc <no-reply@example.com>', 'no-reply@localhost']) {
    assert.equal(loadConfig({ ...fullEnv(), SMTP_FROM: value }).smtpFrom, value);
  }
  for (const value of ['no-reply@example.com Shop', 'Shop', 'a@example.com, b@example.com']) {
    assert.throws(() => loadConfig({ ...fullEnv(), SMTP_FROM: value }), ConfigError, value);
  }
});

test('SMTP_FROM: quotes around the whole value are removed, `docker run --env-file` hands them through', () => {
  for (const quote of ['"', "'"]) {
    assert.equal(loadConfig({ ...fullEnv(), SMTP_FROM: `${quote}Example App <no-reply@example.com>${quote}` }).smtpFrom, 'Example App <no-reply@example.com>');
  }
  assert.equal(loadConfig({ ...fullEnv(), SMTP_FROM: '"Shop, Inc" <a@example.com>' }).smtpFrom, '"Shop, Inc" <a@example.com>');
});
