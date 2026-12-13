# Delivery events

With `WEBHOOK_OUT_URL` and `WEBHOOK_OUT_API_KEY` set, notify publishes what happened to a message to atc-webhook-out, which fans the event out to every subscriber. Callers that need to know whether a mail went out subscribe there instead of polling `GET /v1/messages/:id`.

## Setup

```
WEBHOOK_OUT_URL=https://hooks.internal:3010
WEBHOOK_OUT_API_KEY=<a publish key of atc-webhook-out>
WEBHOOK_OUT_TIMEOUT_MS=10000
```

Both or neither; https only unless `ALLOW_INSECURE_URLS=true`. In the API/worker split the process that runs the worker publishes (it owns the state changes); the API process only writes events. `GET /v1/info` lists `delivery-events` when the peer is configured.

## Events

| Type | When | `data` |
|---|---|---|
| `message.sent` | The SMTP server accepted the mail | The message view (`id`, `keyId`, `template`, `to`, `status`, `providerId`, `attempts`, `sentAt`, …) |
| `message.failed` | The last attempt failed, or a final error (bad address, `ATTACHMENT_UNAVAILABLE`, template error) | The message view with `lastError` |
| `message.cancelled` | `DELETE /v1/messages/:id` | The message view |
| `message.bounced` | A bounce report arrived (`POST /v1/suppressions/events` or the signed hook) | `{ email, permanent, detail, source, suppressed, at }` |

Template `data` is never part of an event (it may hold personal data). A bounce report names an address, not a message, so `message.bounced` carries the address and whether it was suppressed by this report; match it to your own records by recipient.

Example as a subscriber of atc-webhook-out receives it:

```json
{ "type": "message.sent",
  "data": { "id": "msg_…", "keyId": "shop", "channel": "email", "status": "sent", "template": "order-shipped", "to": ["ali@example.com"],
            "attempts": 1, "maxAttempts": 8, "lastError": null, "providerId": "<a1b2@mail.example>", "sendAt": null,
            "createdAt": "2026-12-13T10:00:00.000Z", "updatedAt": "2026-12-13T10:00:01.200Z", "sentAt": "2026-12-13T10:00:01.200Z" } }
```

## How delivery works

Each event is written to an `outbox` table in the same SQLite transaction as the state change it reports, so a crash cannot lose or invent one. Every 2 seconds the publisher posts due events to `POST /v1/events` of atc-webhook-out, oldest first, with `Idempotency-Key: atc-notify:<seq>`, so a retried push never fans out twice. A failed push backs off (1 s doubling to 10 min) and is retried up to 20 times, after which the event is marked dead and stays for `RETENTION_DAYS`; events behind it are not held up, so order is kept except around a failing event. Delivered events are pruned with the message history.

`/metrics`: `notify_outbox{state="pending"}` (waiting, including backoffs) and `notify_outbox{state="dead"}` (given up). Alert on `pending` growing: atc-webhook-out is unreachable or rejecting the key.

## Pitfalls

- At-least-once: a push that times out after atc-webhook-out stored the event is repeated, and atc-webhook-out deduplicates it by the idempotency key. Subscribers downstream still see each event once per subscription delivery semantics of atc-webhook-out.
- Shutdown waits for the push in flight (bounded by `WEBHOOK_OUT_TIMEOUT_MS`); this is part of PM2's `kill_timeout` derivation, see `docs/READINESS.md`.
- A `message.failed` for a retryable error only comes after the last attempt (`MAX_ATTEMPTS`), hours later with the default backoff; intermediate failures are visible on the message's `lastError`, not as events.
