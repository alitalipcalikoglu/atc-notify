/** @typedef {import('../types.js').EmailPayload} Payload */

/**
 * Base class for delivery channels. A channel turns a queued payload into an outbound
 * request and classifies failures as retryable or final.
 * @abstract
 * @template {Payload} P
 */
export class Channel {
  /** Channel name as stored in `messages.channel`. @type {P['channel']} */
  get name() {
    throw new Error('Channel.name must be overridden');
  }

  /**
   * Deliver one message to every recipient not in `skip`. Resolves to the provider reference (message id)
   * and the recipients that were refused; rejects when the attempt as a whole failed.
   * @abstract
   * @param {string} messageId
   * @param {P} payload
   * @param {string[]} [skip]  Recipients already settled by an earlier attempt.
   * @returns {Promise<import('../types.js').DeliveryResult>}
   */
  async deliver(messageId, payload, skip) {
    void messageId; void payload; void skip;
    throw new Error('Channel.deliver must be overridden');
  }

  /**
   * Whether a failure from {@link deliver} may succeed on a later attempt.
   * @param {unknown} err
   * @returns {boolean}
   */
  isRetryable(err) {
    return /** @type {{ retryable?: boolean }} */ (err)?.retryable !== false;
  }

  /**
   * A failure from {@link deliver} in words fit for logs, events and `lastError`: no addresses.
   * @param {unknown} err
   * @returns {string}
   */
  describe(err) {
    return (err instanceof Error ? err.message : String(err)).replace(/[^\s<>"',;:()]+@[^\s<>"',;:()]+/g, '[address]');
  }

  /** Readiness probe; throws when the channel's backend is unreachable. */
  async verify() {}

  /** Release pooled connections. */
  close() {}
}
