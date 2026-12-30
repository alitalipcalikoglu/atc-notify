# Track, list and retry messages

## One message

```bash
curl -s $NOTIFY/v1/messages/<id> -H "Authorization: Bearer $KEY"
```

`404 NOT_FOUND` if the id does not exist or belongs to another API key. Template `data` is never returned (it may contain personal information).

Fields that change over time:

| Field | Meaning |
|---|---|
| `status` | `queued` → `processing` → `sent` or `failed` |
| `attempts` | Failed attempts so far |
| `nextAttemptAt` | When the worker will try again (only while `queued`) |
| `lastError` | Last failure message, e.g. `mail server refused MAIL FROM: 421 4.7.0` |
| `providerId` | The mail's Message-ID, `<message id@sender domain>`, the same on every attempt |
| `rejected` | Recipients the mail server refused or deferred: `[{ field, email, error, permanent }]`, `email` only for `to`; empty once `sent` |
| `sentAt` | Delivery time |

## List

Newest first, cursor paging, filters combine with AND:

| Query | Matches |
|---|---|
| `status` | `scheduled`, `queued`, `processing`, `sent`, `failed`, `cancelled` |
| `template` | Template name |
| `to` | The first `to` address, case-insensitive (indexed; cc/bcc and further recipients are not matched) |
| `from`, `to_date` | Created at or after `from`, before `to_date` (ISO 8601) |

```bash
curl -s "$NOTIFY/v1/messages?status=failed&limit=50" -H "Authorization: Bearer $KEY"
curl -s "$NOTIFY/v1/messages?template=password-reset&to=ali@example.com" -H "Authorization: Bearer $KEY"
curl -s "$NOTIFY/v1/messages?from=2026-12-01T00:00:00Z&to_date=2026-12-02T00:00:00Z" -H "Authorization: Bearer $KEY"
```

```json
{ "items": [ { "id": "…", "status": "failed", "lastError": "1 of 1 recipients rejected (550 5.1.1)", "...": "…" } ],
  "nextCursor": "eyJhdCI6MTc1ODAwMDAwMDAwMCwiaWQiOiJtc2df…" }
```

Next page:

```bash
curl -s "$NOTIFY/v1/messages?status=failed&limit=50&cursor=eyJhdCI6MTc1ODAwMDAwMDAwMCwiaWQiOiJtc2df…" -H "Authorization: Bearer $KEY"
```

`nextCursor` is `null` on the last page. The cursor is opaque: pass it back unchanged. Anything else (edited or truncated) returns `400 INVALID_CURSOR`. `limit` is 1..100, default 20.

## Retry a failed message

After fixing the cause (partner endpoint back up, DNS corrected):

```bash
curl -s -X POST $NOTIFY/v1/messages/<id>/retry -H "Authorization: Bearer $KEY"
```

`200` with the message back in `queued`, `attempts` reset to 0. Only `failed` messages can be retried: anything else answers `409 NOT_RETRYABLE` with the current status in the message. The mail goes to the recipients that have not got it, and those count against the send quotas again: `429 QUOTA_EXCEEDED` leaves the message `failed`.

## Retry many failed messages at once

After an SMTP outage, re-queue every failure since it began, optionally one template only, at most 500 per call (default 100):

```bash
curl -s -X POST $NOTIFY/v1/messages/retry -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -d '{ "status": "failed", "since": "2026-12-13T08:00:00Z", "template": "order-shipped", "limit": 200 }'
```

```json
{ "retried": 143, "stoppedByQuota": false }
```

Oldest failure first. As with a single retry, each message is counted against the send quotas again: the first message that would break `DAILY_SEND_LIMIT` or `RECIPIENT_HOURLY_LIMIT` stops the run with `stoppedByQuota: true` and the rest stay `failed`; call again when the quota window has moved. `retried: 0` with `stoppedByQuota: false` means nothing matched. An `admin` key retries every key's messages; other keys only their own. Pitfall: a message that failed because of a bad address or a missing attachment fails again on retry; filter with `template` and `since` so a retry round does not re-send known-bad messages.

## Cancel a message

A `scheduled` or `queued` message can be taken out before the worker picks it up:

```bash
curl -s -X DELETE $NOTIFY/v1/messages/<id> -H "Authorization: Bearer $KEY"
```

`200` with `status: "cancelled"`. A message that is `processing` is already with the SMTP server and answers `409 NOT_CANCELLABLE`, as do `sent`, `failed` and `cancelled` ones. Cancelled rows are kept for `RETENTION_DAYS` like finished ones and cannot be retried. See [scheduling.md](scheduling.md) for the typical use: a scheduled campaign mail pulled before it goes out.

## Watching the queue drain

```bash
watch -n1 'curl -s $NOTIFY/metrics -H "Authorization: Bearer $KEY" | grep -E "notify_(messages|oldest)"'
```

`notify_oldest_queued_age_seconds` growing means deliveries are stuck; check `lastError` on the oldest queued items.
