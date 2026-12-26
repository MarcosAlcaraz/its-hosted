import type { DatabaseSync } from 'node:sqlite';

/** Values that belong to the installation as a whole, set once. */
export class SettingsRepository {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  get(key: string): string | undefined {
    const row = this.#db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      { value: string } | undefined;
    return row?.value;
  }

  /** Stores `create()` under `key` unless a value is there already, and returns the stored value. */
  getOrCreate(key: string, create: () => string): string {
    this.#db
      .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING')
      .run(key, create());
    const value = this.get(key);
    if (value === undefined) throw new Error(`Setting ${key} was not stored.`);
    return value;
  }
}
