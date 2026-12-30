import { domainToASCII } from 'node:url';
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
  /** The SMTP commands whose refusal is about this one message; every other one is about the session, the account or the sender. */
  static MESSAGE_COMMANDS = new Set(['RCPT TO', 'DATA']);
  /** Replies that ask for (better) authentication, whichever command they answer (RFC 4954). */
  static AUTH_CODES = new Set([530, 534, 535, 538]);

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
    /** Right side of every `Message-ID`: the sender's own domain. */
    this.domain = /@([a-z0-9.-]+)>?\s*$/i.exec(from)?.[1].toLowerCase() ?? 'localhost';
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

  /** An address in comparable form: lower case, the domain as it goes over the wire. @param {string} email */
  static key(email) {
    const at = email.lastIndexOf('@');
    return `${email.slice(0, at)}@${domainToASCII(email.slice(at + 1)) || email.slice(at + 1)}`.toLowerCase();
  }

  /**
   * The headers name every recipient; the envelope only the ones still waiting for this mail. The
   * `Message-ID` is the message's own, so receivers can recognise a repeated attempt.
   * @param {string} messageId
   * @param {EmailPayload} payload
   * @param {string[]} [skip]
   * @returns {Promise<import('../types.js').DeliveryResult>}
   */
  async deliver(messageId, payload, skip = []) {
    /** @type {ReturnType<typeof this.templates.render>} */
    let rendered;
    try {
      rendered = this.templates.render(payload.template, payload.data);
    } catch (err) {
      // A template that does not render will not render on the next attempt either.
      throw Object.assign(err instanceof Error ? err : new Error(String(err)), { retryable: false });
    }
    const attachments = await this.#attachments(payload.attachments ?? []);
    const done = new Set(skip.map(EmailChannel.key));
    const recipients = [...payload.to, ...(payload.cc ?? []), ...(payload.bcc ?? [])].filter((r) => !done.has(EmailChannel.key(r)));
    const mail = {
      messageId: `<${messageId}@${this.domain}>`,
      envelope: { from: this.from, to: recipients },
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
    };
    try {
      const info = await this.transport.sendMail(mail);
      return { providerId: info.messageId, rejected: this.#rejected(recipients, info.rejected ?? [], info.rejectedErrors ?? []) };
    } catch (err) {
      // Nobody was accepted: the server still answered for each recipient, and those answers may differ.
      const e = /** @type {{ rejected?: unknown[], rejectedErrors?: Error[] }} */ (err);
      if (!e?.rejectedErrors?.length) throw err;
      return { providerId: null, rejected: this.#rejected(recipients, e.rejected ?? [], e.rejectedErrors) };
    }
  }

  /**
   * The refused recipients under the names the message has for them, each with the server's reason.
   * @param {string[]} recipients @param {unknown[]} rejected @param {Error[]} errors  Same order as `rejected`.
   * @returns {import('../types.js').RejectedRecipient[]}
   */
  #rejected(recipients, rejected, errors) {
    /** @type {Map<string, Omit<import('../types.js').RejectedRecipient, 'email'>>} */
    const refused = new Map(rejected.map((r, i) => {
      const err = errors[i];
      return [EmailChannel.key(typeof r === 'string' ? r : String(/** @type {{ address?: string }} */ (r)?.address ?? r)), { error: EmailChannel.reply(err) ?? 'rejected', permanent: err !== undefined && !this.isRetryable(err) }];
    }));
    // By recipient, not by answer: the same mailbox may be named twice in different spelling.
    return recipients.flatMap((email) => { const r = refused.get(EmailChannel.key(email)); return r ? [{ email, ...r }] : []; });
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
   * A 5xx reply about this message (`RCPT TO`: bad mailbox, `DATA`: policy rejection) and errors marked
   * `retryable: false` (a template that does not render) fail immediately, as does a recipient address the
   * mail library cannot put in an envelope; 4xx and network errors retry.
   * 552 "exceeded storage" often clears, so it retries too. So does a 5xx reply to anything else: a refused
   * login, greeting or sender hits every message alike and ends when the operator repairs the account, so
   * giving up on it would fail the whole queue for good.
   * @param {unknown} err
   */
  isRetryable(err) {
    if (/** @type {{ retryable?: boolean }} */ (err)?.retryable === false) return false;
    const { responseCode: code, command, recipient } = /** @type {{ responseCode?: number, command?: string, recipient?: string }} */ (err ?? {});
    // `API` with a recipient: nodemailer refused the address itself, before any server was asked.
    if (command === 'API' && recipient !== undefined) return false;
    if (typeof code !== 'number') return true;
    if (EmailChannel.AUTH_CODES.has(code) || (command !== undefined && !EmailChannel.MESSAGE_COMMANDS.has(command))) return true;
    return code < 500 || code === 552;
  }

  /** Code and enhanced status (RFC 3463) of a mail server's reply, e.g. `550 5.1.1`; null when there was none. Its text may name anyone. @param {unknown} err */
  static reply(err) {
    const { responseCode: code, response } = /** @type {{ responseCode?: number, response?: string }} */ (err ?? {});
    if (typeof code !== 'number') return null;
    const status = /^\d{3}[ -]([245]\.\d{1,3}\.\d{1,3})(?![\w.])/.exec(String(response ?? ''))?.[1];
    return status ? `${code} ${status}` : String(code);
  }

  /** @param {unknown} err @returns {string} */
  describe(err) {
    const e = /** @type {{ command?: string, code?: string, response?: string }} */ (err ?? {});
    const reply = EmailChannel.reply(err);
    if (reply) return `mail server refused ${e.command ?? 'the message'}: ${reply}`;
    if (e.response) return `unexpected answer from the mail server${e.code ? ` (${e.code})` : ''}`;
    if (e.code === 'EENVELOPE') return 'invalid sender or recipient address (EENVELOPE)';
    return super.describe(err);
  }

  /** `/ready` shows and logs the reason, so it is described like a failed delivery. */
  async verify() {
    try {
      await this.transport.verify();
    } catch (err) {
      throw new Error(this.describe(err));
    }
  }

  close() {
    this.transport.close();
  }
}
