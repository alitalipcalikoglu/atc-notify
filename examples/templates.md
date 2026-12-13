# Templates and their schemas

Callers send data, never HTML. Each template declares a JSON Schema for `data`; the service validates before queueing and escapes every value when rendering. Templates come from code (shipped with the service) or from the database (operator templates, managed over the API by an admin key); the list below shows both with `source: "code" | "db"`.

## List templates

```bash
curl -s $NOTIFY/v1/templates -H "Authorization: Bearer $KEY"
```

```json
{ "items": [
  { "name": "email-verification", "description": "Account activation link sent after sign-up.", "source": "code", "version": null, "overrides": false,
    "schema": { "type": "object", "required": ["appName", "verifyUrl", "expiresInMinutes"],
                "properties": { "locale": { "enum": ["tr", "en"], "default": "tr" }, "appName": {}, "name": {}, "verifyUrl": {}, "expiresInMinutes": {} } } },
  { "name": "password-reset", "…": "…" },
  { "name": "generic", "…": "…" },
  { "name": "order-shipped", "description": "Shipping confirmation", "source": "db", "version": 2, "overrides": false, "schema": { "…": "…" } } ], "nextCursor": null }
```

Use the schemas to build request validation in your own backend.

## Built-in templates

| Template | Required data | Optional |
|---|---|---|
| `email-verification` | `appName`, `verifyUrl`, `expiresInMinutes` | `name`, `locale` |
| `password-reset` | `appName`, `resetUrl`, `expiresInMinutes` | `name`, `requestIp`, `locale` |
| `generic` | `appName`, `subject`, `title`, `paragraphs[]` | `button { label, url }`, `footnote`, `locale` |

`generic` covers most transactional mail:

```json
{ "channel": "email", "template": "generic", "to": ["ali@example.com"],
  "data": { "locale": "en", "appName": "Shop", "subject": "Your order shipped", "title": "On its way",
            "paragraphs": ["Order 42 left our warehouse today.", "Tracking: TR123456789"],
            "button": { "label": "Track package", "url": "https://shop.example.com/orders/42" },
            "footnote": "Questions? Reply to this email." } }
```

## Validation failure

```json
{ "error": { "code": "VALIDATION_FAILED", "message": "data does not match template \"generic\"",
  "details": [ { "path": "/data/paragraphs", "message": "must NOT have fewer than 1 items", "params": { "limit": 1 } } ] } }
```

## Operator templates (no deploy)

An admin key creates a template over the API. Its strings carry `{{variable}}` placeholders (dot paths allowed) filled from `data`; the shared layout escapes every value, so a placeholder can never inject markup. `schema` is the JSON Schema `data` must satisfy; `sample` is example data the template must render with before it is saved, and what the console shows as a preview.

```bash
curl -s -X POST $NOTIFY/v1/templates -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' -d '{
  "name": "order-shipped",
  "description": "Shipping confirmation",
  "schema": { "type": "object", "additionalProperties": false, "required": ["orderId", "name", "trackingUrl"],
              "properties": { "locale": { "enum": ["tr", "en"] }, "orderId": { "type": "string" }, "name": { "type": "string" }, "trackingUrl": { "type": "string", "format": "uri" } } },
  "content": { "appName": "Shop", "subject": "Order {{orderId}} shipped", "title": "On its way, {{name}}",
               "paragraphs": ["Order {{orderId}} left our warehouse today."],
               "button": { "label": "Track package", "url": "{{trackingUrl}}" },
               "footnote": "Questions? Reply to this email." },
  "sample": { "orderId": "A-1042", "name": "Ali", "trackingUrl": "https://shop.example/track/A-1042" }
}'
```

`201` with `{ "template": { "name": "order-shipped", "source": "db", "version": 1, "overrides": false, "content": {…}, "sample": {…}, "createdBy": "key:ops", "createdAt": "…" } }`. From now on any key can send `{ "template": "order-shipped", "data": { "orderId": "A-2", "name": "Ayşe", "trackingUrl": "https://…" } }`; `data` is validated against the template's own schema.

What is checked before saving (`400 TEMPLATE_INVALID`, `details[].path` names the field):

| Problem | `path` |
|---|---|
| `schema` is not a JSON Schema Ajv can compile | `/schema` |
| `sample` does not satisfy `schema` | `/sample/<field>` |
| a `{{placeholder}}` is missing from `sample`, or is an object or array (only strings, numbers and booleans substitute) | `/sample/<placeholder>` |
| `subject`, `title` or `appName` renders empty | `/content/subject` … |
| `button.url` is not an absolute http(s) URL once filled (`javascript:`, `ftp:`, a relative path) | `/content/button/url` |

Changing a template publishes a new version; the fields you leave out are copied from the live one. Messages accepted from then on render the new version; older versions stay on record:

```bash
curl -s -X PATCH $NOTIFY/v1/templates/order-shipped -H "Authorization: Bearer $ADMIN_KEY" -H 'Content-Type: application/json' \
  -d '{ "content": { "appName": "Shop", "subject": "Shipped: {{orderId}}", "title": "On its way, {{name}}", "paragraphs": ["Order {{orderId}} left our warehouse."], "button": { "label": "Track", "url": "{{trackingUrl}}" } } }'
curl -s $NOTIFY/v1/templates/order-shipped -H "Authorization: Bearer $KEY"   # { "template": { "version": 2, … }, "versions": [ { "version": 2, … }, { "version": 1, … } ] }
curl -s -X DELETE $NOTIFY/v1/templates/order-shipped -H "Authorization: Bearer $ADMIN_KEY"   # 204, every version gone
```

Overriding a built-in: `POST /v1/templates` with the name of a code template (`generic`, `password-reset`, `email-verification`) replaces it for every caller, `overrides: true` in the listing. The override's `schema` now governs `data`, so copy the fields your callers already send (`appName`, `subject`, `title`, `paragraphs` for `generic`) or they get `400`. Deleting the override brings the code template back. Code templates cannot be patched or deleted (`404`).

Pitfalls: a template deleted while messages that name it are still queued fails those messages at send time (`unknown template`); cancel or re-point them first. Placeholders are plain text: a paragraph of `{{html}}` shows the tags, it does not render them. Locale: `data.locale` (`tr` default, `en`) picks the layout's fixed chrome only; write the content in one language or create one template per language (`order-shipped-en`).

## Adding a code template

Templates in code are deployed with the service; use them for mail whose wording must be reviewed with the code, or that needs logic a placeholder cannot express.

1. Create `src/templates/order-shipped.js`:

```js
import { EmailTemplate } from './template.js';

export class OrderShippedTemplate extends EmailTemplate {
  get name() { return 'order-shipped'; }
  get description() { return 'Shipping confirmation with tracking link.'; }
  get schema() {
    const c = EmailTemplate.common;
    return { type: 'object', additionalProperties: false, required: ['appName', 'orderId', 'trackingUrl'],
      properties: { locale: c.locale, appName: c.appName, orderId: c.shortText, trackingUrl: c.httpsUrl } };
  }
  subject(d) { return d.locale === 'en' ? `Order ${d.orderId} shipped` : `${d.orderId} numaralı sipariş kargoda`; }
  layout(d) {
    return { locale: d.locale, appName: d.appName, title: this.subject(d),
      paragraphs: [d.locale === 'en' ? 'Your package is on its way.' : 'Paketiniz yola çıktı.'],
      button: { label: d.locale === 'en' ? 'Track' : 'Takip et', url: d.trackingUrl } };
  }
}
```

2. Register it in `TemplateRegistry.withDefaults()` (`src/templates/registry.js`).
3. Add a render test to `test/templates.test.js`, run `npm test`, deploy.

`layout()` returns plain strings; `Layout` escapes them on output, so template code never touches HTML.
