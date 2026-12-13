# Schedule and cancel

A message can be queued now and sent later: `sendAt` (ISO 8601) in the future makes it `scheduled`, and the worker claims it when the time comes. Until then it can be cancelled.

## Schedule

```bash
curl -s -X POST $NOTIFY/v1/messages -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{
  "channel": "email", "template": "generic", "to": ["ali@example.com"],
  "sendAt": "2026-12-15T08:00:00Z",
  "data": { "appName": "Shop", "subject": "Sale starts today", "title": "Doors open at 10", "paragraphs": ["Members get in first."] }
}'
```

```json
{ "id": "msg_…", "status": "scheduled", "sendAt": "2026-12-15T08:00:00.000Z", "nextAttemptAt": "2026-12-15T08:00:00.000Z", "attempts": 0, "…": "…" }
```

- `sendAt` may lie at most `MAX_SCHEDULE_DAYS` ahead (default 30); further is `400 VALIDATION_FAILED` with `details[0].path = "/sendAt"`.
- A `sendAt` in the past is accepted and sent at once (`status: "queued"`, `sendAt: null`), so a clock skew between caller and service never loses a message.
- Scheduled messages count against the send quotas when they are accepted, not when they go out: a key with `DAILY_SEND_LIMIT` cannot pre-schedule more than its daily budget.
- Suppressions are applied twice: at acceptance and again right before sending, so an address that unsubscribes in between is dropped.
- Templates are rendered at send time: a scheduled message uses the template version live when it goes out, not the one live when it was accepted.
- `Idempotency-Key` works as for immediate sends; a replay returns the scheduled row.

List what is waiting: `GET /v1/messages?status=scheduled`. The `scheduled` count is in `/metrics` as `notify_messages{status="scheduled"}` and is not part of `notify_oldest_queued_age_seconds` (those messages are waiting on purpose).

## Cancel

```bash
curl -s -X DELETE $NOTIFY/v1/messages/msg_… -H "Authorization: Bearer $KEY"
```

```json
{ "id": "msg_…", "status": "cancelled", "nextAttemptAt": null, "…": "…" }
```

Works while the message is `scheduled` or `queued` (including a failed-and-retrying message between attempts). Once the worker has claimed it (`processing`) the SMTP conversation may already be under way, so cancelling answers `409 NOT_CANCELLABLE`; the same for `sent`, `failed` and `cancelled`. A cancelled message cannot be retried, stays listed for `RETENTION_DAYS`, and produces a `message.cancelled` delivery event when events are on. Needs a key with the `write` grant and is scoped like every other message route: another key's message is `404`.

## Pitfalls

- Scheduling is per message, not a campaign object: to pull a whole campaign, list `status=scheduled&template=<name>` and cancel each id. The console does this from the messages page.
- The worker-only process must be running at `sendAt`; a scheduled message is simply due work, nothing wakes a stopped worker.
- `sendAt` is stored in UTC; send it with a zone (`Z` or `+03:00`), a bare local time is read as UTC.
