import { DbTemplate } from './db-template.js';
import { EmailVerificationTemplate } from './email-verification.js';
import { GenericTemplate } from './generic.js';
import { PasswordResetTemplate } from './password-reset.js';

/** @typedef {import('./template.js').EmailTemplate<any>} AnyTemplate */
/** @typedef {import('../types.js').RenderedEmail} RenderedEmail */
/** @typedef {import('./template-store.js').TemplateStore} TemplateStore */
/** @typedef {{ name: string, description: string, schema: object, source: 'code'|'db', version: number|null, overrides: boolean }} TemplateDescriptor */

/**
 * Registry of email templates: the ones shipped in code plus, when a {@link TemplateStore} is
 * given, the operator templates in the database. A DB template with the same name as a code
 * template wins, so an operator can replace the wording of a built-in mail without a deploy.
 * Callers only supply data, validated against the template's schema before it is queued.
 */
export class TemplateRegistry {
  /**
   * @param {AnyTemplate[]} templates
   * @param {TemplateStore|null} [store]
   */
  constructor(templates, store = null) {
    /** @type {Map<string, AnyTemplate>} */
    this.templates = new Map();
    this.store = store;
    for (const t of templates) {
      if (this.templates.has(t.name)) throw new Error(`duplicate template "${t.name}"`);
      this.templates.set(t.name, t);
    }
  }

  /** The templates bundled with this service, plus the database ones when a store is given. @param {TemplateStore|null} [store] */
  static withDefaults(store = null) {
    return new TemplateRegistry([new EmailVerificationTemplate(), new PasswordResetTemplate(), new GenericTemplate()], store);
  }

  /** Code template names first, then database-only names. @returns {string[]} */
  names() {
    const names = [...this.templates.keys()];
    for (const n of this.store?.names() ?? []) if (!this.templates.has(n)) names.push(n);
    return names;
  }

  /**
   * The live template of a name: the database version when one exists, else the code one.
   * @param {string} name
   * @returns {AnyTemplate|undefined}
   */
  get(name) {
    const row = this.store?.current(name);
    if (row) return new DbTemplate(row);
    return this.templates.get(name);
  }

  /** @param {string} name @returns {DbTemplate|undefined} */
  fromDb(name) {
    const row = this.store?.current(name);
    return row ? new DbTemplate(row) : undefined;
  }

  /** @param {AnyTemplate} t @returns {TemplateDescriptor} */
  describeOne(t) {
    const db = t instanceof DbTemplate;
    return { name: t.name, description: t.description, schema: t.schema, source: db ? 'db' : 'code', version: db ? t.version : null, overrides: db && this.templates.has(t.name) };
  }

  /** Public listing for `GET /v1/templates`. @returns {TemplateDescriptor[]} */
  describe() {
    return this.names().map((n) => this.describeOne(/** @type {AnyTemplate} */ (this.get(n))));
  }

  /**
   * @param {string} name
   * @param {Record<string, unknown>} data
   * @returns {RenderedEmail}
   */
  render(name, data) {
    const t = this.get(name);
    if (!t) throw new Error(`unknown template "${name}"`);
    return t.render(data);
  }
}
