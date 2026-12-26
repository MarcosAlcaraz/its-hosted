import type { DatabaseSync } from 'node:sqlite';

export type AuditSource = 'api' | 'cli';
export type AuditOutcome = 'succeeded' | 'accepted' | 'denied' | 'failed';

/** One record of the audit log. `input` must already be redacted. */
export interface AuditEntry {
  time: string;
  source: AuditSource;
  tokenName: string | null;
  action: string;
  target: string;
  outcome: AuditOutcome;
  status: number | null;
  input: unknown;
}

export interface AuditRecord extends AuditEntry {
  id: number;
}

interface AuditRow {
  id: number;
  time: string;
  source: AuditSource;
  token_name: string | null;
  action: string;
  target: string;
  outcome: AuditOutcome;
  status: number | null;
  input: string | null;
}

/** Append-only: the table has triggers that refuse updates and deletes. */
export class AuditRepository {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  append(entry: AuditEntry): void {
    this.#db
      .prepare(
        `INSERT INTO audit_log (time, source, token_name, action, target, outcome, status, input)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.time,
        entry.source,
        entry.tokenName,
        entry.action,
        entry.target,
        entry.outcome,
        entry.status,
        entry.input === null || entry.input === undefined ? null : JSON.stringify(entry.input),
      );
  }

  /** Most recent records first. */
  list(limit = 100): AuditRecord[] {
    const rows = this.#db
      .prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?')
      .all(limit) as unknown as AuditRow[];
    return rows.map((row) => ({
      id: row.id,
      time: row.time,
      source: row.source,
      tokenName: row.token_name,
      action: row.action,
      target: row.target,
      outcome: row.outcome,
      status: row.status,
      input: row.input === null ? null : (JSON.parse(row.input) as unknown),
    }));
  }
}
