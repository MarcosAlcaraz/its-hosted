import type { BuildFailure, BuildStatus, ErrorCode } from '@its-hosted/contracts';
import type { DatabaseSync } from 'node:sqlite';

export interface BuildRecord {
  id: string;
  app: string;
  release: string;
  service: string;
  sourceId: string;
  /** The build context, relative to the source folder. */
  context: string;
  /** The Dockerfile, relative to the context. */
  dockerfile: string;
  image: string;
  status: BuildStatus;
  /** The digest of the image's configuration: its id in Docker's classic image store. */
  imageId: string | null;
  /** The digest of the image's manifest: its id in Docker's containerd image store. Null when not reported. */
  imageDigest: string | null;
  /** A cancellation was asked for while the build was running. */
  cancelRequested: boolean;
  errorCode: ErrorCode | null;
  errorMessage: string | null;
  failure: BuildFailure | null;
  createdBy: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export type NewBuild = Pick<
  BuildRecord,
  | 'id'
  | 'app'
  | 'release'
  | 'service'
  | 'sourceId'
  | 'context'
  | 'dockerfile'
  | 'image'
  | 'createdBy'
  | 'createdAt'
>;

export interface BuildEnd {
  status: 'succeeded' | 'failed' | 'cancelled';
  finishedAt: string;
  imageId?: string;
  imageDigest?: string;
  errorCode?: ErrorCode;
  errorMessage?: string;
  failure?: BuildFailure;
}

export interface StoredLog {
  text: string;
  omittedBytes: number;
}

interface BuildRow {
  id: string;
  app: string;
  release: string;
  service: string;
  source_id: string;
  context: string;
  dockerfile: string;
  image: string;
  status: BuildStatus;
  image_id: string | null;
  image_digest: string | null;
  cancel_requested: number;
  error_code: ErrorCode | null;
  error_message: string | null;
  failure: string | null;
  created_by: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

const INTERRUPTED_MESSAGE = 'The server stopped before the build finished.';

/** Builds, in the order they were requested, and their logs. */
export class BuildRepository {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  insert(build: NewBuild): void {
    this.#db
      .prepare(
        `INSERT INTO builds (id, seq, app, release, service, source_id, context, dockerfile, image,
                             status, created_by, created_at)
         VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM builds), ?, ?, ?, ?, ?, ?, ?,
                 'queued', ?, ?)`,
      )
      .run(
        build.id,
        build.app,
        build.release,
        build.service,
        build.sourceId,
        build.context,
        build.dockerfile,
        build.image,
        build.createdBy,
        build.createdAt,
      );
  }

  get(id: string): BuildRecord | undefined {
    const row = this.#db.prepare('SELECT * FROM builds WHERE id = ?').get(id) as unknown as
      BuildRow | undefined;
    return row === undefined ? undefined : toRecord(row);
  }

  /** The oldest queued build. */
  nextQueued(): BuildRecord | undefined {
    const row = this.#db
      .prepare(`SELECT * FROM builds WHERE status = 'queued' ORDER BY seq LIMIT 1`)
      .get() as unknown as BuildRow | undefined;
    return row === undefined ? undefined : toRecord(row);
  }

  /** Moves a queued build to `running`. Returns false if it was no longer queued. */
  markRunning(id: string, time: string): boolean {
    const result = this.#db
      .prepare(
        `UPDATE builds SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'`,
      )
      .run(time, id);
    return Number(result.changes) === 1;
  }

  /** Records how a running build ended, and its log. Returns false if it was not running. */
  finish(id: string, end: BuildEnd, log: StoredLog | undefined): boolean {
    const result = this.#db
      .prepare(
        `UPDATE builds SET status = ?, finished_at = ?, image_id = ?, image_digest = ?,
                           error_code = ?, error_message = ?, failure = ?
         WHERE id = ? AND status = 'running'`,
      )
      .run(
        end.status,
        end.finishedAt,
        end.imageId ?? null,
        end.imageDigest ?? null,
        end.errorCode ?? null,
        end.errorMessage ?? null,
        end.failure === undefined ? null : JSON.stringify(end.failure),
        id,
      );
    if (Number(result.changes) !== 1) return false;
    if (log !== undefined) {
      this.#db
        .prepare('INSERT INTO build_logs (build_id, text, omitted_bytes) VALUES (?, ?, ?)')
        .run(id, log.text, log.omittedBytes);
    }
    return true;
  }

  /** Cancels a build that has not started. Returns false if it was not queued. */
  cancelQueued(id: string, time: string): boolean {
    const result = this.#db
      .prepare(
        `UPDATE builds SET status = 'cancelled', finished_at = ? WHERE id = ? AND status = 'queued'`,
      )
      .run(time, id);
    return Number(result.changes) === 1;
  }

  /** Marks a running build for cancellation. Returns false if it was not running. */
  requestCancel(id: string): boolean {
    const result = this.#db
      .prepare(`UPDATE builds SET cancel_requested = 1 WHERE id = ? AND status = 'running'`)
      .run(id);
    return Number(result.changes) === 1;
  }

  /**
   * Fails every running build with `interrupted`. Called at start: their builder process ended with
   * the previous server. Queued builds stay queued. Returns the ids of the builds it changed.
   */
  interruptRunning(time: string): string[] {
    const rows = this.#db
      .prepare(
        `UPDATE builds SET status = 'failed', finished_at = ?, error_code = 'interrupted',
                           error_message = ?,
                           failure = json_object('service', service, 'step', NULL,
                                                 'lines', json_array(), 'untrusted', json('true'))
         WHERE status = 'running'
         RETURNING id`,
      )
      .all(time, INTERRUPTED_MESSAGE) as { id: string }[];
    return rows.map((row) => row.id);
  }

  log(id: string): StoredLog | undefined {
    const row = this.#db
      .prepare('SELECT text, omitted_bytes FROM build_logs WHERE build_id = ?')
      .get(id) as { text: string; omitted_bytes: number } | undefined;
    return row === undefined ? undefined : { text: row.text, omittedBytes: row.omitted_bytes };
  }

  /** The ids of a release's builds, in the order they were requested. */
  idsOfRelease(app: string, release: string): string[] {
    const rows = this.#db
      .prepare('SELECT id FROM builds WHERE app = ? AND release = ? ORDER BY seq')
      .all(app, release) as unknown as { id: string }[];
    return rows.map((row) => row.id);
  }

  /** Builds of a release that are queued or running. */
  unfinishedInRelease(app: string, release: string): number {
    const row = this.#db
      .prepare(
        `SELECT COUNT(*) AS count FROM builds
         WHERE app = ? AND release = ? AND status IN ('queued', 'running')`,
      )
      .get(app, release) as { count: number };
    return row.count;
  }

  /** Deletes the builds of a release and their logs. Returns how many builds were deleted. */
  deleteRelease(app: string, release: string): number {
    const result = this.#db
      .prepare('DELETE FROM builds WHERE app = ? AND release = ?')
      .run(app, release);
    return Number(result.changes);
  }
}

function toRecord(row: BuildRow): BuildRecord {
  return {
    id: row.id,
    app: row.app,
    release: row.release,
    service: row.service,
    sourceId: row.source_id,
    context: row.context,
    dockerfile: row.dockerfile,
    image: row.image,
    status: row.status,
    imageId: row.image_id,
    imageDigest: row.image_digest,
    cancelRequested: row.cancel_requested === 1,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    failure: row.failure === null ? null : (JSON.parse(row.failure) as BuildFailure),
    createdBy: row.created_by,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}
