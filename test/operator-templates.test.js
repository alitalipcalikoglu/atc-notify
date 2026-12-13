import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { NotifyApi } from '../src/app.js';
import { TemplateRegistry } from '../src/templates/registry.js';
import { Worker } from '../src/worker.js';
import { API_KEY, emailBody, OTHER_KEY, silentLog, testConfig, testEmailChannel, testPolicy, testPresence, testQueue } from './helpers.js';

const config = testConfig({ NOTIFY_API_KEYS: `ops:${API_KEY}:admin,shop:${OTHER_KEY}`, RECIPIENT_HOURLY_LIMIT: '0' });
const queue = testQueue(config);
const policy = testPolicy(config, queue);
const registry = TemplateRegistry.withDefaults(policy.templateStore);
const { channel, sent } = testEmailChannel(config, { registry });
const worker = new Worker({ queue, presence: testPresence(), channels: [channel], log: silentLog, options: { concurrency: 5, pollMs: 50, retentionDays: 1, heartbeatMs: 1000, drainMs: 1000 } });
/** @type {import('fastify').FastifyInstance} */
let app;
const admin = { authorization: `Bearer ${API_KEY}` };
const shop = { authorization: `Bearer ${OTHER_KEY}` };

const content = { appName: 'Shop', subject: 'Order {{orderId}} shipped', title: 'On its way, {{name}}', paragraphs: ['Order {{orderId}} left our warehouse.', 'Total: {{total.amount}} {{total.currency}}'], button: { label: 'Track', url: 'https://shop.example/track/{{orderId}}' }, footnote: 'Questions? Reply to this mail.' };
const schema = { type: 'object', additionalProperties: false, required: ['orderId', 'name', 'total'], properties: { locale: { type: 'string', enum: ['tr', 'en'] }, orderId: { type: 'string' }, name: { type: 'string' }, total: { type: 'object', required: ['amount', 'currency'], properties: { amount: { type: 'number' }, currency: { type: 'string' } } } } };
const sample = { orderId: 'A-1', name: 'Ali', total: { amount: 12.5, currency: 'EUR' } };

before(async () => {
  app = await new NotifyApi({ config, queue, ...policy, presence: testPresence(), templates: registry, channels: [channel], version: '1.0.0', logger: silentLog }).build();
  await app.ready();
});
after(() => app.close());

test('templates: admin creates a DB template that renders with its sample; it is listed with source db and used by sends', async () => {
  assert.equal((await app.inject({ method: 'POST', url: '/v1/templates', headers: shop, payload: { name: 'order-shipped', description: 'd', content, sample } })).statusCode, 403, 'admin only');
  const res = await app.inject({ method: 'POST', url: '/v1/templates', headers: admin, payload: { name: 'order-shipped', description: 'Shipping confirmation', schema, content, sample } });
  assert.equal(res.statusCode, 201, res.body);
  const t = res.json().template;
  assert.equal(t.source, 'db');
  assert.equal(t.version, 1);
  assert.equal(t.overrides, false);
  assert.deepEqual(t.content, content);
  assert.equal(t.createdBy, 'key:ops');

  const dup = await app.inject({ method: 'POST', url: '/v1/templates', headers: admin, payload: { name: 'order-shipped', description: 'd', content, sample } });
  assert.equal(dup.statusCode, 409);
  assert.equal(dup.json().error.code, 'TEMPLATE_EXISTS');

  const list = (await app.inject({ url: '/v1/templates', headers: shop })).json().items;
  assert.deepEqual(list.map((/** @type {any} */ x) => x.name), ['email-verification', 'password-reset', 'generic', 'order-shipped']);
  assert.equal(list.find((/** @type {any} */ x) => x.name === 'generic').source, 'code');
  const one = (await app.inject({ url: '/v1/templates/order-shipped', headers: shop })).json();
  assert.equal(one.template.version, 1);
  assert.equal(one.versions.length, 1);
  assert.equal((await app.inject({ url: '/v1/templates/nope', headers: shop })).statusCode, 404);
  const code = (await app.inject({ url: '/v1/templates/generic', headers: shop })).json();
  assert.equal(code.template.source, 'code');
  assert.deepEqual(code.versions, []);

  const bad = await app.inject({ method: 'POST', url: '/v1/messages', headers: shop, payload: { channel: 'email', template: 'order-shipped', to: ['a@example.com'], data: { orderId: 'A-2' } } });
  assert.equal(bad.statusCode, 400, 'data is validated against the DB template schema');
  assert.equal(bad.json().error.details[0].path, '/data');
  const send = await app.inject({ method: 'POST', url: '/v1/messages', headers: shop, payload: { channel: 'email', template: 'order-shipped', to: ['a@example.com'], data: { ...sample, locale: 'en', name: '<b>Ali</b>' } } });
  assert.equal(send.statusCode, 202, send.body);
  await worker.tick();
  assert.equal(queue.get(send.json().id, 'shop')?.status, 'sent');
  const mail = sent.at(-1);
  assert.equal(mail?.subject, 'Order A-1 shipped');
  assert.match(String(mail?.html), /On its way, &lt;b&gt;Ali&lt;\/b&gt;/, 'placeholders are escaped by the layout');
  assert.match(String(mail?.html), /12\.5 EUR/);
  assert.match(String(mail?.html), /href="https:\/\/shop\.example\/track\/A-1"/);
  assert.match(String(mail?.html), /lang="en"/);
});

test('templates: validation on save reports a schema that does not compile, a sample that fails it, unfilled placeholders and a bad button URL', async () => {
  const create = (/** @type {object} */ body) => app.inject({ method: 'POST', url: '/v1/templates', headers: admin, payload: { name: 'broken', description: 'd', ...body } });
  let res = await create({ schema: { type: 'nonsense' }, content, sample });
  assert.equal(res.statusCode, 400);
  assert.equal(res.json().error.code, 'TEMPLATE_INVALID');
  assert.equal(res.json().error.details[0].path, '/schema');
  res = await create({ schema, content, sample: { orderId: 'x' } });
  assert.equal(res.json().error.code, 'TEMPLATE_INVALID');
  assert.match(res.json().error.details[0].path, /^\/sample/);
  res = await create({ content: { ...content, paragraphs: ['Hello {{missing}}'] }, sample });
  assert.equal(res.json().error.details[0].path, '/sample/missing');
  res = await create({ content: { ...content, button: { label: 'Go', url: 'javascript:alert(1)' } }, sample });
  assert.equal(res.json().error.details[0].path, '/content/button/url');
  res = await create({ content: { ...content, subject: '{{total}}' }, sample });
  assert.deepEqual(res.json().error.details.map((/** @type {any} */ d) => d.path), ['/sample/total', '/content/subject'], 'an object is not a value; the subject then renders empty');
  assert.equal((await create({ content: { ...content, extra: 1 }, sample })).json().error.code, 'VALIDATION_FAILED');
  assert.equal((await app.inject({ method: 'POST', url: '/v1/templates', headers: admin, payload: { name: 'Bad Name', description: 'd', content, sample } })).statusCode, 400);
  assert.equal(policy.templateStore.current('broken'), undefined, 'nothing was saved');
});

test('templates: PATCH publishes a new version (old messages keep rendering), a DB template overrides the code template of the same name, DELETE removes every version', async () => {
  const patched = await app.inject({ method: 'PATCH', url: '/v1/templates/order-shipped', headers: admin, payload: { content: { ...content, subject: 'Shipped: {{orderId}}' } } });
  assert.equal(patched.statusCode, 200, patched.body);
  assert.equal(patched.json().template.version, 2);
  assert.equal(patched.json().template.content.subject, 'Shipped: {{orderId}}');
  assert.equal(patched.json().template.description, 'Shipping confirmation', 'unchanged fields are copied');
  assert.equal((await app.inject({ url: '/v1/templates/order-shipped', headers: admin })).json().versions.length, 2);
  assert.equal((await app.inject({ method: 'PATCH', url: '/v1/templates/order-shipped', headers: admin, payload: {} })).statusCode, 400, 'an empty patch changes nothing');
  assert.equal((await app.inject({ method: 'PATCH', url: '/v1/templates/order-shipped', headers: admin, payload: { content: { ...content, button: { label: 'x', url: 'ftp://nope' } } } })).json().error.code, 'TEMPLATE_INVALID');
  assert.equal((await app.inject({ method: 'PATCH', url: '/v1/templates/generic', headers: admin, payload: { description: 'x' } })).statusCode, 404, 'a code template has no DB row to patch');

  const override = await app.inject({ method: 'POST', url: '/v1/templates', headers: admin, payload: { name: 'generic', description: 'House style generic', schema: { type: 'object', required: ['appName', 'subject', 'title', 'paragraphs'], properties: { appName: { type: 'string' }, subject: { type: 'string' }, title: { type: 'string' }, paragraphs: { type: 'array', items: { type: 'string' } } } }, content: { appName: '{{appName}}', subject: '[Shop] {{subject}}', title: '{{title}}', paragraphs: ['{{paragraphs}}'] }, sample: { appName: 'Shop', subject: 's', title: 't', paragraphs: ['p'] } } });
  assert.equal(override.statusCode, 400, 'an array placeholder is not a value');
  const ok = await app.inject({ method: 'POST', url: '/v1/templates', headers: admin, payload: { name: 'generic', description: 'House style generic', schema: { type: 'object', additionalProperties: false, required: ['appName', 'subject', 'title'], properties: { appName: { type: 'string' }, subject: { type: 'string' }, title: { type: 'string' } } }, content: { appName: '{{appName}}', subject: '[Shop] {{subject}}', title: '{{title}}', paragraphs: ['Thank you.'] }, sample: { appName: 'Shop', subject: 's', title: 't' } } });
  assert.equal(ok.statusCode, 201, ok.body);
  assert.equal(ok.json().template.overrides, true);
  const list = (await app.inject({ url: '/v1/templates', headers: admin })).json().items;
  assert.equal(list.filter((/** @type {any} */ x) => x.name === 'generic').length, 1, 'one entry per name');
  assert.equal(list.find((/** @type {any} */ x) => x.name === 'generic').source, 'db');
  const send = await app.inject({ method: 'POST', url: '/v1/messages', headers: shop, payload: { ...emailBody, data: { appName: 'Shop', subject: 'Hi', title: 'Hello' } } });
  assert.equal(send.statusCode, 202, 'the override schema applies');
  await worker.tick();
  assert.equal(sent.at(-1)?.subject, '[Shop] Hi');
  assert.equal((await app.inject({ method: 'POST', url: '/v1/messages', headers: shop, payload: emailBody })).statusCode, 400, 'the code schema no longer applies: the override does not allow paragraphs');

  assert.equal((await app.inject({ method: 'DELETE', url: '/v1/templates/generic', headers: shop })).statusCode, 403);
  assert.equal((await app.inject({ method: 'DELETE', url: '/v1/templates/generic', headers: admin })).statusCode, 204);
  assert.equal((await app.inject({ method: 'DELETE', url: '/v1/templates/generic', headers: admin })).statusCode, 404, 'the code template is back and cannot be deleted');
  assert.equal((await app.inject({ url: '/v1/templates/generic', headers: admin })).json().template.source, 'code');
  assert.equal((await app.inject({ method: 'POST', url: '/v1/messages', headers: shop, payload: emailBody })).statusCode, 202, 'the code schema applies again');
  assert.equal((await app.inject({ method: 'DELETE', url: '/v1/templates/order-shipped', headers: admin })).statusCode, 204);
  assert.deepEqual(policy.templateStore.versions('order-shipped'), []);
});
