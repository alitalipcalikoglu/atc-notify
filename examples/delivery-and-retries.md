# Retries, failures and backoff

## Lifecycle

```
queued ──claim──▶ processing ──ok──▶ sent
                      │
                      └──error──▶ queued (next attempt later)   or   failed (permanent / attempts exhausted)
```

## Transient vs. permanent

| Channel | Retried | Failed immediately |
|---|---|---|
| email | network errors, SMTP 4xx, 552, and any refusal of the login (`535`), greeting or sender | other SMTP 5xx about this message (bad mailbox, policy rejection) |

`lastError` keeps the reason, e.g. `mail server refused MAIL FROM: 421 4.7.0` (retried) or `1 of 1 recipients rejected (550 5.1.1)` (failed immediately). It has the code and enhanced status, not the server's text, which often repeats an address; look that up in the mail server's log by `X-Notify-Id`. A wrong SMTP password therefore holds the queue instead of failing it: repair `SMTP_URL`, restart, and the mail goes out.

## Several recipients

The server answers for each recipient. Whoever was accepted never gets the message again; a deferred one (4xx) is tried again alone; a refused one (5xx) is final. While someone is deferred the message is `queued`; in the end it is `sent` only if everyone was accepted, otherwise `failed`:

```json
{ "status": "failed", "lastError": "2 of 3 recipients rejected (550 5.1.1)",
  "rejected": [{ "field": "to", "email": "gone@example.com", "error": "550 5.1.1", "permanent": true },
               { "field": "bcc", "error": "550 5.1.1", "permanent": true }] }
```

Only a `to` is named. The message view and the events leave cc and bcc out, so a refused one is reported by its field.

Do not send such a message again as a new one: `POST /v1/messages/<id>/retry` goes only to the recipients in `rejected`.

## Order

Due messages with `"transactional": true` are sent before all others, so a password reset does not wait behind a newsletter. Everything else goes in the order it became due.

## Backoff

Delay after failed attempt *n* is between half and full of `min(BACKOFF_BASE_MS × 2^(n-1), BACKOFF_CAP_MS)`.

With defaults (`BACKOFF_BASE_MS=5000`, `BACKOFF_CAP_MS=3600000`, `MAX_ATTEMPTS=16`):

| Failed attempt | Delay window |
|---|---|
| 1 | 2.5 s – 5 s |
| 2 | 5 s – 10 s |
| 3 | 10 s – 20 s |
| 4 | 20 s – 40 s |
| 5 | 40 s – 80 s |
| 6 | 80 s – 160 s |
| 7 | 160 s – 320 s |
| 8 | 320 s – 640 s |
| 9 | 11 min – 21 min |
| 10 | 21 min – 43 min |
| 11 – 15 | 30 min – 60 min each |
| 16 | `failed` |

Together 3 to 6.5 hours: an SMTP outage of up to 3 hours is absorbed; longer needs a manual `retry`.

## Crash in the middle of a send

A message stays `processing` with `locked_until` set. A live worker renews that lock every `HEARTBEAT_MS`. If the process dies, the next pass of any worker after the lock ran out (`LOCK_TTL_MS`, default 30 s after the last renewal) returns the row to `queued`; a restart within that time does not shorten the wait. The worst case is one duplicate email for that message; SMTP cannot dedupe it, but the `Message-ID` and `X-Notify-Id` headers stay identical across retries, which lets many mail clients show it once and helps for any downstream pipeline that wants to.

## Tuning

| Setting | Effect |
|---|---|
| `WORKER_CONCURRENCY` | Parallel deliveries per pass (default 5). Raise for high volume, mind SMTP provider limits. |
| `WORKER_POLL_MS` | Idle poll interval (default 500 ms). |
| `RETENTION_DAYS` | Sent/failed rows are deleted after this (default 30). |
