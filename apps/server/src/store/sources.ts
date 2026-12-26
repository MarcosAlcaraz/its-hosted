import type { DatabaseSync } from 'node:sqlite';

export interface SourceRecord {
  id: string;
  digest: string;
  fileCount: number;
  sizeBytes: number;
  createdBy: string | null;
  createdAt: string;
  /** The upload, or the last time a build used the source. */
  lastUsedAt: string;
}

interface SourceRow {
  id: string;
  digest: string;
  file_count: number;
  size_bytes: number;
  created_by: string | null;
  created_at: string;
  last_used_at: string;
}

/** Uploaded sources. Their files live in `<data>/sources/<id>`. */
export class SourceRepository {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  insert(record: Omit<SourceRecord, 'lastUsedAt'>): void {
    this.#db
      .prepare(
        `INSERT INTO sources (id, digest, file_count, size_bytes, created_by, created_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.digest,
        record.fileCount,
        record.sizeBytes,
        record.createdBy,
        record.createdAt,
        record.createdAt,
      );
  }

  get(id: string): SourceRecord | undefined {
    const row = this.#db.prepare('SELECT * FROM sources WHERE id = ?').get(id) as unknown as
      SourceRow | undefined;
    return row === undefined ? undefined : toRecord(row);
  }

  ids(): string[] {
    const rows = this.#db.prepare('SELECT id FROM sources ORDER BY id').all() as unknown as {
      id: string;
    }[];
    return rows.map((row) => row.id);
  }

  /**
   * Keeps a source for another 24 hours. A reader marks the source before it uses the files, in
   * the same transaction as the change that needs them. Returns false if the source is gone.
   */
  markUsed(id: string, time: string): boolean {
    const result = this.#db
      .prepare('UPDATE sources SET last_used_at = ? WHERE id = ?')
      .run(time, id);
    return Number(result.changes) === 1;
  }

  delete(id: string): void {
    this.#db.prepare('DELETE FROM sources WHERE id = ?').run(id);
  }

  /**
   * Deletes the sources not used since `cutoff` and returns their ids. A source that a queued or
   * running build still needs is kept, however long the build waited.
   */
  deleteUnusedSince(cutoff: string): string[] {
    const rows = this.#db
      .prepare(
        `DELETE FROM sources
         WHERE last_used_at <= ?
           AND NOT EXISTS (SELECT 1 FROM builds
                           WHERE builds.source_id = sources.id
                             AND builds.status IN ('queued', 'running'))
         RETURNING id`,
      )
      .all(cutoff) as unknown as { id: string }[];
    return rows.map((row) => row.id).sort();
  }
}

function toRecord(row: SourceRow): SourceRecord {
  return {
    id: row.id,
    digest: row.digest,
    fileCount: row.file_count,
    sizeBytes: row.size_bytes,
    createdBy: row.created_by,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  };
}
