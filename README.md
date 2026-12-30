# atc-notify

Queued, retried notification delivery over HTTP. Other services enqueue a message; `atc-notify` renders it, delivers it as email over SMTP and keeps a delivery record.

Runtime dependencies: `fastify`, `@fastify/rate-limit`, `nodemailer`. Storage is SQLite via `node:sqlite` (built into Node 22.13+, no native build). The folder is self-contained: copy it to any host with Node 22 and run.

## Run

```bash
cp .env.example .env        # fill in keys and SMTP
npm ci
npm run dev
```

Production with PM2 (reads `./.env` through Node's `--env-file`, so no dotenv package):

```bash
npm ci --omit=dev
pm2 start ecosystem.config.cjs
pm2 save && pm2 startup        # survive reboots
pm2 reload notify              # restart after a deploy: waits for the app's ready signal
```

`kill_timeout` is 120 s so in-flight deliveries (attachment fetch + SMTP), the outbox push to atc-webhook-out and the audit drain finish before PM2 escalates to SIGKILL (the derivation is in the ecosystem file and in `docs/READINESS.md`). Keep `instances: 1`: the delivery worker runs in-process and one SQLite file expects one writer.

Production with Docker:

```bash
docker build -t atc-notify .
docker run -p 3001:3001 -v atc-notify-data:/data --env-file .env atc-notify
```

Tests and type check:

```bash
npm test
npm run typecheck
```

## Boundaries

**Purpose:** fire-and-forget delivery of transactional notifications — templated email — on behalf of other services.

**Responsibilities:** template rendering; SMTP delivery with retry/backoff; idempotency-key dedup; per-message delivery status.

**Non-responsibilities:** notify does not deliver webhooks; outbound webhooks are the job of the `atc-webhook-out` service. Notify also does not manage recipient subscriptions or preferences — every send is caller-supplied, per message.

## Running on its own server

Callers reach the service over HTTPS with a bearer key. Two options:

- Reverse proxy (nginx, Caddy) terminates TLS and forwards to `PORT`. List the proxy in `TRUSTED_PROXIES` so rate limiting sees the real client address.
- Native TLS: set `TLS_CERT_PATH` and `TLS_KEY_PATH` (PEM). The service then listens with HTTPS directly, TLS 1.2 minimum.

Firewall the port to the hosts that call it. Give each calling service its own entry in `NOTIFY_API_KEYS` so keys can be rotated one at a time. Callers configure `NOTIFY_URL` and `NOTIFY_API_KEY` in their own environment.

## Examples

Scenario walkthroughs for every feature live in [examples/](examples/README.md).

## Configuration

All settings come from environment variables and are validated at startup; the process exits with a clear message on a bad value. See [.env.example](.env.example) for the full list and defaults.

`TRUSTED_PROXIES` (default empty) lists the reverse proxies whose `X-Forwarded-*` headers count: addresses and CIDR ranges, IPv4 and IPv6, comma separated, no host names. From a listed peer the client is the first address in `X-Forwarded-For`, from the right, that is not listed; the forwarding headers of any other peer are ignored and its socket address counts, so the service may be reachable directly and through a proxy. Behind atc-gateway list the address the gateway connects from (`127.0.0.1,::1` on one host, the container's fixed address in a Compose network), nothing in front of it, and never a range clients connect from. An unusable entry, or a leftover `TRUST_PROXY` or `TRUST_PROXY_HOPS`, stops the start.

Required: `NOTIFY_API_KEYS`, `SMTP_URL`, `SMTP_FROM`.

- `NOTIFY_API_KEYS` is `id:secret[:role],…`. Each secret must be at least 32 characters. The id scopes messages: a caller only sees messages it created, except an `admin` key, which sees every key's. Roles (the platform scheme): `readwrite` (default), `read` (cannot send or retry), `write` (sends and retries, cannot list or fetch), `admin`. A key without the role gets `403 FORBIDDEN` before the body is validated. See [examples/keys-and-roles.md](examples/keys-and-roles.md).
- `SMTP_URL` is a nodemailer connection URL such as `smtps://user:pass@host:465`. `json:` logs mails instead of sending (development). Port 465 means TLS from the start (`?secure=false` for a server that expects plain text there). The URL takes SMTP, TLS, pool, proxy and logging options only, and `false`, `no`, `off` and `0` are read as false: `?tls.rejectUnauthorized=false` really turns certificate checking off. Percent-encode `/`, `?` and `#` in the password.
- `SMTP_FROM` is one address, `user@host` or `Name <user@host>`; anything else stops the start.
- `TLS_CERT_PATH` / `TLS_KEY_PATH` enable native HTTPS; both or neither.
- `AUDIT_DRAIN_MS` (default `5000`; `30s` and the other duration forms are accepted) is the shutdown budget for delivering the audit backlog. The force-exit budget is the delivery worst case (30 000 attachment fetch + 50 000 SMTP) + `WEBHOOK_OUT_TIMEOUT_MS` (when delivery events are on) + `AUDIT_DRAIN_MS` + 10 000 = 105 000 ms with the defaults; PM2's `kill_timeout` (120 000) must stay above it, see [docs/READINESS.md](docs/READINESS.md).
- `MAX_SCHEDULE_DAYS` (default `30`): how far ahead a message's `sendAt` may lie.
- `MEDIA_URL` + `MEDIA_API_KEY` (both or neither): atc-media, where `attachments[].mediaId` files are fetched from at send time with `MEDIA_TIMEOUT_MS` (default `10000`) per request; without them a message with attachments is refused (`400 ATTACHMENTS_UNAVAILABLE`). Give notify its own non-admin atc-media key and upload the files meant for mailing with that key: notify reads every attachment with this one key, so whatever the key can see, any `readwrite` or `admin` caller can mail out (`403 FORBIDDEN` for `read` and `write` keys). Never an `admin` key of atc-media. `MAX_ATTACHMENT_BYTES` (default 10 MiB) caps a message's attachments together; `ATTACHMENT_MIME_TYPES` (comma list) replaces the default allowed types (PDF, PNG, JPEG, GIF, WebP, text, CSV, ZIP, DOCX, XLSX).
- `WEBHOOK_OUT_URL` + `WEBHOOK_OUT_API_KEY` (both or neither; a `publish` key of atc-webhook-out): delivery status events `message.sent|failed|cancelled|bounced` are written to an outbox with the state change and pushed to atc-webhook-out every 2 s by the process that runs the worker, `WEBHOOK_OUT_TIMEOUT_MS` (default `10000`) per push. Without them no event is written. See [examples/delivery-events.md](examples/delivery-events.md).
- https only for every outbound URL (`MEDIA_URL`, `WEBHOOK_OUT_URL`, `AUDIT_URL`, `PUBLIC_BASE_URL`); `ALLOW_INSECURE_URLS=true` allows http for a local install.

## API

Every `/v1` and `/metrics` request needs `Authorization: Bearer <secret>`. Errors are JSON: `{ "error": { "code", "message", "details?" } }`. Error codes: `VALIDATION_FAILED`, `INVALID_CURSOR`, `UNSUBSCRIBE_UNAVAILABLE`, `ATTACHMENTS_UNAVAILABLE`, `TEMPLATE_INVALID` (400); `UNAUTHORIZED`, `INVALID_SIGNATURE` (401); `FORBIDDEN` (403); `NOT_FOUND` (404); `NOT_RETRYABLE`, `NOT_CANCELLABLE`, `TEMPLATE_EXISTS`, `IDEMPOTENCY_MISMATCH`, `IDEMPOTENCY_IN_PROGRESS` (409); `RECIPIENTS_SUPPRESSED` (422); `RATE_LIMITED`, `QUOTA_EXCEEDED` (429). Full contract: [openapi.yaml](openapi.yaml).

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | Liveness. No auth. |
| GET | `/ready` | Readiness: database and SMTP reachable (cached 30 s). No auth. |
| GET | `/v1/info` | Service identity: version, API version, real capabilities, schema version, service-core version. No auth. |
| POST | `/v1/messages` | Enqueue. `202` with the message, or `200` on an idempotent replay. `transactional: true` (readwrite/admin keys) marks account mail that unsubscribed or complaining addresses still receive. `sendAt` schedules for later; `attachments[]` (readwrite/admin keys) names atc-media files. |
| GET | `/v1/messages` | List own messages (every key's for an `admin` key), newest first. Query: `status`, `template`, `to` (first recipient), `from` / `to_date` (created between), `limit` (1-100), `cursor`. |
| GET | `/v1/messages/:id` | Delivery status. |
| DELETE | `/v1/messages/:id` | Cancel a `scheduled` or `queued` message. `409 NOT_CANCELLABLE` for other states. |
| POST | `/v1/messages/:id/retry` | Re-queue a `failed` message for the recipients that have not got it. Counts against the send quotas (`429 QUOTA_EXCEEDED`). `409` for other states. |
| POST | `/v1/messages/retry` | Bulk retry `{ status: "failed", template?, since?, limit? }` (max 500), oldest failure first; stops at the first quota hit (`stoppedByQuota`). |
| GET | `/v1/templates` | Every template with its JSON Schema: code templates and operator templates (`source`, `version`, `overrides`). |
| GET | `/v1/templates/:name` | One template; an operator template with `content`, `sample` and its version history. |
| POST / PATCH / DELETE | `/v1/templates[/:name]` | Admin key. Create an operator template, publish a new version, delete every version. Validated by rendering with `sample` (`400 TEMPLATE_INVALID`). |
| GET / POST | `/v1/suppressions` | Admin key. List (`q`, `limit`, `cursor`, totals per reason) or add `{ email, reason?, note? }`. |
| GET / DELETE | `/v1/suppressions/:email` | Admin key. Look up; allow mail again. |
| POST | `/v1/suppressions/events` | Admin key. Bounce and complaint reports `{ events: [{ type, email, permanent?, detail? }] }`. |
| GET | `/v1/outbox/dead` | Admin key. Delivery events that used up their 20 attempts, newest first (`limit`, `cursor`). |
| POST | `/v1/outbox/dead/requeue` | Admin key. `{ seqs }` or `{ all: true }`: give dead events a new set of attempts. |
| POST | `/v1/hooks/bounces` | Same reports from a provider or relay, signed with `BOUNCE_WEBHOOK_SECRET` (`X-Notify-Signature`). No API key. Give each event the provider's `id`: a repeated id is ignored, so provider retries do not count twice. |
| GET / POST | `/v1/unsubscribe/:token` | One-click unsubscribe link (RFC 8058). GET shows a form, POST suppresses. No API key. |
| GET | `/metrics` | Prometheus text: messages by status, oldest queued age, suppressions by reason, uptime. |

### Email

```json
{
  "channel": "email",
  "template": "email-verification",
  "to": ["ali@example.com"],
  "cc": [], "bcc": [], "replyTo": "support@example.com",
  "data": { "appName": "Shop", "verifyUrl": "https://shop.example/v?t=…", "expiresInMinutes": 30, "name": "Ali", "locale": "tr" }
}
```

`data` is validated against the template's schema before the message is queued; a mismatch returns `400` with the failing path. Callers never send HTML. Templates come from two places:

- Code templates ship with the service (`src/templates/`): `email-verification`, `password-reset`, `generic`. All support `locale: "tr" | "en"` (default `tr`). Adding one: subclass `EmailTemplate` in `src/templates/<name>.js` (override `name`, `description`, `schema`, `subject()`, `layout()`) and add an instance in `TemplateRegistry.withDefaults()`.
- Operator templates live in the database (`POST /v1/templates`, admin key): a `content` of `appName`, `subject`, `title`, `paragraphs[]`, optional `button` and `footnote`, with `{{variable}}` placeholders filled from `data` (dot paths allowed), a JSON `schema` for `data` and a `sample` the template must render with before it is saved. Every change is a new version; an operator template with the name of a code template overrides it without a deploy. See [examples/templates.md](examples/templates.md).

`layout()` returns plain strings and placeholders are plain substitutions; `Layout` escapes every value on output, so neither kind of template can inject markup.

### Message lifecycle

`scheduled` → `queued` → `processing` → `sent` | `failed`; `scheduled` and `queued` → `cancelled` on `DELETE`.

- `sendAt` in the future makes the message `scheduled`; the worker claims it when the time comes (at most `MAX_SCHEDULE_DAYS` ahead). A past `sendAt` is sent at once.
- `DELETE /v1/messages/:id` cancels a message the worker has not taken yet; a `processing` message is already with the SMTP server and cannot be stopped.
- `attachments` are fetched from atc-media right before the SMTP conversation, all of them within 30 s and `MAX_ATTACHMENT_BYTES` together; a missing, deleted, disallowed or oversized file fails the message for good (`lastError` starts with `ATTACHMENT_UNAVAILABLE`).

- A rolling pool keeps up to `WORKER_CONCURRENCY` messages in flight at any time — a slot freed by one finishing send is refilled immediately, not held idle until a whole claimed batch finishes (Stage 6 fix: was previously `Promise.all` over a fixed batch, so one slow send idled the rest of the pool).
- Failures retry with exponential backoff and jitter (`BACKOFF_BASE_MS` doubling up to `BACKOFF_CAP_MS`) until `MAX_ATTEMPTS`: with the defaults (5 s, 1 h, 16 attempts) for 3 to 6.5 hours.
- Permanent failures stop immediately: SMTP 5xx replies to `RCPT TO` or `DATA` other than 552. A 5xx to the login, the greeting or the sender is about the account, not the message, and is retried.
- Recipients are settled one by one. Those the server accepted never get the message again; deferred ones (4xx) are retried alone; the message is `sent` only when every recipient was accepted, otherwise it ends `failed` with the refused ones in `rejected`: the address for a `to`, only the field for a cc or bcc, which neither the message view nor the events show.
- `lastError`, events and logs carry the SMTP command, code and enhanced status, never the server's text, which tends to repeat the address. The request log names the route (`/v1/suppressions/:email`), never the URL: no query, address or unsubscribe token.
- Messages with `transactional: true` are claimed before all other due mail.
- Every attempt carries the same `Message-ID`, `<message id@domain of SMTP_FROM>`.
- A message claimed longer than `LOCK_TTL_MS` without a heartbeat (crash, or an event-loop stall long enough to miss every renewal) is reclaimed as a failed attempt — costs an attempt and follows the normal backoff/exhaustion schedule, same as any other failure (Stage 6: previously a free reset with no attempt cost). A heartbeat renews the lock every `HEARTBEAT_MS` while a send is genuinely still in flight, so an ordinary slow send never loses its lock on its own.
- `sent`, `failed` and `cancelled` rows are deleted after `RETENTION_DAYS`; so are outbox events that long after they were delivered or given up on.
- The `Idempotency-Key` header is unique per API key for as long as the message row lives; a repeat with the SAME channel and payload returns the original message (`200`, `Idempotent-Replayed: true`) instead of sending twice. A repeat with a DIFFERENT channel, payload or `sendAt` is a `409 IDEMPOTENCY_MISMATCH` — the key identifies one logical send, not a slot to overwrite. Other POSTs (retry, suppressions) take the same header with the platform's 24 h replay window.
- Ids: messages are `msg_<time><random>`, the platform's one id format; every list answers `{ items, nextCursor }`.

## Code layout

Class-based; dependencies are injected through constructors, `src/application.js` is the composition root.

| Class | File | Role |
|---|---|---|
| `Application` | `src/application.js` | Wires everything, owns startup and graceful shutdown |
| `Config` | `src/config.js` | Validated environment (`Config.fromEnv()`) |
| `Database` | `src/db.js` | SQLite connection + migrations |
| `Queue`, `Backoff` | `src/queue.js` | Persistent delivery queue, claim/ack/retry SQL |
| `NotifyApi`, `MessageView` | `src/app.js` | Fastify routes, schemas, error mapping |
| `ApiKeyAuth` | `src/auth.js` | Bearer key hook |
| `Worker` | `src/worker.js` | Delivery loop and maintenance |
| `Channel` → `EmailChannel` | `src/channels/` | Outbound SMTP delivery, attachment fetching, retry classification |
| `EmailTemplate` → concrete templates, `DbTemplate`, `Layout`, `TemplateRegistry`, `TemplateStore` | `src/templates/` | Escaped rendering, schema per template, operator templates with versions |
| `Outbox`, `WebhookOutClient` | `@atc-web/atc-service-core` | Delivery status events, at-least-once push to atc-webhook-out, dead events |
| `MediaClient`, `AttachmentError` | `src/net/media-client.js` | Attachment bytes from atc-media with size and type checks |
| `Html` | `src/html.js` | Static escaping helpers |

## Security notes

- **At-least-once delivery, not exactly-once.** If the SMTP server accepts a message but this process dies before the message's local `sent` state commits, the message is retried and the same email can reach the same inbox twice. SMTP gives no server-side dedup mechanism to attach to, so this service cannot prevent it on its own. `X-Notify-Id` (the message's own id, identical across every retry) is included in the mail headers for a downstream mail-processing pipeline that chooses to read it, but nothing in the SMTP protocol itself dedupes on it. (The `Idempotency-Key` header, above, is a separate, caller-facing concept: it dedupes repeat `POST /v1/messages` calls before a message is ever queued.)
- API secrets are compared in constant time; every configured key is checked so timing does not reveal which one matched.
- Rate limit per API key (`RATE_LIMIT_MAX` per minute) and send quotas that bound a stolen key: `DAILY_SEND_LIMIT` (recipients per key per UTC day, `KEY_DAILY_LIMIT=id=n` per key) and `RECIPIENT_HOURLY_LIMIT` (mails per address per hour, default 20); `429 QUOTA_EXCEEDED` with `Retry-After`.
- Suppression list: hard bounces and complaints suppress an address at once, soft bounces after `SOFT_BOUNCE_LIMIT` with at most `SOFT_BOUNCE_WINDOW_DAYS` between them; a weaker report never replaces a stronger entry; unsubscribes and manual entries too. Suppressed addresses are removed at acceptance (`422 RECIPIENTS_SUPPRESSED` when no `to` is left) and again right before sending. Transactional mail (`transactional: true`: password resets, verification, MFA and new-device notices from atc-auth, the console's sends) bypasses `unsubscribe` and `complaint` entries so an account never becomes unreachable, but still never goes to a bounced or operator-suppressed address; only `readwrite` and `admin` keys may set the flag. The bounce hook is HMAC-signed with a five-minute window; unsubscribe tokens are HMACs of the address, and a GET never unsubscribes (link scanners).
- Template data is escaped on output; button URLs must be `http(s)`; subjects are collapsed to one line to prevent header injection. Operator templates are plain substitutions into the same layout and are rendered with their sample before they are saved, so a template that drops its button URL or renders an empty subject is refused.
- Attachments are fetched only through `MEDIA_URL` (never a caller-supplied URL), only for files whose record passes the MIME allow list and the byte budget, with redirects refused and a 30 s bound on the whole phase. Delivery events never carry template `data`.
- Request bodies are capped at `BODY_LIMIT` bytes; unknown fields are rejected.
- Template `data` is never returned by the API (it may contain personal data). Logs name the route, not the URL, and leave out headers, e-mail addresses and the query of URLs in error texts.
- Container runs as the unprivileged `node` user.

## Out of scope by design

- SMS and push channels: these need a provider account; add a channel module next to `src/channels/` when one is chosen.
- Attachments from anywhere but atc-media: a caller uploads the file to atc-media first and names its id; notify never accepts bytes or URLs.
- Provider-specific bounce formats (SES/SNS, SendGrid, Postmark, …): the hook takes one neutral format; translate in a small relay or post through `POST /v1/suppressions/events`.
- True multi-host distribution: every process (API or worker, however many) must reach the same `DB_PATH` file on one host — there is no network-shared queue. Move to a server database if you need horizontal scaling across hosts.

## Audit events

With `AUDIT_URL` and `AUDIT_API_KEY` set, every completed write request is forwarded to the audit service as one event (`success`, or `denied` on 403) with the calling key as actor, the affected entity as target, client IP, user agent and request id. Events are buffered and sent in batches; the audit service being down never fails a request. Actions: see [examples/audit-events.md](examples/audit-events.md).

## API/worker runtime split

`src/index.js` (default) runs both the HTTP API and the worker loop in one process — nothing about
existing single-process deployments changes. Two more entry points exist for a split deployment:
`src/api-main.js` (HTTP only, never claims a message) and `src/worker-main.js` (worker only, no
HTTP listener at all — PM2's own process state is the liveness signal). All three share the same
`Config`, the same database, the same migrations. `npm run api` / `npm run worker` run them
directly; `ecosystem.config.cjs` has the split apps ready to uncomment. `/ready` and `/metrics` were
already DB-backed before this split (never read an in-process `Worker` field); a new
`worker_heartbeat` table adds the one signal that wasn't already there — is a worker alive at all.

## Lease ownership and scaling model

**Scaling class: B — single-node stateful, but "single-node" now means one HOST, not one
PROCESS.** (See `atc-stack/docs/READINESS_TEMPLATE.md` for the class definitions.)

Every claimed batch of messages gets a fencing token (`owner_token`) and a lease (`locked_until`,
the same column this service always had, now fencing-checked on write too). A worker renews the
lease every `HEARTBEAT_MS` while a send is in flight (`LOCK_TTL_MS`, default 30s; `HEARTBEAT_MS`,
default 10s — must be well under `LOCK_TTL_MS`), so a send taking longer than `LOCK_TTL_MS` never
loses its lock on its own. If a worker crashes or hangs long enough that its lock genuinely
expires, another worker (or the same one, restarted) reclaims the message as a failed attempt —
following the normal backoff/exhaustion schedule, which now costs an attempt (before Stage 6, a
reclaimed lock was reset for free, with no attempt cost) — and the fencing token means the original
worker cannot overwrite that outcome if it later finishes the send it no longer owns.

This makes **multiple worker processes against the same `DB_PATH` a supported topology**: the
commented-out split `atc-notify-worker` app in `ecosystem.config.cjs` can run with `instances` > 1.
Claiming is atomic across processes (one `UPDATE ... RETURNING` statement), proven with real
cross-connection concurrency in `test/lease-concurrency.test.js`. Still one host, one SQLite file —
not a distributed queue; horizontal scaling across hosts still means moving to a server database.
See [docs/READINESS.md](docs/READINESS.md) for the full contract.

## Observability

`atc-notify` accepts and logs whatever `X-Request-Id` a caller sends (generating one when absent) and
also parses an inbound `traceparent` via `@atc-web/atc-service-core`'s `registerRequestContext`,
trust-gated on `TRUSTED_PROXIES` (same boundary as `X-Forwarded-*`): trusted, the caller's trace-id is
continued with a fresh span-id; untrusted or malformed, a fresh trace is started. Both
`traceId`/`spanId` are logged on every request line — see the platform's
[OBSERVABILITY.md](../atc-stack/docs/OBSERVABILITY.md). Outbound SMTP sends carry
`X-Notify-Id` but no request-id or trace header. See
[docs/READINESS.md](docs/READINESS.md) for the full contract.

`notify_outbox{state="pending|dead"}` counts delivery events waiting for atc-webhook-out and events given up on after 20 attempts; a growing `pending` means atc-webhook-out is unreachable, `dead` above 0 means events wait for `POST /v1/outbox/dead/requeue`.

Audit forwarding is observable too: `audit_forward_enabled`, `audit_forward_events_total{result="recorded|sent|dropped|failed"}`, `audit_forward_pending` and `audit_forward_refused_status` (the HTTP status with which the audit service currently refuses this one, for example 401 for a wrong key; 0 = none). A rising `dropped`, a `pending` that does not drain or a non-zero `refused_status` means audit events are being lost or delayed; alert on it.

## Backup / restore

The only state to protect is the SQLite file at `DB_PATH` (WAL mode, so its `-wal`/`-shm`
companions matter too). Use `stack backup`/`stack restore` from the workspace root (see
`atc-stack/docs/UPGRADE.md`) to snapshot and restore this consistently alongside the rest of the stack.
On every start, before applying a pending migration to an existing database, the service itself
also snapshots the file to `DB_PATH.pre-v<N>-<timestamp>` (directory overridable with
`DB_BACKUP_DIR`) — a manual last resort if `stack restore` is unavailable.

**Rollback limitations:** none of the migrations are reversible; to roll back, restore the
pre-migration copy (or a `stack backup` snapshot taken before the upgrade) and run the previous
version of this service against it. See [docs/READINESS.md](docs/READINESS.md) for the full
contract.

## License

MIT, see [LICENSE](LICENSE).
