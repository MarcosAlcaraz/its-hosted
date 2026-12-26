import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const LOCK_FILE = 'server.lock';

const SQLITE_BUSY = 5;

/** Raised when another server already owns the data directory. */
export class ServerLockedError extends Error {
  override readonly name = 'ServerLockedError';

  constructor() {
    super(
      'Another server is already using this data directory. Stop it before starting a new one.',
    );
  }
}

/**
 * Exclusive ownership of a data directory by one server process. It holds an exclusive SQLite lock
 * on a separate file, so the operating system releases it when the process ends, even after a
 * crash, and the admin CLI can still use the main database meanwhile.
 */
export class ServerLock {
  readonly #db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.#db = db;
  }

  /** Takes the lock without waiting. Throws `ServerLockedError` if another server holds it. */
  static acquire(dataDir: string): ServerLock {
    const db = new DatabaseSync(join(dataDir, LOCK_FILE), { timeout: 0 });
    try {
      db.exec('BEGIN EXCLUSIVE');
    } catch (error) {
      db.close();
      if ((error as { errcode?: unknown }).errcode === SQLITE_BUSY) throw new ServerLockedError();
      throw error;
    }
    return new ServerLock(db);
  }

  release(): void {
    if (this.#db.isOpen) this.#db.close();
  }
}
