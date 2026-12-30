/**
 * Shared JSDoc typedefs for the notify service.
 * This module has no runtime exports; import it for types only.
 */

/**
 * @typedef {object} ApiKey
 * @property {string} id      Short identifier used for scoping and rate limiting.
 * @property {string} secret  Bearer secret presented by the caller.
 * @property {'read'|'write'|'readwrite'|'admin'} role  read: list and fetch own messages; write: send and retry only; readwrite (default): both; admin: also sees and retries every key's messages.
 */

/**
 * Plain values accepted by the `Config` constructor.
 * @typedef {object} ConfigValues
 * @property {number} port
 * @property {string} host
 * @property {string} logLevel
 * @property {string[]} trustedProxies  Reverse proxies whose forwarding headers count (`TRUSTED_PROXIES`); [] = none.
 * @property {{ certPath: string, keyPath: string }|null} tls
 * @property {number} auditDrainMs  Budget for delivering the audit backlog at shutdown (`AUDIT_DRAIN_MS`).
 * @property {{ url: string, apiKey: string }|null} audit   Audit service to forward events to; null = off.  Serve HTTPS directly when set.
 * @property {number} bodyLimit
 * @property {string} dbPath
 * @property {string} [dbBackupDir]
 * @property {ApiKey[]} apiKeys
 * @property {string} smtpUrl              nodemailer connection URL, or "json:" for the dev transport.
 * @property {string} smtpFrom             Default From header.
 * @property {number} maxAttempts
 * @property {number} backoffBaseMs
 * @property {number} backoffCapMs
 * @property {number} workerConcurrency
 * @property {number} workerPollMs
 * @property {number} lockTtlMs
 * @property {number} heartbeatMs          How often an in-flight delivery's lock is renewed; must be < lockTtlMs.
 * @property {number} retentionDays
 * @property {number} rateLimitMax         Requests per minute per API key.
 * @property {string|null} bounceWebhookSecret  Signs `POST /v1/hooks/bounces`; null = the hook is off.
 * @property {number} softBounceLimit      Soft bounces before an address is suppressed.
 * @property {number} softBounceWindowDays  A soft bounce longer than this after the last one starts the count over.
 * @property {number} dailySendLimit       Recipients per key per UTC day (0 = off), unless the key has its own.
 * @property {Record<string, number>} keyDailyLimits
 * @property {number} recipientHourlyLimit Mails per recipient per hour (0 = off).
 * @property {{ secret: string, baseUrl: string }|null} unsubscribe  One-click unsubscribe links; null = off.
 * @property {number} maxScheduleDays       How far ahead `sendAt` may lie (`MAX_SCHEDULE_DAYS`).
 * @property {{ url: string, apiKey: string, timeoutMs: number }|null} media  atc-media, source of attachments; null = attachments refused.
 * @property {number} maxAttachmentBytes    Total attachment bytes per message (`MAX_ATTACHMENT_BYTES`).
 * @property {string[]} attachmentMimeTypes MIME types an attachment may have (`ATTACHMENT_MIME_TYPES`).
 * @property {{ url: string, apiKey: string, timeoutMs: number }|null} webhookOut  atc-webhook-out, receives delivery status events; null = off.
 */

/** @typedef {import('./config.js').Config} Config */

/** @typedef {'scheduled'|'queued'|'processing'|'sent'|'failed'|'cancelled'} MessageStatus */

/**
 * Row shape of the `messages` table.
 * @typedef {object} MessageRow
 * @property {string} id
 * @property {string} api_key_id
 * @property {string|null} idempotency_key
 * @property {'email'} channel
 * @property {string} payload            JSON-encoded {@link EmailPayload}.
 * @property {string|null} request_hash  SHA-256 of the caller's body before suppression filtering; null for rows from before it was recorded.
 * @property {MessageStatus} status
 * @property {number} attempts
 * @property {number} max_attempts
 * @property {number} next_attempt_at    Epoch ms.
 * @property {number|null} locked_until  Epoch ms.
 * @property {string|null} last_error
 * @property {string|null} provider_id
 * @property {number} created_at
 * @property {number} updated_at
 * @property {number|null} sent_at
 * @property {string|null} owner_token    The fencing token of whoever currently holds the lock; null when not `processing`.
 * @property {number|null} call_started_at  ms since epoch; set right before `channel.deliver()` is invoked, null when that boundary was never reached or the row is not `processing`. NOT proof the external call itself ran — see `Queue#reclaimExpired`.
 * @property {number|null} send_at       Requested delivery time of a scheduled message (epoch ms); null = send as soon as possible.
 * @property {string} template           Copy of `payload.template`, for the indexed list filter.
 * @property {string} recipient          Lower-cased first `to` address, for the indexed list filter.
 * @property {number} priority           1 = transactional, claimed first; else 0.
 * @property {string|null} delivery      JSON-encoded {@link Delivery}; null until a server answered for single recipients.
 */

/**
 * One recipient a mail server refused.
 * @typedef {object} RejectedRecipient
 * @property {string} email
 * @property {string} error       Code and enhanced status of the server's reply (`550 5.1.1`), never its text.
 * @property {boolean} permanent  False = refused for now; tried again while attempts are left.
 */

/**
 * A refused recipient as shown outside: `email` only for `to`.
 * @typedef {object} RejectedView
 * @property {'to'|'cc'|'bcc'} field
 * @property {string} [email]
 * @property {string} error
 * @property {boolean} permanent
 */

/**
 * What is settled per recipient of a message.
 * @typedef {object} Delivery
 * @property {string[]} accepted            Taken by the mail server: never sent to again.
 * @property {RejectedRecipient[]} rejected
 */

/**
 * What a channel reports for one attempt. Recipients not listed were accepted.
 * @typedef {object} DeliveryResult
 * @property {string|null} providerId  Null when nobody was accepted.
 * @property {RejectedRecipient[]} rejected
 */

/**
 * @typedef {object} Attachment
 * @property {string} mediaId   atc-media file id (`fil_…`).
 * @property {string} [filename]  Name shown to the recipient; defaults to the file's own name.
 */

/**
 * Row shape of the `templates` table.
 * @typedef {object} TemplateRow
 * @property {string} name
 * @property {number} version
 * @property {string} description
 * @property {string} schema    JSON Schema (JSON text) for `data`.
 * @property {string} content   JSON text of {@link TemplateContent}.
 * @property {string} sample    JSON text: example `data` the template must render with.
 * @property {string} created_by
 * @property {number} created_at
 */

/**
 * Body of an operator template. Every string may carry `{{variable}}` placeholders, replaced by
 * the value of `data.variable`; the layout escapes everything on output.
 * @typedef {object} TemplateContent
 * @property {string} appName
 * @property {string} subject
 * @property {string} title
 * @property {string[]} paragraphs
 * @property {{ label: string, url: string }} [button]
 * @property {string} [footnote]
 */

/**
 * Row shape of the `outbox` table.
 * @typedef {object} OutboxRow
 * @property {number} seq
 * @property {string} type
 * @property {string} data
 * @property {number} created_at
 * @property {number} next_at
 * @property {number} attempts
 * @property {number|null} sent_at
 * @property {string|null} last_error
 * @property {number|null} dead_at  When its last attempt failed; it is not retried until requeued.
 */

/**
 * @typedef {object} EmailPayload
 * @property {'email'} channel
 * @property {string} template
 * @property {string[]} to
 * @property {string[]} [cc]
 * @property {string[]} [bcc]
 * @property {string} [replyTo]
 * @property {Record<string, unknown>} data
 * @property {boolean} [unsubscribe]  Add one-click `List-Unsubscribe` headers (single `to`, no cc/bcc).
 * @property {boolean} [transactional]  Account mail: reaches unsubscribed and complaining addresses.
 * @property {Attachment[]} [attachments]  Files from atc-media, fetched at send time.
 */

/**
 * @typedef {object} RenderedEmail
 * @property {string} subject
 * @property {string} html
 * @property {string} text
 */

/**
 * Minimal mail transport contract implemented by `EmailChannel` and by test doubles.
 * @typedef {object} MailTransport
 * @property {(msg: import('nodemailer').SendMailOptions) => Promise<{ messageId: string, rejected?: unknown[], rejectedErrors?: Error[] }>} sendMail
 * @property {() => Promise<void>} verify
 * @property {() => void} close
 */

/** Minimal pino-compatible logger contract. @typedef {import('fastify').FastifyBaseLogger} Logger */

/**
 * The subset of a logger every non-HTTP consumer (`Worker`, `Lifecycle`) actually needs —
 * satisfied both by a real Fastify/pino logger and by `ConsoleLogger` (used when there is no
 * Fastify instance to log through, i.e. the worker-only role).
 * @typedef {object} MinimalLogger
 * @property {(o: object|string, m?: string) => void} info
 * @property {(o: object|string, m?: string) => void} warn
 * @property {(o: object|string, m?: string) => void} error
 * @property {(o: object|string, m?: string) => void} fatal
 * @property {(o: object|string, m?: string) => void} debug
 * @property {(o: object|string, m?: string) => void} trace
 * @property {(bindings: object) => MinimalLogger} child
 */

export {};
