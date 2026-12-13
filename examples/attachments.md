# Attachments

A message can carry files that live in atc-media. The caller uploads the file there first and names its id; notify fetches the bytes right before the SMTP conversation. Notify never accepts raw bytes or URLs.

## Setup

On the notify host (the process that runs the worker):

```
MEDIA_URL=https://media.internal:3002
MEDIA_API_KEY=<notify's own non-admin atc-media key>
MAX_ATTACHMENT_BYTES=10485760
ATTACHMENT_MIME_TYPES=            # empty = the default list below
```

atc-media scopes files by the key that uploaded them: upload the files meant for mailing with notify's own `MEDIA_API_KEY`. Notify reads every attachment with that one key, so whatever it can see, any `readwrite` or `admin` caller can mail out; `read` and `write` keys get `403 FORBIDDEN` on `attachments`, and the media key must never be an `admin` key. Default allowed types: `application/pdf`, `image/png`, `image/jpeg`, `image/gif`, `image/webp`, `text/plain`, `text/csv`, `application/zip`, DOCX and XLSX. `GET /v1/info` lists `attachments` among the capabilities when the peer is configured.

## Send

```bash
curl -s -X POST $NOTIFY/v1/messages -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' -d '{
  "channel": "email", "template": "generic", "to": ["ali@example.com"],
  "attachments": [ { "mediaId": "fil_mx8k2a1f0b3c4d5e6f7a8b9c" }, { "mediaId": "fil_mx8k2b7e1c2d3e4f5a6b7c8d", "filename": "invoice-1042.pdf" } ],
  "data": { "appName": "Shop", "subject": "Your invoice", "title": "Invoice 1042", "paragraphs": ["The PDF is attached."] }
}'
```

`202`; the message view echoes `attachments` (ids and the optional `filename`). Up to 5 files per message. `filename` defaults to the file's name in atc-media and may not contain path separators.

At send time the worker, for each file in order: reads the record (`GET /v1/files/:id`, type and size checked against the allow list and the budget left for this message), asks for a fresh signed URL and downloads the bytes through `MEDIA_URL`, counting them against `MAX_ATTACHMENT_BYTES` as they arrive. The whole phase is bounded by 30 s however many files there are. The mail then goes out with the files attached (`Content-Type` from atc-media's sniffed type).

## Failures

Any problem with an attachment fails the message for good, never retried, with `lastError` starting with `ATTACHMENT_UNAVAILABLE`:

| `lastError` | Cause |
|---|---|
| `… media file fil_… not found` | Unknown id, or the file was uploaded with another media key |
| `… is deleted` | Soft-deleted in atc-media |
| `… has type application/x-msdownload, which is not an allowed attachment type` | Not in `ATTACHMENT_MIME_TYPES` |
| `… exceed the N-byte budget left for this message` | Record says the file is larger than what is left of `MAX_ATTACHMENT_BYTES` |
| `… larger than its record says` | The download exceeded the budget (the record was wrong) |
| `… atc-media unreachable` | Network error or timeout talking to atc-media |

Fix the cause (upload the right file, raise the limit) and send a new message; retrying the same one fetches the same file. Without `MEDIA_URL`, a body with `attachments` is refused at once with `400 ATTACHMENTS_UNAVAILABLE`.

## Pitfalls

- Attachments are fetched at send time, not at acceptance: a file deleted from atc-media between the two fails the message. Keep invoice files for as long as a message may be scheduled.
- The budget is per message, all files together; `MAX_ATTACHMENT_BYTES` of 10 MiB fits most mail servers' limits (often 10 to 25 MiB after base64 growth of about a third).
- Images are attached, not inlined; the templates do not reference attachments.
