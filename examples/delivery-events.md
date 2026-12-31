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
| `message.sent` | The SMTP server accepted the mail for every recipient | The message view (`id`, `keyId`, `template`, `to`, `status`, `providerId`, `attempts`, `sentAt`, …) |
| `message.failed` | The last attempt failed (also when the process died during it), a recipient was refused (`rejected` names a `to`, and only the field of a cc or bcc; the others have the mail), or a final error (bad address, `ATTACHMENT_UNAVAILABLE`, template error) | The message view with `lastError` |
| `message.cancelled` | `DELETE /v1/messages/:id` | The message view |
| `message.bounced` | A bounce report arrived (`POST /v1/suppressions/events` or the signed hook) | `{ email, permanent, detail, source, suppressed, at }` |

Template `data` is never part of an event (it may hold personal data). A bounce report names an address, not a message, so `message.bounced` carries the address and whether it was suppressed by this report; match it to your own records by recipient.

Example as a subscriber of atc-webhook-out receives it:

```json
{ "type": "message.sent",
  "data": { "id": "msg_…", "keyId": "shop", "channel": "email", "status": "sent", "template": "order-shipped", "to": ["ali@example.com"],
            "attempts": 1, "maxAttempts": 16, "lastError": null, "providerId": "<msg_…@mail.example>", "rejected": [], "sendAt": null,
            "createdAt": "2026-12-13T10:00:00.000Z", "updatedAt": "2026-12-13T10:00:01.200Z", "sentAt": "2026-12-13T10:00:01.200Z" } }
```

## How delivery works

Each event is written to an `outbox` table in the same SQLite transaction as the state change it reports, so a crash cannot lose or invent one. Every 2 seconds the publisher posts due events to `POST /v1/events` of atc-webhook-out, oldest first, with `Idempotency-Key: atc-notify:<event id>` (a random id stored with the event, so a restored database never repeats a key), so a retried push never fans out twice. A failed push backs off (1 s doubling to 10 min) and is retried up to 20 times, after which the event is marked dead; events behind it are not held up, so order is kept except around a failing event. Events are deleted `RETENTION_DAYS` after they were delivered or given up on. Without `WEBHOOK_OUT_URL` no event is written.

`/metrics`: `notify_outbox{state="pending"}` (waiting, including backoffs) and `notify_outbox{state="dead"}` (given up). Alert on `pending` growing: atc-webhook-out is unreachable or rejecting the key.

## Events that were given up on

```bash
curl -s "$NOTIFY/v1/outbox/dead?limit=50" -H "Authorization: Bearer $ADMIN_KEY"
```

```json
{ "items": [ { "seq": 812, "type": "message.sent", "data": { "id": "msg_…", "status": "sent", "…": "…" }, "attempts": 20,
  "lastError": "atc-webhook-out responded 503", "createdAt": "2026-12-13T10:00:01.200Z", "deadAt": "2026-12-13T11:47:12.000Z" } ], "nextCursor": null }
```

Fix the cause (`lastError`), then give them a new set of 20 attempts, by `seq` (at most 500) or all at once:

```bash
curl -s -X POST $NOTIFY/v1/outbox/dead/requeue -H "Authorization: Bearer $ADMIN_KEY" -H 'content-type: application/json' -d '{"seqs":[812]}'   # { "requeued": 1 }
curl -s -X POST $NOTIFY/v1/outbox/dead/requeue -H "Authorization: Bearer $ADMIN_KEY" -H 'content-type: application/json' -d '{"all":true}'     # { "requeued": 7 }
```

Both need an `admin` key, because the events name every sender's recipients. A `seq` that is not dead is skipped; sending both fields, or neither, is `400 VALIDATION_FAILED`. The idempotency key towards atc-webhook-out stays `atc-notify:<seq>`, so an event it had stored after all is not fanned out twice. The call is audited as `atc-notify.outbox.requeue`.

## Pitfalls

- A requeued event arrives after newer ones: a subscriber can see an old `message.failed` after the `message.sent` of a manual retry. Compare `updatedAt`, or read the message.

- At-least-once: a push that times out after atc-webhook-out stored the event is repeated, and atc-webhook-out deduplicates it by the idempotency key. Subscribers downstream still see each event once per subscription delivery semantics of atc-webhook-out.
- Shutdown waits for the push in flight (bounded by `WEBHOOK_OUT_TIMEOUT_MS`); this is part of PM2's `kill_timeout` derivation, see `docs/READINESS.md`.
- A `message.failed` for a retryable error only comes after the last attempt (`MAX_ATTEMPTS`), hours later with the default backoff; intermediate failures are visible on the message's `lastError`, not as events.
