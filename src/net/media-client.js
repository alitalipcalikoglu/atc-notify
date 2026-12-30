import { ResponseBody } from '@atc-web/atc-service-core/http';

/**
 * An attachment that cannot be fetched from atc-media: unknown or deleted file, a MIME type that
 * is not allowed, too many bytes, or atc-media unreachable. Never retried: the next attempt would
 * fetch the same file and the message must not wait hours to report a bad attachment.
 */
export class AttachmentError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(`ATTACHMENT_UNAVAILABLE: ${message}`);
    this.name = 'AttachmentError';
    this.code = 'ATTACHMENT_UNAVAILABLE';
    this.retryable = false;
  }
}

/**
 * The one network peer of the worker besides SMTP: atc-media, where attachments live. The file's
 * record is read first (name, MIME type, size), then its bytes through a fresh signed URL, read
 * with a byte cap. Redirects are never followed and every request has its own timeout; the caller
 * bounds the whole phase with a signal.
 */
export class MediaClient {
  /**
   * @param {{ url: string, apiKey: string, timeoutMs: number }} target
   * @param {typeof fetch} [fetchImpl]
   */
  constructor(target, fetchImpl = fetch) {
    this.target = target;
    this.fetch = fetchImpl;
  }

  /**
   * @param {string} method @param {string} path
   * @param {{ auth?: boolean, signal?: AbortSignal }} [o]
   */
  async #call(method, path, { auth = true, signal } = {}) {
    const timeout = AbortSignal.timeout(this.target.timeoutMs);
    try {
      return await this.fetch(`${this.target.url}${path}`, {
        method,
        redirect: 'error',
        headers: { accept: 'application/json, */*', ...(auth ? { authorization: `Bearer ${this.target.apiKey}` } : {}) },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (err) {
      throw new AttachmentError(`atc-media unreachable: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** @param {Response} res @param {string} what */
  static async #fail(res, what) {
    let message = `atc-media ${what} responded ${res.status}`;
    try { const j = JSON.parse(await ResponseBody.snippet(res)); if (j?.error?.message) message = `atc-media: ${j.error.message}`; } catch { /* not JSON */ }
    return new AttachmentError(message);
  }

  /**
   * Fetch one attachment, checked against the limits before any byte is read.
   * @param {import('../types.js').Attachment} a
   * @param {{ maxBytes: number, mimeTypes: string[], signal?: AbortSignal }} limits  `maxBytes`: what is left of the message's budget.
   * @returns {Promise<{ filename: string, contentType: string, content: Buffer }>}
   */
  async attachment(a, limits) {
    try {
      return await this.#fetchChecked(a, limits);
    } catch (err) {
      if (err instanceof AttachmentError) throw err;
      throw new AttachmentError(`atc-media: ${err instanceof Error ? err.message : String(err)}`); // the answer broke off or is not what atc-media sends
    }
  }

  /** @param {import('../types.js').Attachment} a @param {{ maxBytes: number, mimeTypes: string[], signal?: AbortSignal }} limits */
  async #fetchChecked(a, { maxBytes, mimeTypes, signal }) {
    const id = encodeURIComponent(a.mediaId);
    const meta = await this.#call('GET', `/v1/files/${id}`, { signal });
    if (meta.status === 404) throw new AttachmentError(`media file ${a.mediaId} not found`);
    if (!meta.ok) throw await MediaClient.#fail(meta, 'file');
    const file = /** @type {{ file: { name: string, mime: string, size: number, deletedAt: string|null } }} */ (await ResponseBody.json(meta)).file;
    if (file.deletedAt) throw new AttachmentError(`media file ${a.mediaId} is deleted`);
    if (!mimeTypes.includes(file.mime)) throw new AttachmentError(`media file ${a.mediaId} has type ${file.mime}, which is not an allowed attachment type`);
    if (file.size > maxBytes) throw new AttachmentError(`attachments exceed the ${maxBytes}-byte budget left for this message (${a.mediaId} is ${file.size} bytes)`);

    const signed = await this.#call('POST', `/v1/files/${id}/urls?ttl=60`, { signal });
    if (!signed.ok) throw await MediaClient.#fail(signed, 'urls');
    const original = /** @type {{ urls: { original: { url: string } } }} */ (await ResponseBody.json(signed)).urls.original;
    const u = new URL(original.url);
    const res = await this.#call('GET', `${u.pathname}${u.search}`, { auth: false, signal });
    if (!res.ok) throw await MediaClient.#fail(res, 'download');
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    for await (const c of /** @type {AsyncIterable<Uint8Array>} */ (/** @type {unknown} */ (res.body ?? []))) {
      size += c.length;
      if (size > maxBytes) throw new AttachmentError(`media file ${a.mediaId} is larger than its record says; attachment budget exceeded`);
      chunks.push(Buffer.from(c));
    }
    return { filename: a.filename ?? file.name, contentType: file.mime, content: Buffer.concat(chunks) };
  }
}
