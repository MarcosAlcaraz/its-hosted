import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { MIGRATIONS, type Migration } from '../src/store/migrations.js';
import { Store, StoreError } from '../src/store/store.js';
import { tempDir } from './helpers.js';

const TIME = '2026-01-01T00:00:00.000Z';

function tables(path: string): string[] {
  const db = new DatabaseSync(path, { readOnly: true });
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all() as { name: string }[];
  db.close();
  return rows.map((row) => row.name);
}

describe('Store', () => {
  it('creates an empty database with every migration applied, in WAL mode', () => {
    const path = join(tempDir(), 'new.db');
    const store = Store.open(path);

    expect(store.schemaVersion).toBe(MIGRATIONS.length);
    expect(store.tokens.list()).toEqual([]);
    store.close();
    expect(tables(path)).toEqual([
      'app_ports',
      'apps',
      'audit_log',
      'build_logs',
      'builds',
      'gateway_routes',
      'installation',
      'operations',
      'owner',
      'owner_attempts',
      'owner_sessions',
      'owner_setup_code',
      'releases',
      'sources',
      'sqlite_sequence',
      'tokens',
    ]);
    const db = new DatabaseSync(path, { readOnly: true });
    expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    db.close();
  });

  it('opens an existing database, keeps its data and applies only new migrations', () => {
    const path = join(tempDir(), 'existing.db');
    const first = Store.open(path);
    first.tokens.insert({ name: 'laptop', scope: 'read', hash: 'a'.repeat(64), createdAt: TIME });
    first.close();

    const next: Migration = {
      version: MIGRATIONS.length + 1,
      name: 'add notes',
      sql: 'CREATE TABLE notes (id INTEGER PRIMARY KEY) STRICT;',
    };
    const reopened = Store.open(path, { migrations: [...MIGRATIONS, next] });

    expect(reopened.schemaVersion).toBe(MIGRATIONS.length + 1);
    expect(reopened.tokens.list().map((t) => t.name)).toEqual(['laptop']);
    reopened.close();
    expect(tables(path)).toContain('notes');
  });

  it('keeps the audit log, still append-only, when it adds the panel as a source', () => {
    const path = join(tempDir(), 'version-7.db');
    const before = Store.open(path, { migrations: MIGRATIONS.slice(0, 7) });
    const entry = {
      ...{ time: TIME, tokenName: 'laptop', action: 'app.deploy', target: 'shop' },
      ...{ outcome: 'accepted' as const, status: 202, input: { a: 1 } },
    };
    before.audit.append({ ...entry, source: 'api' });
    before.audit.append({ ...entry, source: 'cli' });
    const records = before.audit.list();
    before.close();

    const store = Store.open(path);
    expect(store.audit.list()).toEqual(records);
    store.audit.append({ ...entry, source: 'panel' });
    expect(store.audit.list(1)).toEqual([{ ...entry, source: 'panel', id: 3 }]);
    store.close();
    const db = new DatabaseSync(path);
    expect(() => db.exec("UPDATE audit_log SET outcome = 'failed'")).toThrow(/append-only/);
    expect(() => db.exec('DELETE FROM audit_log')).toThrow(/append-only/);
    db.close();
  });

  it('rolls back a failing migration', () => {
    const path = join(tempDir(), 'broken.db');
    Store.open(path).close();
    const broken: Migration = {
      version: MIGRATIONS.length + 1,
      name: 'broken',
      sql: 'CREATE TABLE half (id INTEGER); SELECT * FROM missing_table;',
    };

    expect(() => Store.open(path, { migrations: [...MIGRATIONS, broken] })).toThrow(StoreError);
    expect(tables(path)).not.toContain('half');
    const store = Store.open(path);
    expect(store.schemaVersion).toBe(MIGRATIONS.length);
    store.close();
  });

  it('rolls back work that returns a promise and stops what it scheduled', async () => {
    const path = join(tempDir(), 'deferred.db');
    const store = Store.open(path);
    const insert = (name: string) =>
      store.tokens.insert({ name, scope: 'read', hash: 'a'.repeat(64), createdAt: TIME });
    let later: Promise<unknown> | undefined;
    const work = () => {
      insert('during');
      later = Promise.resolve().then(() => insert('later'));
      return later;
    };

    // @ts-expect-error Asynchronous work does not type-check.
    expect(() => store.transaction(() => store.transaction(work))).toThrow(/must be synchronous/);
    await expect(later).rejects.toThrow();

    const reopened = Store.open(path);
    expect(reopened.tokens.list()).toEqual([]);
    reopened.close();
  });

  it('refuses a database written by a newer server', () => {
    const path = join(tempDir(), 'newer.db');
    const db = new DatabaseSync(path);
    db.exec(`PRAGMA user_version = ${MIGRATIONS.length + 1}`);
    db.close();

    expect(() => Store.open(path)).toThrow(/newer than this server/);
  });
});
