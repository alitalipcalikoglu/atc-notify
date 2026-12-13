import nodemailer from 'nodemailer';
import { AttachmentError } from '../net/media-client.js';
import { Channel } from './channel.js';

/** @typedef {import('../types.js').EmailPayload} EmailPayload */
/** @typedef {import('../types.js').MailTransport} MailTransport */
/** @typedef {import('../templates/registry.js').TemplateRegistry} TemplateRegistry */

/**
 * Email delivery: renders a registered template and hands the message to an SMTP transport.
 * @extends {Channel<EmailPayload>}
 */
export class EmailChannel extends Channel {
  /**
   * Worst-case duration of one real-SMTP send attempt: `connectionTimeout` + `greetingTimeout` +
   * `socketTimeout` from {@link createTransport}, all hardcoded there. Stage 6.1: used by
   * `Application` to size the shutdown force-exit timer and the worker's own drain bound — these
   * must be based on the worst-case call duration, not on `LOCK_TTL_MS` (the lease TTL), since the
   * heartbeat decouples how long a call may legitimately run from how long its lease lasts without
   * one.
   */
  static SMTP_WORST_CASE_MS = 10_000 + 10_000 + 30_000;
  /**
   * Hard bound on fetching a message's attachments from atc-media, all of them together: a single
   * abort signal covers the whole phase whatever `MEDIA_TIMEOUT_MS` and the attachment count are.
   */
  static ATTACHMENT_WORST_CASE_MS = 30_000;
  /** Worst-case duration of one delivery: attachments first, then the SMTP conversation. Sizes the shutdown timers. */
  static WORST_CASE_MS = EmailChannel.ATTACHMENT_WORST_CASE_MS + EmailChannel.SMTP_WORST_CASE_MS;

  /**
   * @param {object} opts
   * @param {TemplateRegistry} opts.templates
   * @param {string} opts.from             Default From header.
   * @param {string} [opts.smtpUrl]        nodemailer URL (`smtps://user:pass@host:465`) or `json:` for the dev transport.
   * @param {MailTransport} [opts.transport]  Injected transport (tests). Takes precedence over `smtpUrl`.
   * @param {import('../unsubscribe.js').UnsubscribeLinks|null} [opts.unsubscribe]  Builds `List-Unsubscribe` headers.
   * @param {import('../net/media-client.js').MediaClient|null} [opts.media]  Source of attachments; null = a message with attachments fails.
   * @param {{ maxBytes: number, mimeTypes: string[] }} [opts.attachmentLimits]
   */
  constructor({ templates, from, smtpUrl, transport, unsubscribe = null, media = null, attachmentLimits = { maxBytes: 10 * 1024 * 1024, mimeTypes: [] } }) {
    super();
    this.unsubscribe = unsubscribe;
    this.templates = templates;
    this.from = from;
    this.media = media;
    this.attachmentLimits = attachmentLimits;
    this.transport = transport ?? EmailChannel.createTransport(smtpUrl ?? 'json:');
  }

  get name() {
    return /** @type {const} */ ('email');
  }

  /**
   * @param {string} smtpUrl
   * @returns {MailTransport}
   */
  static createTransport(smtpUrl) {
    const transport = smtpUrl === 'json:'
      ? nodemailer.createTransport({ jsonTransport: true })
      : nodemailer.createTransport({
        url: smtpUrl,
        pool: true,
        maxConnections: 5,
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 30_000,
      });
    // nodemailer's Transporter type carries callback overloads; the promise surface matches MailTransport.
    return /** @type {MailTransport} */ (/** @type {unknown} */ (transport));
  }

  /**
   * @param {string} messageId
   * @param {EmailPayload} payload
   */
  async deliver(messageId, payload) {
    /** @type {ReturnType<typeof this.templates.render>} */
    let rendered;
    try {
      rendered = this.templates.render(payload.template, payload.data);
    } catch (err) {
      // A template that does not render will not render on the next attempt either.
      throw Object.assign(err instanceof Error ? err : new Error(String(err)), { retryable: false });
    }
    const attachments = await this.#attachments(payload.attachments ?? []);
    const info = await this.transport.sendMail({
      from: this.from,
      to: payload.to,
      cc: payload.cc,
      bcc: payload.bcc,
      replyTo: payload.replyTo,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      ...(attachments.length ? { attachments } : {}),
      headers: { 'X-Notify-Id': messageId, ...(payload.unsubscribe && this.unsubscribe ? this.unsubscribe.headers(payload.to[0]) : {}) },
    });
    return info.messageId;
  }

  /**
   * Fetch every attachment from atc-media, within one shared time budget and the message's byte
   * budget. Any problem is an {@link AttachmentError}: final, never retried.
   * @param {import('../types.js').Attachment[]} list
   * @returns {Promise<{ filename: string, content: Buffer, contentType: string }[]>}
   */
  async #attachments(list) {
    if (!list.length) return [];
    if (!this.media) throw new AttachmentError('attachments need MEDIA_URL and MEDIA_API_KEY on the worker');
    const signal = AbortSignal.timeout(EmailChannel.ATTACHMENT_WORST_CASE_MS);
    let left = this.attachmentLimits.maxBytes;
    /** @type {{ filename: string, content: Buffer, contentType: string }[]} */
    const out = [];
    for (const a of list) {
      const f = await this.media.attachment(a, { maxBytes: left, mimeTypes: this.attachmentLimits.mimeTypes, signal });
      left -= f.content.length;
      out.push(f);
    }
    return out;
  }

  /**
   * Permanent SMTP replies (5xx: bad mailbox, policy rejection) and errors marked `retryable: false`
   * (a template that does not render) fail immediately; 4xx and network errors retry. 552 "exceeded storage" often clears, so it retries too.
   * @param {unknown} err
   */
  isRetryable(err) {
    if (/** @type {{ retryable?: boolean }} */ (err)?.retryable === false) return false;
    const code = /** @type {{ responseCode?: number }} */ (err)?.responseCode;
    if (typeof code !== 'number') return true;
    return code < 500 || code === 552;
  }

  async verify() {
    await this.transport.verify();
  }

  close() {
    this.transport.close();
  }
}
