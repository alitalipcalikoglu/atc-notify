/** @typedef {import('../db.js').Database} Database */
/** @typedef {import('../types.js').TemplateRow} TemplateRow */
/** @typedef {import('../types.js').TemplateContent} TemplateContent */

/** `POST /v1/templates` for a name that already has a DB template; `PATCH` is the way to change it. */
export class TemplateExistsError extends Error {
  /** @param {string} name */
  constructor(name) {
    super(`template "${name}" already exists; PATCH it to publish a new version`);
    this.name = 'TemplateExistsError';
  }
}

/**
 * Operator templates in the database. Every change is a new row with the next version number;
 * the highest version of a name is the one that renders. Rows are never edited in place, so the
 * message a worker is rendering right now and the template an operator just changed cannot
 * disagree about which version was used.
 */
export class TemplateStore {
  /** @param {Database} db */
  constructor(db) {
    this.db = db;
    const C = 'name, version, description, schema, content, sample, created_by, created_at';
    this.stmt = {
      current: db.prepare(`SELECT ${C} FROM templates WHERE name = ? ORDER BY version DESC LIMIT 1`),
      list: db.prepare(`SELECT ${C} FROM templates t WHERE version = (SELECT MAX(version) FROM templates WHERE name = t.name) ORDER BY name`),
      versions: db.prepare(`SELECT ${C} FROM templates WHERE name = ? ORDER BY version DESC`),
      insert: db.prepare(`INSERT INTO templates (${C}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
      remove: db.prepare('DELETE FROM templates WHERE name = ?'),
      names: db.prepare('SELECT DISTINCT name FROM templates ORDER BY name'),
    };
  }

  /** @param {string} name @returns {TemplateRow|undefined} */
  current(name) { return /** @type {TemplateRow|undefined} */ (this.stmt.current.get(name)); }

  /** The live version of every name. @returns {TemplateRow[]} */
  list() { return /** @type {TemplateRow[]} */ (this.stmt.list.all()); }

  /** @returns {string[]} */
  names() { return /** @type {{ name: string }[]} */ (this.stmt.names.all()).map((r) => r.name); }

  /** Every version of a name, newest first. @param {string} name @returns {TemplateRow[]} */
  versions(name) { return /** @type {TemplateRow[]} */ (this.stmt.versions.all(name)); }

  /**
   * @param {{ name: string, description: string, schema: object, content: TemplateContent, sample: object, createdBy: string }} t
   * @param {number} [now]
   * @returns {TemplateRow}
   */
  create(t, now = Date.now()) {
    return this.db.transaction(() => {
      if (this.current(t.name)) throw new TemplateExistsError(t.name);
      return this.#insert(t.name, 1, t, now);
    });
  }

  /**
   * Publish a new version with the given fields changed; the rest is copied from the live version.
   * @param {string} name
   * @param {{ description?: string, schema?: object, content?: TemplateContent, sample?: object, createdBy: string }} patch
   * @param {number} [now]
   * @returns {TemplateRow|undefined} Undefined when there is no DB template of that name.
   */
  update(name, patch, now = Date.now()) {
    return this.db.transaction(() => {
      const cur = this.current(name);
      if (!cur) return undefined;
      return this.#insert(name, cur.version + 1, {
        description: patch.description ?? cur.description,
        schema: patch.schema ?? JSON.parse(cur.schema),
        content: patch.content ?? JSON.parse(cur.content),
        sample: patch.sample ?? JSON.parse(cur.sample),
        createdBy: patch.createdBy,
      }, now);
    });
  }

  /** Removes every version. @param {string} name @returns {boolean} Whether anything was deleted. */
  remove(name) { return Number(this.stmt.remove.run(name).changes) > 0; }

  /**
   * @param {string} name @param {number} version
   * @param {{ description: string, schema: object, content: TemplateContent, sample: object, createdBy: string }} t
   * @param {number} now
   */
  #insert(name, version, t, now) {
    this.stmt.insert.run(name, version, t.description, JSON.stringify(t.schema), JSON.stringify(t.content), JSON.stringify(t.sample), t.createdBy, now);
    return /** @type {TemplateRow} */ (this.current(name));
  }
}
