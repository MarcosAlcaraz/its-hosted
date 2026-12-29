import { DatabaseSync } from 'node:sqlite';
import { AppRepository } from './apps.js';
import { AuditRepository } from './audit.js';
import { BuildRepository } from './builds.js';
import { InstallationRepository } from './installation.js';
import { MIGRATIONS, type Migration } from './migrations.js';
import { OperationRepository } from './operations.js';
import { OwnerRepository } from './owner.js';
import { RoutingRepository } from './routing.js';
import { SourceRepository } from './sources.js';
import { TokenRepository } from './tokens.js';

export class StoreError extends Error {
  override readonly name = 'StoreError';
}

export interface StoreOptions {
  /** Replaces the built-in migrations. Only for tests. */
  migrations?: readonly Migration[];
}

/**
 * Synchronous work only. A promise would settle after the commit, so whatever it changed later
 * would escape the transaction and its audit record.
 */
export type SyncWork<T> = (() => T) & (T extends PromiseLike<unknown> ? never : unknown);

/**
 * Durable state in SQLite (`node:sqlite`, WAL mode). The rest of the server only sees the
 * repositories, so the driver stays replaceable.
 */
export class Store {
  readonly tokens: TokenRepository;
  readonly audit: AuditRepository;
  readonly operations: OperationRepository;
  readonly routing: RoutingRepository;
  readonly installation: InstallationRepository;
  readonly sources: SourceRepository;
  readonly builds: BuildRepository;
  readonly apps: AppRepository;
  readonly owner: OwnerRepository;
  readonly #db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.#db = db;
    this.tokens = new TokenRepository(db);
    this.audit = new AuditRepository(db);
    this.operations = new OperationRepository(db);
    this.routing = new RoutingRepository(db);
    this.installation = new InstallationRepository(db);
    this.sources = new SourceRepository(db);
    this.builds = new BuildRepository(db);
    this.apps = new AppRepository(db);
    this.owner = new OwnerRepository(db);
  }

  /** Opens or creates the database at `path` (or `:memory:`) and applies pending migrations. */
  static open(path: string, options: StoreOptions = {}): Store {
    const migrations = options.migrations ?? MIGRATIONS;
    checkNumbering(migrations);
    const db = new DatabaseSync(path);
    try {
      db.exec('PRAGMA journal_mode = WAL');
      db.exec('PRAGMA foreign_keys = ON');
      db.exec('PRAGMA busy_timeout = 5000');
      migrate(db, migrations);
    } catch (error) {
      db.close();
      throw error;
    }
    return new Store(db);
  }

  get schemaVersion(): number {
    return userVersion(this.#db);
  }

  /**
   * Runs `work` in one write transaction. Transactions may be nested. Asynchronous work is refused:
   * an async function never runs. A returned promise rolls the transaction back and closes the
   * store, because its continuation could still change state without an audit record.
   */
  transaction<T>(work: SyncWork<T>): T {
    try {
      return inTransaction(this.#db, work);
    } catch (error) {
      if (error instanceof DeferredWorkError && !this.#db.isTransaction) this.close();
      throw error;
    }
  }

  close(): void {
    if (this.#db.isOpen) this.#db.close();
  }
}

/** Work returned a promise: its continuation is already scheduled and cannot be cancelled. */
class DeferredWorkError extends StoreError {}

const SYNC_ONLY = 'Work inside a transaction must be synchronous.';

/** Runs synchronous work. An async function is refused before it runs, a returned promise after. */
export function runSync<T>(work: () => T): T {
  if (Object.prototype.toString.call(work) === '[object AsyncFunction]') {
    throw new StoreError(SYNC_ONLY);
  }
  const result = work();
  if (typeof (result as { then?: unknown } | null | undefined)?.then !== 'function') return result;
  // Nobody will await it: keep a later rejection from ending the process.
  void Promise.resolve(result).catch(() => {});
  throw new DeferredWorkError(SYNC_ONLY);
}

function checkNumbering(migrations: readonly Migration[]): void {
  migrations.forEach((migration, index) => {
    if (migration.version !== index + 1) {
      throw new StoreError(`Migration "${migration.name}" must have version ${index + 1}.`);
    }
  });
}

function userVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined;
  return row?.user_version ?? 0;
}

function migrate(db: DatabaseSync, migrations: readonly Migration[]): void {
  const current = userVersion(db);
  if (current > migrations.length) {
    throw new StoreError(
      `The database has schema version ${current}, newer than this server knows (${migrations.length}). Upgrade the server.`,
    );
  }
  for (const migration of migrations.slice(current)) {
    try {
      inTransaction(db, () => {
        addMissingColumns(db, migration.columns ?? []);
        db.exec(migration.sql);
        db.exec(`PRAGMA user_version = ${migration.version}`);
      });
    } catch (error) {
      throw new StoreError(`Migration ${migration.version} (${migration.name}) failed.`, {
        cause: error,
      });
    }
  }
}

function addMissingColumns(db: DatabaseSync, columns: NonNullable<Migration['columns']>): void {
  for (const { table, name, definition } of columns) {
    const present = db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?');
    if (present.get(table, name) !== undefined) continue;
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
  }
}

/** Inside another transaction, `work` runs in a savepoint and commits with the outer one. */
function inTransaction<T>(db: DatabaseSync, work: () => T): T {
  if (db.isTransaction) {
    db.exec('SAVEPOINT nested');
    try {
      const result = runSync(work);
      db.exec('RELEASE nested');
      return result;
    } catch (error) {
      db.exec('ROLLBACK TO nested');
      db.exec('RELEASE nested');
      throw error;
    }
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = runSync(work);
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
