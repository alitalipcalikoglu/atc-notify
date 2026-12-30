import { Html } from '../html.js';
import { EmailTemplate } from './template.js';

/** @typedef {import('../types.js').TemplateRow} TemplateRow */
/** @typedef {import('../types.js').TemplateContent} TemplateContent */
/** @typedef {import('./template.js').LayoutInput} LayoutInput */
/** @typedef {{ locale: 'tr'|'en' } & Record<string, unknown>} Data */

/**
 * An operator template loaded from a `templates` row. Its strings carry `{{variable}}`
 * placeholders that are filled from `data` (dot paths allowed: `{{order.total}}`); the shared
 * `Layout` escapes every value on output, so a placeholder can never inject markup. Only strings,
 * numbers and booleans substitute; anything else (objects, arrays, missing) becomes an empty
 * string, which {@link check} reports before the template is saved.
 * @extends {EmailTemplate<Data>}
 */
export class DbTemplate extends EmailTemplate {
  static PLACEHOLDER = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*)\s*\}\}/g;

  /** @param {TemplateRow} row */
  constructor(row) {
    super();
    this.row = row;
    /** @type {TemplateContent} */
    this.content = JSON.parse(row.content);
    /** @type {object} */
    this.dataSchema = JSON.parse(row.schema);
  }

  get name() { return this.row.name; }
  get description() { return this.row.description; }
  get schema() { return this.dataSchema; }
  get version() { return this.row.version; }
  /** The example `data` the template was saved with. @returns {Record<string, unknown>} */
  get sample() { return JSON.parse(this.row.sample); }

  /**
   * Every placeholder path used anywhere in the content.
   * @param {TemplateContent} content
   * @returns {string[]}
   */
  static placeholders(content) {
    const found = new Set();
    const scan = (/** @type {string} */ s) => { for (const m of s.matchAll(DbTemplate.PLACEHOLDER)) found.add(m[1]); };
    scan(content.appName); scan(content.subject); scan(content.title);
    for (const p of content.paragraphs) scan(p);
    if (content.button) { scan(content.button.label); scan(content.button.url); }
    if (content.footnote) scan(content.footnote);
    return [...found];
  }

  /**
   * The value at a dot path, when it is a string, number or boolean.
   * @param {Record<string, unknown>} data @param {string} path
   * @returns {string|undefined}
   */
  static lookup(data, path) {
    /** @type {unknown} */
    let v = data;
    for (const key of path.split('.')) {
      if (v === null || typeof v !== 'object' || Array.isArray(v)) return undefined;
      v = /** @type {Record<string, unknown>} */ (v)[key];
    }
    return typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? String(v) : undefined;
  }

  /** @param {string} s @param {Record<string, unknown>} data */
  static fill(s, data) {
    return s.replace(DbTemplate.PLACEHOLDER, (_m, path) => DbTemplate.lookup(data, path) ?? '');
  }

  /** @param {Record<string, unknown>} d */
  subject(d) { return DbTemplate.fill(this.content.subject, d); }

  /** @param {{ locale: 'tr'|'en' } & Record<string, unknown>} d @returns {LayoutInput} */
  layout(d) {
    const c = this.content;
    return {
      locale: d.locale === 'en' ? 'en' : 'tr',
      appName: DbTemplate.fill(c.appName, d),
      title: DbTemplate.fill(c.title, d),
      paragraphs: c.paragraphs.map((p) => DbTemplate.fill(p, d)),
      ...(c.button ? { button: { label: DbTemplate.fill(c.button.label, d), url: DbTemplate.fill(c.button.url, d) } } : {}),
      ...(c.footnote ? { footnote: DbTemplate.fill(c.footnote, d) } : {}),
    };
  }

  /**
   * Problems a template has with its own sample data: placeholders the sample does not fill, a
   * button URL that is not http(s) once filled, an empty subject or title. The sample must already
   * satisfy {@link schema}; the caller validates that with its JSON Schema compiler.
   * @param {Record<string, unknown>} sample
   * @returns {{ path: string, message: string }[]}
   */
  check(sample) {
    /** @type {{ path: string, message: string }[]} */
    const problems = [];
    for (const path of DbTemplate.placeholders(this.content)) {
      if (DbTemplate.lookup(sample, path) === undefined) problems.push({ path: `/sample/${path.replace(/\./g, '/')}`, message: `placeholder {{${path}}} is not a string, number or boolean in the sample` });
    }
    const rendered = this.render(sample);
    if (!rendered.subject.trim()) problems.push({ path: '/content/subject', message: 'subject renders empty' });
    const input = this.layout(/** @type {any} */ ({ locale: 'tr', ...sample }));
    if (!input.title.trim()) problems.push({ path: '/content/title', message: 'title renders empty' });
    if (!input.appName.trim()) problems.push({ path: '/content/appName', message: 'appName renders empty' });
    if (input.button && !Html.safeHttpUrl(input.button.url)) problems.push({ path: '/content/button/url', message: 'button.url must be an absolute http(s) URL once filled' });
    return problems;
  }
}
