import type { ErrorCode, OperationStatus } from '@its-hosted/contracts';
import type { DatabaseSync } from 'node:sqlite';

export interface OperationRecord {
  id: string;
  kind: string;
  target: string;
  status: OperationStatus;
  errorCode: ErrorCode | null;
  errorMessage: string | null;
  result: unknown;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

interface OperationRow {
  id: string;
  kind: string;
  target: string;
  status: OperationStatus;
  error_code: ErrorCode | null;
  error_message: string | null;
  result: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface OperationUpdate {
  status: OperationStatus;
  updatedAt: string;
  errorCode?: ErrorCode;
  errorMessage?: string;
  result?: unknown;
}

export class OperationRepository {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  insert(input: {
    id: string;
    kind: string;
    target: string;
    createdBy: string | null;
    createdAt: string;
  }): void {
    this.#db
      .prepare(
        `INSERT INTO operations (id, kind, target, status, created_by, created_at, updated_at)
         VALUES (?, ?, ?, 'queued', ?, ?, ?)`,
      )
      .run(input.id, input.kind, input.target, input.createdBy, input.createdAt, input.createdAt);
  }

  get(id: string): OperationRecord | undefined {
    const row = this.#db.prepare('SELECT * FROM operations WHERE id = ?').get(id) as unknown as
      OperationRow | undefined;
    return row === undefined ? undefined : toRecord(row);
  }

  update(id: string, update: OperationUpdate): void {
    this.#db
      .prepare(
        `UPDATE operations SET status = ?, updated_at = ?, error_code = ?, error_message = ?, result = ?
         WHERE id = ?`,
      )
      .run(
        update.status,
        update.updatedAt,
        update.errorCode ?? null,
        update.errorMessage ?? null,
        update.result === undefined ? null : JSON.stringify(update.result),
        id,
      );
  }

  /**
   * Marks every queued or running operation as failed with `interrupted`. Called at start: the
   * work they stood for ended with the previous process. Returns how many were changed.
   */
  interruptUnfinished(time: string): number {
    const result = this.#db
      .prepare(
        `UPDATE operations
         SET status = 'failed', updated_at = ?, error_code = 'interrupted',
             error_message = 'The server stopped before the operation finished.'
         WHERE status IN ('queued', 'running')`,
      )
      .run(time);
    return Number(result.changes);
  }
}

function toRecord(row: OperationRow): OperationRecord {
  return {
    id: row.id,
    kind: row.kind,
    target: row.target,
    status: row.status,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    result: row.result === null ? undefined : (JSON.parse(row.result) as unknown),
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
