import type { DatabaseSync } from 'node:sqlite';

/** What was tried: each kind has its own count of failures. */
export type AttemptKind = 'password' | 'code';

export interface FailedAttempts {
  failures: number;
  lastFailedAt: string;
}

/** A session as stored: only the hash of its value. */
export interface SessionRecord {
  id: number;
  hash: string;
  createdAt: string;
  lastUsedAt: string;
}

interface SessionRow {
  id: number;
  hash: string;
  created_at: string;
  last_used_at: string;
}

/** The owner's password, setup code, sessions and failed attempts. Its rules are in `OwnerService`. */
export class OwnerRepository {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  passwordHash(): string | undefined {
    const row = this.#db.prepare('SELECT password_hash FROM owner WHERE id = 1').get() as
      { password_hash: string } | undefined;
    return row?.password_hash;
  }

  setPassword(hash: string, time: string): void {
    this.#db
      .prepare(
        `INSERT INTO owner (id, password_hash, password_set_at) VALUES (1, ?, ?)
         ON CONFLICT (id) DO UPDATE SET password_hash = excluded.password_hash,
           password_set_at = excluded.password_set_at`,
      )
      .run(hash, time);
  }

  setupCode(): { hash: string; createdAt: string } | undefined {
    const row = this.#db
      .prepare('SELECT hash, created_at FROM owner_setup_code WHERE id = 1')
      .get() as { hash: string; created_at: string } | undefined;
    return row === undefined ? undefined : { hash: row.hash, createdAt: row.created_at };
  }

  /** Replaces the earlier code. */
  setSetupCode(hash: string, time: string): void {
    this.#db
      .prepare(
        `INSERT INTO owner_setup_code (id, hash, created_at) VALUES (1, ?, ?)
         ON CONFLICT (id) DO UPDATE SET hash = excluded.hash, created_at = excluded.created_at`,
      )
      .run(hash, time);
  }

  deleteSetupCode(): void {
    this.#db.prepare('DELETE FROM owner_setup_code').run();
  }

  addSession(hash: string, time: string): void {
    this.#db
      .prepare('INSERT INTO owner_sessions (hash, created_at, last_used_at) VALUES (?, ?, ?)')
      .run(hash, time, time);
  }

  sessions(): SessionRecord[] {
    const rows = this.#db
      .prepare('SELECT * FROM owner_sessions ORDER BY id')
      .all() as unknown as SessionRow[];
    return rows.map(toSession);
  }

  session(id: number): SessionRecord | undefined {
    const row = this.#db.prepare('SELECT * FROM owner_sessions WHERE id = ?').get(id) as unknown as
      SessionRow | undefined;
    return row === undefined ? undefined : toSession(row);
  }

  sessionByHash(hash: string): SessionRecord | undefined {
    const row = this.#db
      .prepare('SELECT * FROM owner_sessions WHERE hash = ?')
      .get(hash) as unknown as SessionRow | undefined;
    return row === undefined ? undefined : toSession(row);
  }

  touchSession(id: number, time: string): void {
    this.#db.prepare('UPDATE owner_sessions SET last_used_at = ? WHERE id = ?').run(time, id);
  }

  deleteSession(id: number): void {
    this.#db.prepare('DELETE FROM owner_sessions WHERE id = ?').run(id);
  }

  deleteSessions(): void {
    this.#db.prepare('DELETE FROM owner_sessions').run();
  }

  attempts(kind: AttemptKind, address: string): FailedAttempts | undefined {
    const row = this.#db
      .prepare('SELECT failures, last_failed_at FROM owner_attempts WHERE kind = ? AND address = ?')
      .get(kind, address) as { failures: number; last_failed_at: string } | undefined;
    return row === undefined
      ? undefined
      : { failures: row.failures, lastFailedAt: row.last_failed_at };
  }

  addFailure(kind: AttemptKind, address: string, time: string): void {
    this.#db
      .prepare(
        `INSERT INTO owner_attempts (kind, address, failures, last_failed_at) VALUES (?, ?, 1, ?)
         ON CONFLICT (kind, address) DO UPDATE SET failures = failures + 1,
           last_failed_at = excluded.last_failed_at`,
      )
      .run(kind, address, time);
  }

  clearAttempts(kind: AttemptKind, address: string): void {
    this.#db
      .prepare('DELETE FROM owner_attempts WHERE kind = ? AND address = ?')
      .run(kind, address);
  }

  /** Forgets addresses whose last failure was before `time`, so the table does not grow for ever. */
  clearAttemptsBefore(time: string): void {
    this.#db.prepare('DELETE FROM owner_attempts WHERE last_failed_at < ?').run(time);
  }

  clearAllAttempts(): void {
    this.#db.prepare('DELETE FROM owner_attempts').run();
  }
}

function toSession(row: SessionRow): SessionRecord {
  return { id: row.id, hash: row.hash, createdAt: row.created_at, lastUsedAt: row.last_used_at };
}
