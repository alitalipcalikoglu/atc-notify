import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { Application } from '../src/application.js';
import { EmailChannel } from '../src/channels/email.js';
import { testConfig } from './helpers.js';

const ecosystem = createRequire(import.meta.url)('../ecosystem.config.cjs').apps[0];

test('shutdown: PM2 kill_timeout and the Docker stop budget exceed the derived force-exit timer; wait_ready and HEALTHCHECK present', () => {
  const plain = testConfig();
  assert.equal(EmailChannel.WORST_CASE_MS, 80_000, 'attachment fetch (30 s) + SMTP (50 s)');
  const { forceExitMs } = plain.shutdownTimers(Application.callCeilingMs(plain));
  assert.equal(forceExitMs, 95_000, 'the budget without delivery events');
  const withEvents = testConfig({ WEBHOOK_OUT_URL: 'https://hooks.local', WEBHOOK_OUT_API_KEY: 'w'.repeat(40) });
  const events = withEvents.shutdownTimers(Application.callCeilingMs(withEvents)).forceExitMs;
  assert.equal(events, 105_000, 'the default budget the ecosystem comment and READINESS state');
  assert.ok(ecosystem.kill_timeout > events, `kill_timeout ${ecosystem.kill_timeout} must exceed forceExitMs ${events}`);
  assert.equal(ecosystem.wait_ready, true);
  const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /^HEALTHCHECK /m);
  assert.match(dockerfile, /^STOPSIGNAL SIGTERM$/m);
  assert.match(dockerfile, new RegExp(`stop -t ${Math.ceil(ecosystem.kill_timeout / 1000)}`), 'the Dockerfile names the same stop budget as PM2');
});
