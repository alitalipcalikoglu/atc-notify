import { readFileSync } from 'node:fs';
import rateLimit from '@fastify/rate-limit';
import Fastify from 'fastify';
import { AuditClient, AuditMetrics } from '@atc-web/atc-service-core/audit';
import { registerInfo, registerOpenApi, registerProbes, registerRequestContext, requestOptions } from '@atc-web/atc-service-core/fastify';
import { Idempotency } from '@atc-web/atc-service-core/idempotency';
import { Ids } from '@atc-web/atc-service-core/ids';
import { ApiKeyAuth as CoreApiKeyAuth } from '@atc-web/atc-service-core/auth';
import { ApiKeyAuth } from './auth.js';
import { IdempotencyConflictError, Queue as MessageQueue } from './queue.js';
import { Outbox } from './outbox.js';
import { DbTemplate } from './templates/db-template.js';
import { TemplateExistsError } from './templates/template-store.js';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/** @typedef {import('./config.js').Config} Config */
/** @typedef {import('./types.js').MessageRow} MessageRow */
/** @typedef {import('./types.js').MessageStatus} MessageStatus */
/** @typedef {import('./queue.js').Queue} Queue */
/** @typedef {import('./templates/registry.js').TemplateRegistry} TemplateRegistry */
/** @typedef {import('./channels/channel.js').Channel<any>} AnyChannel */
/** @typedef {{ (data: unknown): boolean, errors?: { instancePath: string, message?: string, params: object }[] | null }} DataValidator */

/** Public representation of a queue row. Template `data` is never exposed (it may hold PII). */
export class MessageView {
  /** @param {MessageRow} row */
  static from(row) {
    const payload = JSON.parse(row.payload);
    const iso = (/** @type {number|null} */ ms) => (ms === null ? null : new Date(ms).toISOString());
    return {
      id: row.id,
      keyId: row.api_key_id,
      channel: row.channel,
      status: row.status,
      template: payload.template,
      to: payload.to,
      attempts: row.attempts,
      maxAttempts: row.max_attempts,
      nextAttemptAt: row.status === 'queued' || row.status === 'scheduled' ? iso(row.next_attempt_at) : null,
      sendAt: iso(row.send_at),
      attachments: Array.isArray(payload.attachments) ? payload.attachments : [],
      lastError: row.last_error,
      providerId: row.provider_id,
      rejected: MessageQueue.rejected(row),
      createdAt: iso(row.created_at),
      updatedAt: iso(row.updated_at),
      sentAt: iso(row.sent_at),
    };
  }
}

/** Public representation of a template, with the operator-editable parts for a DB one. */
class TemplateView {
  /**
   * @param {import('./templates/registry.js').TemplateRegistry} registry
   * @param {import('./templates/template.js').EmailTemplate<any>} t
   * @param {import('./types.js').TemplateRow} [row]  The DB row, for `content`, `sample` and provenance.
   */
  static from(registry, t, row) {
    const d = registry.describeOne(t);
    return row ? { ...d, content: JSON.parse(row.content), sample: JSON.parse(row.sample), createdBy: row.created_by, createdAt: new Date(row.created_at).toISOString() } : d;
  }
}

/** JSON Schemas for the HTTP surface. */
class Schemas {
  static messageId = { type: 'string', pattern: Ids.pattern('msg') };
  static email = { type: 'string', format: 'email', maxLength: 254 };
  static templateName = { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{1,63}$' };
  static statuses = ['scheduled', 'queued', 'processing', 'sent', 'failed', 'cancelled'];
  static dateTime = { type: 'string', format: 'date-time', maxLength: 40 };
  static attachment = {
    type: 'object', additionalProperties: false, required: ['mediaId'],
    properties: { mediaId: { type: 'string', pattern: Ids.pattern('fil') }, filename: { type: 'string', minLength: 1, maxLength: 120, pattern: '^[^\\/\u0000-\u001f]+$' } },
  };

  /** @param {number} max */
  static emailList(max) {
    return { type: 'array', minItems: 1, maxItems: max, uniqueItems: true, items: Schemas.email };
  }

  /** The template name is checked against the live registry in the handler (DB templates come and go without a restart). */
  static emailBody = {
    type: 'object',
    additionalProperties: false,
    required: ['channel', 'template', 'to', 'data'],
    properties: {
      channel: { const: 'email' },
      template: Schemas.templateName,
      to: Schemas.emailList(10),
      cc: Schemas.emailList(10),
      bcc: Schemas.emailList(10),
      replyTo: Schemas.email,
      data: { type: 'object' },
      unsubscribe: { type: 'boolean' },
      transactional: { type: 'boolean' },
      sendAt: Schemas.dateTime,
      attachments: { type: 'array', minItems: 1, maxItems: 5, items: Schemas.attachment },
    },
  };

  static idParams = { type: 'object', properties: { id: Schemas.messageId }, required: ['id'] };
  static templateParams = { type: 'object', properties: { name: Schemas.templateName }, required: ['name'] };

  static listQuery = {
    type: 'object',
    additionalProperties: false,
    properties: {
      status: { type: 'string', enum: Schemas.statuses },
      template: Schemas.templateName,
      to: Schemas.email,
      from: Schemas.dateTime,
      to_date: Schemas.dateTime,
      limit: { type: 'string', pattern: '^([1-9]|[1-9][0-9]|100)$' },
      cursor: { type: 'string', maxLength: 512 },
    },
  };

  static retryMany = {
    type: 'object', additionalProperties: false, required: ['status'],
    properties: { status: { const: 'failed' }, template: Schemas.templateName, since: Schemas.dateTime, limit: { type: 'integer', minimum: 1, maximum: 500 } },
  };

  static templateContent = {
    type: 'object', additionalProperties: false, required: ['appName', 'subject', 'title', 'paragraphs'],
    properties: {
      appName: { type: 'string', minLength: 1, maxLength: 200 },
      subject: { type: 'string', minLength: 1, maxLength: 500 },
      title: { type: 'string', minLength: 1, maxLength: 500 },
      paragraphs: { type: 'array', minItems: 1, maxItems: 30, items: { type: 'string', minLength: 1, maxLength: 4000 } },
      button: { type: 'object', additionalProperties: false, required: ['label', 'url'], properties: { label: { type: 'string', minLength: 1, maxLength: 120 }, url: { type: 'string', minLength: 1, maxLength: 2048 } } },
      footnote: { type: 'string', minLength: 1, maxLength: 1000 },
    },
  };
  static templateFields = {
    description: { type: 'string', minLength: 1, maxLength: 500 },
    schema: { type: 'object' },
    content: Schemas.templateContent,
    sample: { type: 'object' },
  };
  static templateCreate = { type: 'object', additionalProperties: false, required: ['name', 'description', 'content', 'sample'], properties: { name: Schemas.templateName, ...Schemas.templateFields } };
  static templatePatch = { type: 'object', additionalProperties: false, minProperties: 1, properties: Schemas.templateFields };

  static message = {
    type: 'object',
    properties: {
      id: Schemas.messageId,
      keyId: { type: 'string' },
      channel: { type: 'string' },
      status: { type: 'string' },
      template: { type: 'string' },
      to: { type: 'array', items: { type: 'string' } },
      attempts: { type: 'integer' },
      maxAttempts: { type: 'integer' },
      nextAttemptAt: { type: 'string', nullable: true },
      sendAt: { type: 'string', nullable: true },
      attachments: { type: 'array', items: { type: 'object', properties: { mediaId: { type: 'string' }, filename: { type: 'string' } } } },
      lastError: { type: 'string', nullable: true },
      providerId: { type: 'string', nullable: true },
      rejected: { type: 'array', items: { type: 'object', properties: { field: { type: 'string' }, email: { type: 'string' }, error: { type: 'string' }, permanent: { type: 'boolean' } } } },
      createdAt: { type: 'string' },
      updatedAt: { type: 'string' },
      sentAt: { type: 'string', nullable: true },
      suppressed: { type: 'array', items: { type: 'string' } },
    },
  };

  static suppressionReason = { type: 'string', enum: ['hard_bounce', 'complaint', 'soft_bounce', 'unsubscribe', 'manual'] };
  static addSuppression = { type: 'object', additionalProperties: false, required: ['email'], properties: { email: Schemas.email, reason: Schemas.suppressionReason, note: { type: 'string', maxLength: 500 } } };
  static bounceEvents = { type: 'object', additionalProperties: false, required: ['events'], properties: { events: { type: 'array', minItems: 1, maxItems: 500, items: { type: 'object', additionalProperties: false, required: ['type', 'email'], properties: { type: { type: 'string', enum: ['bounce', 'complaint'] }, email: Schemas.email, permanent: { type: 'boolean' }, detail: { type: 'string', maxLength: 1000 }, id: { type: 'string', minLength: 1, maxLength: 128 } } } } } };
  static suppressionList = { type: 'object', additionalProperties: false, properties: { limit: { type: 'string', pattern: '^([1-9]|[1-9][0-9]|1[0-9][0-9]|200)$' }, cursor: { type: 'string', maxLength: 512 }, q: { type: 'string', maxLength: 254 } } };
  static deadQuery = { type: 'object', additionalProperties: false, properties: { limit: { type: 'string', pattern: '^([1-9]|[1-9][0-9]|100)$' }, cursor: { type: 'string', maxLength: 512 } } };
  /** Either the dead events to retry or `all: true`, never both. */
  static requeue = {
    type: 'object', additionalProperties: false, minProperties: 1, maxProperties: 1,
    properties: { seqs: { type: 'array', minItems: 1, maxItems: 500, uniqueItems: true, items: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER } }, all: { const: true } },
  };
  static emailParams = { type: 'object', properties: { email: Schemas.email }, required: ['email'] };

  static error = {
    type: 'object',
    properties: {
      error: {
        type: 'object',
        properties: {
          code: { type: 'string' },
          message: { type: 'string' },
          details: { type: 'array', items: { type: 'object', additionalProperties: true } },
        },
      },
    },
  };
}

/**
 * HTTP surface of the service. `build()` returns a configured Fastify instance.
 */
export class NotifyApi {
  static READY_CACHE_MS = 30_000;
  /** A worker_heartbeat row older than this many worker heartbeat intervals is considered dead. */
  static PRESENCE_STALE_FACTOR = 4;

  /**
   * @param {object} deps
   * @param {Config} deps.config
   * @param {Queue} deps.queue
   * @param {import('./heartbeat-store.js').HeartbeatStore} deps.presence
   * @param {TemplateRegistry} deps.templates
   * @param {AnyChannel[]} deps.channels   Probed by `/ready`.
   * @param {string} deps.version
   * @param {import('./types.js').Logger} [deps.logger]
   * @param {import('@atc-web/atc-service-core/audit').AuditClient} [deps.audit]
   * @param {import('./suppressions.js').SuppressionStore} deps.suppressions
   * @param {import('./send-quota.js').SendQuota} deps.quota
   * @param {import('./unsubscribe.js').UnsubscribeLinks|null} [deps.unsubscribe]
   * @param {import('./templates/template-store.js').TemplateStore} [deps.templateStore]  Operator templates; without it the template routes are read-only.
   * @param {Outbox} [deps.outbox]  Receives `message.cancelled` and `message.bounced`; its dead events are listed and requeued here.
   */
  constructor({ config, audit, queue, presence, templates, templateStore, channels, suppressions, quota, unsubscribe = null, outbox, version, logger }) {
    this.suppressions = suppressions;
    this.quota = quota;
    this.unsubscribe = unsubscribe;
    this.templateStore = templateStore ?? null;
    this.outbox = outbox ?? null;
    /** Fastify's Ajv, kept after `onReady` so DB templates can be compiled on demand. @type {import('fastify').FastifyInstance['validatorCompiler']|null} */
    this.compiler = null;
    this.config = config;
    this.audit = audit;
    this.queue = queue;
    this.presence = presence;
    this.templates = templates;
    this.channels = channels;
    this.version = version;
    this.logger = logger;
    this.auth = new ApiKeyAuth(config.apiKeys);
    /** @type {Map<string, DataValidator>} */
    this.dataValidators = new Map();
  }

  /** `'running'`/`'stopped'`, from a recent `worker_heartbeat` row — this API never had an in-process Worker to ask directly, even in the combined role (see `#registerV1`'s worker-state module doc). @param {number} [now] */
  workerStatus(now = Date.now()) {
    const seenAt = this.presence.latest();
    return seenAt !== null && now - seenAt < this.config.heartbeatMs * NotifyApi.PRESENCE_STALE_FACTOR ? 'running' : 'stopped';
  }

  /**
   * A request as logged: no query (`to`, `q`) and no path parameter that holds an address (a
   * suppression, or an unsubscribe token, which also works as the link itself).
   * @param {import('fastify').FastifyRequest} req
   */
  static #logRequest(req) {
    const [path] = req.url.split('?');
    const url = path.replace(/^(\/v1\/(?:unsubscribe|suppressions)\/)(?!events$).+/, '$1…').replace(/[^/]*(?:@|%40)[^/]*/gi, '…');
    return { method: req.method, url, host: req.host, remoteAddress: req.ip, remotePort: req.socket?.remotePort };
  }

  /** @returns {Promise<import('fastify').FastifyInstance>} */
  async build() {
    const { config } = this;
    const request = requestOptions({ trustedProxies: config.trustedProxies, logger: this.logger, logLevel: config.logLevel });
    const app = Fastify({
      ...(config.tls ? { https: { cert: readFileSync(config.tls.certPath), key: readFileSync(config.tls.keyPath), minVersion: 'TLSv1.2' } } : {}),
      ...request,
      ...(request.logger ? { logger: { ...request.logger, serializers: { req: NotifyApi.#logRequest } } } : {}),
      bodyLimit: config.bodyLimit,
      ajv: { customOptions: { removeAdditional: false, coerceTypes: false, discriminator: true } },
    });
    registerRequestContext(app, { trustedProxies: config.trustedProxies });
    app.decorateRequest('apiKeyId', '');
    app.decorateRequest('apiKeyRole', 'readwrite');
    app.setErrorHandler(this.#errorHandler);
    app.addHook('onSend', AuditClient.hook(this.audit));
    Idempotency.register(app, { raw: this.queue.db.raw });
    app.setNotFoundHandler((_request, reply) => {
      reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'route not found' } });
    });
    registerProbes(app, async () => {
      this.queue.db.ping();
      for (const ch of this.channels) await ch.verify();
    }, { cacheMs: NotifyApi.READY_CACHE_MS, extra: () => ({ worker: this.workerStatus() }) });
    registerOpenApi(app, new URL('../openapi.yaml', import.meta.url));
    registerInfo(app, {
      service: 'atc-notify',
      version: this.version,
      capabilities: [...this.channels.map((ch) => ch.name), 'templates', 'idempotency', 'suppressions', 'send-quotas', 'scheduling', 'cancel', 'bulk-retry',
        ...(this.templateStore ? ['operator-templates'] : []), ...(this.config.media ? ['attachments'] : []), ...(this.config.webhookOut ? ['delivery-events'] : []), ...(this.unsubscribe ? ['one-click-unsubscribe'] : [])],
      schemaVersion: this.queue.db.schemaVersion,
    });
    await app.register((pub) => this.#registerPublic(pub));
    await app.register((api) => this.#registerV1(api), { prefix: '/v1' });
    await app.register((ops) => this.#registerMetrics(ops));
    return app;
  }

  /** @type {import('fastify').FastifyInstance['errorHandler']} */
  #errorHandler = (rawErr, request, reply) => {
    const err = /** @type {import('fastify').FastifyError & { validation?: { instancePath: string, message?: string, params: object }[] }} */ (rawErr);
    if (err.validation) {
      return reply.code(400).send({
        error: {
          code: 'VALIDATION_FAILED',
          message: err.message,
          details: err.validation.map((v) => ({ path: v.instancePath, message: v.message, params: v.params })),
        },
      });
    }
    if (err instanceof IdempotencyConflictError) {
      return reply.code(409).send({ error: { code: 'IDEMPOTENCY_MISMATCH', message: err.message } });
    }
    if (err instanceof TemplateExistsError) {
      return reply.code(409).send({ error: { code: 'TEMPLATE_EXISTS', message: err.message } });
    }
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    if (status >= 500) {
      request.log.error({ err }, 'unhandled error');
      return reply.code(status).send({ error: { code: 'INTERNAL_ERROR', message: 'internal error' } });
    }
    return reply.code(status).send({ error: { code: err.code ?? 'REQUEST_ERROR', message: err.message } });
  };

  /** @param {import('fastify').FastifyInstance} api */
  async #registerV1(api) {
    api.addHook('onRequest', this.auth.hook);
    await api.register(rateLimit, {
      max: this.config.rateLimitMax,
      timeWindow: '1 minute',
      keyGenerator: (request) => request.apiKeyId,
      errorResponseBuilder: (_request, context) => Object.assign(
        new Error(`rate limit exceeded, retry in ${context.after}`),
        { statusCode: 429, code: 'RATE_LIMITED' },
      ),
    });
    api.addHook('onReady', async () => this.#compileDataValidators(api));

    // POST /v1/messages keeps its own, permanent Idempotency-Key dedupe (the key is stored on the message).
    api.post('/messages', { preValidation: this.#needWrite, config: { audit: AuditClient.route('atc-notify.message.create', (_r, b) => ({ type: 'message', id: b.id }), (_r, b) => ({ channel: b?.channel, status: b?.status })) },
      schema: {
        body: Schemas.emailBody,
        response: { 200: Schemas.message, 202: Schemas.message, 400: Schemas.error },
      },
    }, this.#createMessage);

    api.get('/messages', { preValidation: this.#needRead, schema: { querystring: Schemas.listQuery } }, this.#listMessages);
    // Bulk retry is declared before the parameterised routes so that "retry" is never read as an id.
    api.post('/messages/retry', { preValidation: this.#needWrite, config: { idempotent: true, audit: AuditClient.route('atc-notify.message.retry_many', () => ({ type: 'message', id: 'failed' }), (_r, b) => ({ retried: b?.retried, stoppedByQuota: b?.stoppedByQuota })) },
      schema: { body: Schemas.retryMany },
    }, this.#retryMany);
    api.get('/messages/:id', { preValidation: this.#needRead, schema: { params: Schemas.idParams, response: { 200: Schemas.message, 404: Schemas.error } } }, this.#getMessage);
    api.delete('/messages/:id', { preValidation: this.#needWrite, config: { audit: AuditClient.route('atc-notify.message.cancel', (r) => ({ type: 'message', id: /** @type {any} */ (r.params).id })) },
      schema: { params: Schemas.idParams, response: { 200: Schemas.message, 404: Schemas.error, 409: Schemas.error } },
    }, this.#cancelMessage);
    api.post('/messages/:id/retry', { preValidation: this.#needWrite, config: { idempotent: true, audit: AuditClient.route('atc-notify.message.retry', (r) => ({ type: 'message', id: /** @type {any} */ (r.params).id })) },
      schema: { params: Schemas.idParams, response: { 200: Schemas.message, 404: Schemas.error, 409: Schemas.error } },
    }, this.#retryMessage);
    api.get('/templates', async () => ({ items: this.templates.describe(), nextCursor: null }));
    api.get('/templates/:name', { schema: { params: Schemas.templateParams } }, async (request, reply) => {
      const { name } = /** @type {{ name: string }} */ (request.params);
      const t = this.templates.get(name);
      if (!t) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'template not found' } });
      const row = this.templateStore?.current(name);
      return { template: TemplateView.from(this.templates, t, row), versions: row ? this.templateStore?.versions(name).map((v) => ({ version: v.version, createdBy: v.created_by, createdAt: new Date(v.created_at).toISOString() })) : [] };
    });
    this.#registerTemplateWrites(api);

    // ---- suppressions (admin keys)
    // preValidation everywhere: a key without the role gets 403 before the body is validated.
    const admin = { preValidation: this.#needAdmin };
    const target = (/** @type {any} */ r, /** @type {any} */ b) => ({ type: 'suppression', id: b?.suppression?.email ?? r.params?.email ?? r.body?.email ?? '' });
    api.get('/suppressions', { ...admin, schema: { querystring: Schemas.suppressionList } }, async (request) => {
      const q = /** @type {{ limit?: string, cursor?: string, q?: string }} */ (request.query);
      const r = this.suppressions.list({ limit: q.limit ? Number(q.limit) : 50, cursor: q.cursor, q: q.q });
      return { items: r.items.map(NotifyApi.#suppressionView), nextCursor: r.nextCursor, counts: this.suppressions.counts() };
    });
    api.get('/suppressions/:email', { ...admin, schema: { params: Schemas.emailParams } }, async (request, reply) => {
      const row = this.suppressions.get(/** @type {{ email: string }} */ (request.params).email);
      if (!row) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'address is not suppressed' } });
      return { suppression: NotifyApi.#suppressionView(row) };
    });
    api.post('/suppressions', { ...admin, config: { idempotent: true, audit: AuditClient.route('atc-notify.suppression.create', target, (r) => ({ reason: /** @type {any} */ (r.body).reason ?? 'manual' })) }, schema: { body: Schemas.addSuppression } }, async (request, reply) => {
      const b = /** @type {{ email: string, reason?: any, note?: string }} */ (request.body);
      const row = this.suppressions.add({ email: b.email, reason: b.reason ?? 'manual', source: `key:${request.apiKeyId}`, note: b.note ?? null });
      return reply.code(201).send({ suppression: NotifyApi.#suppressionView(row) });
    });
    api.delete('/suppressions/:email', { ...admin, config: { audit: AuditClient.route('atc-notify.suppression.delete', target) }, schema: { params: Schemas.emailParams } }, async (request, reply) => {
      if (!this.suppressions.remove(/** @type {{ email: string }} */ (request.params).email)) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'address is not suppressed' } });
      return reply.code(204).send();
    });
    api.post('/suppressions/events', { ...admin, config: { idempotent: true, audit: AuditClient.route('atc-notify.suppression.report', () => ({ type: 'suppression', id: 'events' }), (_r, b) => ({ suppressed: b?.suppressed })) }, schema: { body: Schemas.bounceEvents } }, async (request) => this.#report(/** @type {any} */ (request.body).events, `key:${request.apiKeyId}`));

    // ---- delivery events that used up their attempts (admin keys: they name every sender's recipients)
    const { outbox } = this;
    if (!outbox) return;
    api.get('/outbox/dead', { ...admin, schema: { querystring: Schemas.deadQuery } }, async (request) => {
      const q = /** @type {{ limit?: string, cursor?: string }} */ (request.query);
      const r = outbox.listDead({ limit: q.limit ? Number(q.limit) : 50, cursor: q.cursor });
      return { items: r.items.map(NotifyApi.#deadEventView), nextCursor: r.nextCursor };
    });
    api.post('/outbox/dead/requeue', { ...admin, config: { idempotent: true, audit: AuditClient.route('atc-notify.outbox.requeue', () => null, (r, b) => ({ seqs: /** @type {any} */ (r.body)?.seqs, all: /** @type {any} */ (r.body)?.all === true, requeued: b?.requeued })) }, schema: { body: Schemas.requeue } }, async (request) => ({ requeued: outbox.requeueDead(/** @type {any} */ (request.body)) }));
  }

  /** @param {import('./types.js').OutboxRow} e */
  static #deadEventView(e) {
    return { seq: e.seq, type: e.type, data: JSON.parse(e.data), attempts: e.attempts, lastError: e.last_error, createdAt: new Date(e.created_at).toISOString(), deadAt: new Date(/** @type {number} */ (e.dead_at)).toISOString() };
  }

  /**
   * Operator templates: create, publish a new version, delete. Every write renders the template
   * with its sample data first, so a template that cannot render never reaches a message.
   * @param {import('fastify').FastifyInstance} api
   */
  #registerTemplateWrites(api) {
    const admin = { preValidation: this.#needAdmin };
    const target = (/** @type {any} */ r) => ({ type: 'template', id: r.params?.name ?? r.body?.name ?? '' });
    const version = (/** @type {any} */ _r, /** @type {any} */ b) => ({ version: b?.template?.version });
    api.post('/templates', { ...admin, config: { idempotent: true, audit: AuditClient.route('atc-notify.template.create', target, version) }, schema: { body: Schemas.templateCreate } }, async (request, reply) => {
      const store = this.#store(reply);
      if (!store) return;
      const b = /** @type {{ name: string, description: string, schema?: object, content: import('./types.js').TemplateContent, sample: Record<string, unknown> }} */ (request.body);
      const t = { name: b.name, description: b.description, schema: b.schema ?? { type: 'object' }, content: b.content, sample: b.sample, createdBy: `key:${request.apiKeyId}` };
      const problems = this.#templateProblems(t);
      if (problems) return reply.code(400).send({ error: { code: 'TEMPLATE_INVALID', message: 'the template does not render with its sample data', details: problems } });
      const row = store.create(t);
      return reply.code(201).send({ template: TemplateView.from(this.templates, new DbTemplate(row), row) });
    });
    api.patch('/templates/:name', { ...admin, config: { idempotent: true, audit: AuditClient.route('atc-notify.template.update', target, version) }, schema: { params: Schemas.templateParams, body: Schemas.templatePatch } }, async (request, reply) => {
      const store = this.#store(reply);
      if (!store) return;
      const { name } = /** @type {{ name: string }} */ (request.params);
      const cur = store.current(name);
      if (!cur) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: this.templates.get(name) ? 'this is a code template; POST /v1/templates with the same name to override it' : 'template not found' } });
      const b = /** @type {{ description?: string, schema?: object, content?: import('./types.js').TemplateContent, sample?: Record<string, unknown> }} */ (request.body);
      const next = { name, description: b.description ?? cur.description, schema: b.schema ?? JSON.parse(cur.schema), content: b.content ?? JSON.parse(cur.content), sample: b.sample ?? JSON.parse(cur.sample), createdBy: `key:${request.apiKeyId}` };
      const problems = this.#templateProblems(next);
      if (problems) return reply.code(400).send({ error: { code: 'TEMPLATE_INVALID', message: 'the template does not render with its sample data', details: problems } });
      const row = /** @type {import('./types.js').TemplateRow} */ (store.update(name, next));
      return { template: TemplateView.from(this.templates, new DbTemplate(row), row) };
    });
    api.delete('/templates/:name', { ...admin, config: { audit: AuditClient.route('atc-notify.template.delete', target) }, schema: { params: Schemas.templateParams } }, async (request, reply) => {
      const store = this.#store(reply);
      if (!store) return;
      const { name } = /** @type {{ name: string }} */ (request.params);
      if (!store.remove(name)) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: this.templates.get(name) ? 'code templates cannot be deleted' : 'template not found' } });
      return reply.code(204).send();
    });
  }

  /** @param {import('fastify').FastifyReply} reply */
  #store(reply) {
    if (!this.templateStore) { reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'operator templates are not enabled on this instance' } }); return null; }
    return this.templateStore;
  }

  /**
   * Why a template cannot be saved: its schema does not compile, its sample does not satisfy the
   * schema, or it does not render with the sample (see `DbTemplate#check`). Null when it is fine.
   * @param {{ name: string, description: string, schema: object, content: import('./types.js').TemplateContent, sample: Record<string, unknown> }} t
   * @returns {{ path: string, message: string }[]|null}
   */
  #templateProblems(t) {
    /** @type {DataValidator} */
    let validate;
    try {
      validate = /** @type {DataValidator} */ (this.#compile(t.schema));
    } catch (err) {
      return [{ path: '/schema', message: `schema does not compile: ${err instanceof Error ? err.message : String(err)}` }];
    }
    if (!validate(t.sample)) return (validate.errors ?? []).map((v) => ({ path: `/sample${v.instancePath}`, message: v.message ?? 'invalid' }));
    const row = { name: t.name, version: 0, description: t.description, schema: JSON.stringify(t.schema), content: JSON.stringify(t.content), sample: JSON.stringify(t.sample), created_by: '', created_at: 0 };
    const problems = new DbTemplate(row).check(t.sample);
    return problems.length ? problems : null;
  }

  /** @param {import('./suppressions.js').SuppressionRow} r */
  static #suppressionView(r) {
    return { email: r.email, reason: r.reason, source: r.source, note: r.note, createdAt: new Date(r.created_at).toISOString() };
  }

  /** @param {{ type: 'bounce'|'complaint', email: string, permanent?: boolean, detail?: string, id?: string }[]} events @param {string} source */
  #report(events, source) {
    const now = Date.now();
    let suppressed = 0;
    let duplicates = 0;
    for (const e of events) {
      // A provider retries its notifications: the same event id from the same source counts once, so one soft bounce cannot reach SOFT_BOUNCE_LIMIT by itself.
      if (e.id !== undefined && !this.suppressions.seen(`${source}:${e.id}`, now)) { duplicates++; continue; }
      const wasSuppressed = this.suppressions.report(e, source, now);
      if (wasSuppressed) suppressed++;
      if (e.type === 'bounce') this.outbox?.add('message.bounced', { email: e.email.toLowerCase(), permanent: e.permanent !== false, detail: e.detail ?? null, source, suppressed: Boolean(wasSuppressed), at: new Date(now).toISOString() }, now);
    }
    return { received: events.length, suppressed, duplicates };
  }

  /**
   * Routes without an API key: the signed bounce hook for a mail provider (or a relay that
   * translates its format) and the one-click unsubscribe link.
   * @param {import('fastify').FastifyInstance} pub
   */
  async #registerPublic(pub) {
    pub.removeAllContentTypeParsers();
    pub.addContentTypeParser('*', { parseAs: 'string', bodyLimit: 1_048_576 }, (_request, body, done) => done(null, body));
    await pub.register(rateLimit, { max: 120, timeWindow: '1 minute', errorResponseBuilder: (_r, c) => Object.assign(new Error(`rate limit exceeded, retry in ${c.after}`), { statusCode: 429, code: 'RATE_LIMITED' }) });
    pub.post('/v1/hooks/bounces', async (request, reply) => {
      const secret = this.config.bounceWebhookSecret;
      if (!secret) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'route not found' } });
      const raw = typeof request.body === 'string' ? request.body : '';
      if (!NotifyApi.verifySignature(secret, raw, String(request.headers['x-notify-signature'] ?? ''), Date.now())) {
        return reply.code(401).send({ error: { code: 'INVALID_SIGNATURE', message: 'signature missing, wrong or too old' } });
      }
      /** @type {any} */ let body;
      try { body = JSON.parse(raw); } catch { return reply.code(400).send({ error: { code: 'VALIDATION_FAILED', message: 'body is not JSON' } }); }
      const ok = Array.isArray(body?.events) && body.events.length <= 500 && body.events.every((/** @type {any} */ e) => (e?.type === 'bounce' || e?.type === 'complaint') && typeof e.email === 'string' && /^[^\s@]+@[^\s@]+$/.test(e.email) && e.email.length <= 254 && (e.id === undefined || (typeof e.id === 'string' && e.id.length > 0 && e.id.length <= 128)));
      if (!ok) return reply.code(400).send({ error: { code: 'VALIDATION_FAILED', message: 'expected { events: [{ type: "bounce"|"complaint", email, permanent?, detail?, id? }] }' } });
      return this.#report(body.events.map((/** @type {any} */ e) => ({ type: e.type, email: e.email, permanent: e.permanent !== false, detail: typeof e.detail === 'string' ? e.detail : undefined, id: typeof e.id === 'string' ? e.id : undefined })), 'hook');
    });
    const unsubscribePage = (/** @type {string} */ title, /** @type {string} */ text, /** @type {string} */ form = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><style>body{font:16px system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;color:#111}button{font:inherit;padding:.6rem 1.2rem}</style></head><body><h1>${title}</h1><p>${text}</p>${form}</body></html>`;
    pub.get('/v1/unsubscribe/:token', async (request, reply) => {
      const email = this.unsubscribe?.verify(/** @type {{ token: string }} */ (request.params).token);
      reply.type('text/html; charset=utf-8').header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'");
      if (!email) return reply.code(404).send(unsubscribePage('Link not valid', 'This unsubscribe link is not valid.'));
      return unsubscribePage('Unsubscribe', 'Stop all mail from this sender to this address?', '<form method="post"><button type="submit">Unsubscribe</button></form>');
    });
    pub.post('/v1/unsubscribe/:token', { config: { audit: AuditClient.route('atc-notify.suppression.unsubscribe', () => ({ type: 'suppression', id: 'unsubscribe' })) } }, async (request, reply) => {
      const email = this.unsubscribe?.verify(/** @type {{ token: string }} */ (request.params).token);
      reply.type('text/html; charset=utf-8').header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'");
      if (!email) return reply.code(404).send(unsubscribePage('Link not valid', 'This unsubscribe link is not valid.'));
      if (!this.suppressions.get(email)) this.suppressions.add({ email, reason: 'unsubscribe', source: 'link' });
      return unsubscribePage('Unsubscribed', 'This address will not get mail from this sender any more.');
    });
  }

  /**
   * `X-Notify-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<body>">`, at most five minutes old.
   * @param {string} secret @param {string} body @param {string} header @param {number} nowMs
   */
  static verifySignature(secret, body, header, nowMs) {
    const parts = Object.fromEntries(header.split(',').map((p) => p.trim().split('=')));
    const t = Number(parts.t);
    if (!Number.isInteger(t) || Math.abs(nowMs / 1000 - t) > 300 || typeof parts.v1 !== 'string') return false;
    const expected = Buffer.from(createHmac('sha256', secret).update(`${t}.${body}`).digest('hex'));
    const got = Buffer.from(parts.v1);
    return expected.length === got.length && timingSafeEqual(expected, got);
  }

  /** Suppression management needs an `admin` key. */
  #needAdmin = async (/** @type {import('fastify').FastifyRequest} */ request) => {
    if (request.apiKeyRole !== 'admin') throw Object.assign(new Error('this needs an admin key'), { statusCode: 403, code: 'FORBIDDEN' });
  };

  /**
   * Per-template validators for the `data` field, compiled with Fastify's own Ajv once it exists.
   * Code templates are compiled here; DB templates on first use, per version (see {@link #validatorFor}).
   * @param {import('fastify').FastifyInstance} api
   */
  #compileDataValidators(api) {
    this.compiler = api.validatorCompiler;
    if (!this.compiler) throw new Error('validator compiler not initialised');
    for (const t of this.templates.templates.values()) this.dataValidators.set(`${t.name}@code`, /** @type {DataValidator} */ (this.#compile(t.schema)));
  }

  /** @param {object} schema */
  #compile(schema) {
    if (!this.compiler) throw new Error('validator compiler not initialised');
    return this.compiler({ schema, method: 'POST', url: '/v1/messages', httpPart: 'body' });
  }

  /**
   * The `data` validator of the live template: cached per name and version, so a new DB version
   * gets a fresh compile and an old one is never reused.
   * @param {import('./templates/template.js').EmailTemplate<any>} t
   * @returns {DataValidator}
   */
  #validatorFor(t) {
    const key = t instanceof DbTemplate ? `${t.name}@${t.version}` : `${t.name}@code`;
    let v = this.dataValidators.get(key);
    if (!v) {
      v = /** @type {DataValidator} */ (this.#compile(t.schema));
      if (t instanceof DbTemplate) for (const k of this.dataValidators.keys()) if (k.startsWith(`${t.name}@`) && k !== `${t.name}@code`) this.dataValidators.delete(k);
      this.dataValidators.set(key, v);
    }
    return v;
  }

  /** Sending and retrying need `write`, `readwrite` or `admin` (core `ApiKeyAuth.GRANTS.write`); a `read` key only looks. */
  #needWrite = async (/** @type {import('fastify').FastifyRequest} */ request) => {
    if (!CoreApiKeyAuth.GRANTS.write.includes(request.apiKeyRole)) throw Object.assign(new Error('this key is read-only'), { statusCode: 403, code: 'FORBIDDEN' });
  };

  /** Listing and fetching need `read`, `readwrite` or `admin`; a `write` key only sends. */
  #needRead = async (/** @type {import('fastify').FastifyRequest} */ request) => {
    if (!CoreApiKeyAuth.GRANTS.read.includes(request.apiKeyRole)) throw Object.assign(new Error('this key is write-only'), { statusCode: 403, code: 'FORBIDDEN' });
  };

  /** Which messages the caller may see: its own, or every key's for an admin key. @param {import('fastify').FastifyRequest} request */
  static #scope(request) {
    return request.apiKeyRole === 'admin' ? null : request.apiKeyId;
  }

  /** @type {import('fastify').RouteHandlerMethod} */
  #createMessage = async (request, reply) => {
    const payload = /** @type {any} */ (request.body);
    const header = request.headers[Idempotency.HEADER];
    if (header !== undefined && (typeof header !== 'string' || !Idempotency.KEY.test(header))) {
      return reply.code(400).send({ error: { code: 'INVALID_IDEMPOTENCY_KEY', message: 'Idempotency-Key must be 8-255 characters of A-Z a-z 0-9 . _ : -' } });
    }
    const idempotencyKey = header ?? null;
    const template = this.templates.get(payload.template);
    if (!template) return reply.code(400).send({ error: { code: 'VALIDATION_FAILED', message: `unknown template "${payload.template}"`, details: [{ path: '/template', message: 'must be a registered template name', params: { allowedValues: this.templates.names() } }] } });
    const validate = this.#validatorFor(template);
    if (!validate(payload.data)) {
      return reply.code(400).send({
        error: {
          code: 'VALIDATION_FAILED',
          message: `data does not match template "${payload.template}"`,
          details: (validate.errors ?? []).map((v) => ({ path: `/data${v.instancePath}`, message: v.message, params: v.params })),
        },
      });
    }
    const now = Date.now();
    /** @type {number|null} */
    let sendAt = null;
    if (payload.sendAt !== undefined) {
      sendAt = Date.parse(payload.sendAt);
      if (Number.isNaN(sendAt)) return reply.code(400).send({ error: { code: 'VALIDATION_FAILED', message: 'sendAt is not a date-time', details: [{ path: '/sendAt', message: 'must be an ISO 8601 date-time' }] } });
      if (sendAt > now + this.config.maxScheduleDays * 86_400_000) return reply.code(400).send({ error: { code: 'VALIDATION_FAILED', message: `sendAt may be at most ${this.config.maxScheduleDays} days ahead`, details: [{ path: '/sendAt', message: `must be within MAX_SCHEDULE_DAYS (${this.config.maxScheduleDays})` }] } });
      delete payload.sendAt; // stored in its own column, not in the payload
    }
    if (payload.attachments) {
      if (!this.config.media) return reply.code(400).send({ error: { code: 'ATTACHMENTS_UNAVAILABLE', message: 'attachments need MEDIA_URL and MEDIA_API_KEY' } });
      // Every attachment is read with this instance's one media key, so a caller mails whatever that
      // key can see: trusted keys only, like transactional mail.
      if (request.apiKeyRole !== 'readwrite' && request.apiKeyRole !== 'admin') return reply.code(403).send({ error: { code: 'FORBIDDEN', message: 'attachments need a readwrite or admin key' } });
    }
    if (payload.unsubscribe) {
      if (!this.unsubscribe) return reply.code(400).send({ error: { code: 'UNSUBSCRIBE_UNAVAILABLE', message: 'one-click unsubscribe needs PUBLIC_BASE_URL and UNSUBSCRIBE_SECRET' } });
      if (payload.to.length !== 1 || payload.cc?.length || payload.bcc?.length) return reply.code(400).send({ error: { code: 'VALIDATION_FAILED', message: 'unsubscribe links need exactly one "to" and no cc/bcc' } });
    }
    // Transactional mail (password reset, verification, security notices) reaches an address that unsubscribed or
    // complained: the account must stay reachable. Bounced addresses still get nothing. Only trusted keys may say so.
    if (payload.transactional) {
      if (request.apiKeyRole !== 'readwrite' && request.apiKeyRole !== 'admin') return reply.code(403).send({ error: { code: 'FORBIDDEN', message: 'transactional mail needs a readwrite or admin key' } });
      if (payload.unsubscribe) return reply.code(400).send({ error: { code: 'VALIDATION_FAILED', message: 'a transactional message cannot carry an unsubscribe link' } });
    }
    // Hashed before the suppression filter below changes the payload: a replay must match what the caller sent, not what was deliverable at the time.
    const requestHash = createHash('sha256').update(JSON.stringify(sendAt === null ? payload : { ...payload, sendAt })).digest('hex');
    // A replay is answered before the suppression list and the quota are looked at: it sends nothing.
    if (idempotencyKey && this.queue.findIdempotent(request.apiKeyId, idempotencyKey)) {
      const { row } = this.queue.enqueue({ apiKeyId: request.apiKeyId, idempotencyKey, channel: payload.channel, payload, requestHash, sendAt }, now);
      return reply.header('location', `/v1/messages/${row.id}`).header(Idempotency.REPLAYED, 'true').code(200).send(MessageView.from(row));
    }
    /** @type {string[]} */
    const suppressed = [];
    for (const field of /** @type {const} */ (['to', 'cc', 'bcc'])) {
      if (!payload[field]) continue;
      const p = this.suppressions.partition(payload[field], { transactional: payload.transactional === true });
      suppressed.push(...p.suppressed);
      payload[field] = p.allowed;
      if (!payload[field].length && field !== 'to') delete payload[field];
    }
    if (!payload.to.length) return reply.code(422).send({ error: { code: 'RECIPIENTS_SUPPRESSED', message: 'every "to" address is suppressed', details: suppressed.map((email) => ({ email })) } });
    const recipients = [...payload.to, ...(payload.cc ?? []), ...(payload.bcc ?? [])];
    // Quota check and enqueue in one transaction, so several API processes cannot each admit the last slot.
    const outcome = this.queue.db.transaction(() => {
      const over = this.quota.check(request.apiKeyId, recipients, now);
      if (over) return { over };
      const r = this.queue.enqueue({ apiKeyId: request.apiKeyId, idempotencyKey, channel: payload.channel, payload, requestHash, sendAt }, now);
      if (r.created) this.quota.record(request.apiKeyId, recipients, now);
      return { ...r, over: null };
    });
    if (outcome.over) return NotifyApi.#overQuota(reply, outcome.over);
    const { row, created } = /** @type {{ row: import('./types.js').MessageRow, created: boolean }} */ (outcome);
    request.log.info({ messageId: row.id, channel: row.channel, created, suppressed: suppressed.length }, created ? 'message queued' : 'idempotent replay');
    reply.header('location', `/v1/messages/${row.id}`);
    if (!created) reply.header(Idempotency.REPLAYED, 'true');
    return reply.code(created ? 202 : 200).send({ ...MessageView.from(row), ...(suppressed.length ? { suppressed } : {}) });
  };

  /** @type {import('fastify').RouteHandlerMethod} */
  #listMessages = async (request) => {
    const q = /** @type {{ status?: MessageStatus, template?: string, to?: string, from?: string, to_date?: string, limit?: string, cursor?: string }} */ (request.query);
    const { items, nextCursor } = this.queue.list({
      apiKeyId: NotifyApi.#scope(request), status: q.status, template: q.template, recipient: q.to,
      from: q.from ? Date.parse(q.from) : undefined, to: q.to_date ? Date.parse(q.to_date) : undefined,
      limit: q.limit ? Number(q.limit) : 20, cursor: q.cursor,
    });
    return { items: items.map(MessageView.from), nextCursor };
  };

  /** @type {import('fastify').RouteHandlerMethod} */
  #cancelMessage = async (request, reply) => {
    const { id } = /** @type {{ id: string }} */ (request.params);
    const now = Date.now();
    const row = this.queue.db.transaction(() => {
      const r = this.queue.cancel(id, NotifyApi.#scope(request), now);
      if (r) this.outbox?.add('message.cancelled', Outbox.messageData(r), now);
      return r;
    });
    if (row) {
      request.log.info({ messageId: id }, 'message cancelled');
      return MessageView.from(row);
    }
    const existing = this.queue.get(id, NotifyApi.#scope(request));
    if (!existing) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'message not found' } });
    return reply.code(409).send({ error: { code: 'NOT_CANCELLABLE', message: `message is ${existing.status}, only ${MessageQueue.CANCELLABLE.join(' or ')} messages can be cancelled` } });
  };

  /** @param {import('fastify').FastifyReply} reply @param {NonNullable<ReturnType<import('./send-quota.js').SendQuota['check']>>} over */
  static #overQuota(reply, over) {
    reply.header('retry-after', String(over.retryAfterSec));
    return reply.code(429).send({ error: { code: 'QUOTA_EXCEEDED', message: over.scope === 'key' ? `this key may send to ${over.limit} recipients per day` : `${over.recipient} may get ${over.limit} mails per hour`, details: [{ scope: over.scope, limit: over.limit, retryAfterSec: over.retryAfterSec }] } });
  }

  /**
   * Re-queue one failed message, counted against its key's quota like a fresh send to whoever has not
   * got it yet. Runs inside the caller's transaction.
   * @param {MessageRow} row @param {string|null} scope @param {number} now
   * @returns {{ over: ReturnType<import('./send-quota.js').SendQuota['check']>, row?: MessageRow }}
   */
  #requeue(row, scope, now) {
    const recipients = MessageQueue.outstanding(row);
    const over = this.quota.check(row.api_key_id, recipients, now);
    if (over) return { over };
    const retried = this.queue.retry(row.id, scope, now);
    if (retried) this.quota.record(row.api_key_id, recipients, now);
    return { over: null, row: retried };
  }

  /**
   * Re-queue many failed messages at once. Each one is counted against the key's quota again, as a
   * fresh send would be; the first message that would break a quota stops the run.
   * @type {import('fastify').RouteHandlerMethod}
   */
  #retryMany = async (request) => {
    const b = /** @type {{ status: 'failed', template?: string, since?: string, limit?: number }} */ (request.body);
    const now = Date.now();
    const scope = NotifyApi.#scope(request);
    const result = this.queue.db.transaction(() => {
      let retried = 0;
      let stoppedByQuota = false;
      for (const row of this.queue.failedCandidates({ apiKeyId: scope, template: b.template, since: b.since ? Date.parse(b.since) : undefined, limit: b.limit ?? 100 })) {
        const r = this.#requeue(row, scope, now);
        if (r.over) { stoppedByQuota = true; break; }
        if (r.row) retried++;
      }
      return { retried, stoppedByQuota };
    });
    request.log.info({ ...result, template: b.template }, 'bulk retry');
    return result;
  };

  /** @type {import('fastify').RouteHandlerMethod} */
  #getMessage = async (request, reply) => {
    const row = this.queue.get(/** @type {{ id: string }} */ (request.params).id, NotifyApi.#scope(request));
    if (!row) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'message not found' } });
    return MessageView.from(row);
  };

  /** @type {import('fastify').RouteHandlerMethod} */
  #retryMessage = async (request, reply) => {
    const { id } = /** @type {{ id: string }} */ (request.params);
    const scope = NotifyApi.#scope(request);
    const existing = this.queue.get(id, scope);
    if (!existing) return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'message not found' } });
    const outcome = this.queue.db.transaction(() => (existing.status === 'failed' ? this.#requeue(existing, scope, Date.now()) : null));
    if (outcome?.over) return NotifyApi.#overQuota(reply, outcome.over);
    if (outcome?.row) {
      request.log.info({ messageId: id }, 'message manually re-queued');
      return MessageView.from(outcome.row);
    }
    return reply.code(409).send({ error: { code: 'NOT_RETRYABLE', message: `message is ${existing.status}, only failed messages can be retried` } });
  };

  /**
   * Prometheus text exposition, same API-key auth as /v1.
   * @param {import('fastify').FastifyInstance} ops
   */
  #registerMetrics(ops) {
    ops.addHook('onRequest', this.auth.hook);
    ops.get('/metrics', { logLevel: 'warn' }, async (_request, reply) => {
      const s = this.queue.stats();
      const statuses = /** @type {MessageStatus[]} */ (Schemas.statuses);
      const outbox = this.outbox?.stats();
      reply.type('text/plain; version=0.0.4; charset=utf-8');
      return [
        '# HELP notify_messages Messages by status.',
        '# TYPE notify_messages gauge',
        ...statuses.map((st) => `notify_messages{status="${st}"} ${s[st]}`),
        '# HELP notify_oldest_queued_age_seconds Age of the oldest due-or-waiting queued message.',
        '# TYPE notify_oldest_queued_age_seconds gauge',
        `notify_oldest_queued_age_seconds ${(s.oldestQueuedAgeMs / 1000).toFixed(3)}`,
        '# HELP notify_worker_up 1 if a worker process is currently alive (this process itself, or another one reporting through worker_heartbeat), else 0.',
        '# TYPE notify_worker_up gauge',
        `notify_worker_up ${this.workerStatus() === 'running' ? 1 : 0}`,
        '# HELP notify_suppressions Suppressed addresses by reason.',
        '# TYPE notify_suppressions gauge',
        ...Object.entries(this.suppressions.counts()).map(([k, v]) => `notify_suppressions{reason="${k}"} ${v}`),
        ...(outbox ? ['# HELP notify_outbox Delivery status events waiting for atc-webhook-out (pending) or given up on (dead).', '# TYPE notify_outbox gauge', `notify_outbox{state="pending"} ${outbox.pending}`, `notify_outbox{state="dead"} ${outbox.dead}`] : []),
        ...AuditMetrics.lines(this.audit),
        '# HELP notify_process_uptime_seconds Process uptime.',
        '# TYPE notify_process_uptime_seconds gauge',
        `notify_process_uptime_seconds ${process.uptime().toFixed(0)}`,
        '',
      ].join('\n');
    });
  }
}
