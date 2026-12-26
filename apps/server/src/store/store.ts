import { DatabaseSync } from 'node:sqlite';
import { AuditRepository } from './audit.js';
import { MIGRATIONS, type Migration } from './migrations.js';
import { OperationRepository } from './operations.js';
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
  readonly #db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.#db = db;
    this.tokens = new TokenRepository(db);
    this.audit = new AuditRepository(db);
    this.operations = new OperationRepository(db);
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
   * an async function never runs, and a returned promise rolls the transaction back.
   */
  transaction<T>(work: SyncWork<T>): T {
    return inTransaction(this.#db, work);
  }

  close(): void {
    if (this.#db.isOpen) this.#db.close();
  }
}

/** Refuses an async function before it runs. */
export function assertSyncWork(work: () => unknown): void {
  if (Object.prototype.toString.call(work) === '[object AsyncFunction]') {
    throw new StoreError('Work inside a transaction must be synchronous.');
  }
}

function requireSync<T>(result: T): T {
  if (typeof (result as { then?: unknown } | null | undefined)?.then !== 'function') return result;
  // Nobody will await it: keep a later rejection from ending the process.
  void Promise.resolve(result).catch(() => {});
  throw new StoreError('Work inside a transaction must be synchronous.');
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

/** Inside another transaction, `work` runs in a savepoint and commits with the outer one. */
function inTransaction<T>(db: DatabaseSync, work: () => T): T {
  assertSyncWork(work);
  if (db.isTransaction) {
    db.exec('SAVEPOINT nested');
    try {
      const result = requireSync(work());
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
    const result = requireSync(work());
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}
