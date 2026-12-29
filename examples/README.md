# notify examples

Scenario-driven walkthroughs of every feature. All requests need `Authorization: Bearer <secret>` from `NOTIFY_API_KEYS` unless noted. Base URL below is `http://localhost:3001`.

| Example | Shows |
|---|---|
| [Send an email](send-email.md) | Queue a templated email, poll its delivery status |
| [Idempotent sends](idempotency.md) | `Idempotency-Key` so retries never send twice |
| [Track, list and retry messages](message-status-and-retry.md) | `GET /v1/messages` with filters (`status`, `template`, `to`, `from`/`to_date`), cursor paging, `lastError`, retry of one or many failed messages, cancel |
| [Schedule and cancel](scheduling.md) | `sendAt`, the `scheduled` state, `MAX_SCHEDULE_DAYS`, pulling a message before it goes out |
| [Attachments](attachments.md) | Files from atc-media by id, size and type limits, `ATTACHMENT_UNAVAILABLE` |
| [Templates and their schemas](templates.md) | Listing templates, validation errors, operator templates with versions and overrides, adding a code template |
| [Delivery events](delivery-events.md) | `message.sent|failed|cancelled|bounced` to atc-webhook-out, the outbox, ordering and retries, listing and requeueing dead events |
| [Retries, failures and backoff](delivery-and-retries.md) | What counts as permanent vs. transient, backoff timing, crash recovery |
| [Suppressions, bounces and unsubscribes](suppressions.md) | Suppression list, bounce/complaint reports, the signed hook, one-click unsubscribe links |
| [Send quotas](quotas.md) | Per-key daily and per-recipient hourly limits, `429 QUOTA_EXCEEDED` |
| [API keys and roles](keys-and-roles.md) | read, readwrite and admin keys; seeing every sender's messages |
| [Operations](operations.md) | Health, readiness, metrics, environment, PM2 and Docker |
| [Audit events](audit-events.md) | Which write actions are forwarded to the audit service, event shape, configuration |

Set up once for the examples:

```bash
export NOTIFY=http://localhost:3001
export KEY=<your secret from NOTIFY_API_KEYS>
```
