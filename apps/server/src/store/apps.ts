import type { ErrorCode, ReleaseFailure, ReleaseState } from '@its-hosted/contracts';
import type { DatabaseSync } from 'node:sqlite';
import type { ResourceLimits } from '../engine/spec.js';

/** `stopped` is also the state of an app without a live release. */
export type StoredAppState = 'running' | 'stopped' | 'deleting';

export interface AppRecord {
  name: string;
  state: StoredAppState;
  createdAt: string;
  updatedAt: string;
}

/** How one service of a release runs. Fixed when the release is created. */
export interface ServiceConfig {
  name: string;
  port: number | null;
  route: string | null;
  health: string | null;
  resources: ResourceLimits;
  /** Public configuration. Never returned by the API. */
  env: Record<string, string>;
}

export type UnfinishedState = Extract<
  ReleaseState,
  'building' | 'starting' | 'probing' | 'switching'
>;

export interface ReleaseRecord {
  id: number;
  /** `r<id>`: unique in the installation, never used twice. */
  name: string;
  app: string;
  state: ReleaseState;
  sourceId: string;
  /** The release this one was rolled back to. */
  rollbackOf: string | null;
  services: ServiceConfig[];
  /** Image id of each service, once built. */
  images: ReadonlyMap<string, string>;
  networkId: string | null;
  /** Container id of each service, once created. */
  containers: ReadonlyMap<string, string>;
  /** Whether this network and these containers passed their checks. Those created since then did not. */
  checked: boolean;
  /** Memory its containers may use, counted against the budget until they are stopped or removed. */
  reservedMiB: number;
  errorCode: ErrorCode | null;
  errorMessage: string | null;
  failure: ReleaseFailure | null;
  createdBy: string | null;
  createdAt: string;
}

export interface NewRelease {
  app: string;
  state: 'building' | 'starting';
  sourceId: string;
  rollbackOf: number | null;
  services: readonly ServiceConfig[];
  images: ReadonlyMap<string, string>;
  createdBy: string | null;
  createdAt: string;
}

interface AppRow {
  name: string;
  state: StoredAppState;
  created_at: string;
  updated_at: string;
}

interface ReleaseRow {
  id: number;
  app: string;
  state: ReleaseState;
  source_id: string;
  rollback_of: number | null;
  services: string;
  images: string;
  network_id: string | null;
  containers: string;
  checked: number;
  reserved_mib: number;
  error_code: ErrorCode | null;
  error_message: string | null;
  failure: string | null;
  created_by: string | null;
  created_at: string;
}

const UNFINISHED = `('building', 'starting', 'probing', 'switching')`;

export function releaseName(id: number): string {
  return `r${id}`;
}

/** Apps and their releases. Callers run changes that belong together in one store transaction. */
export class AppRepository {
  readonly #db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  get(name: string): AppRecord | undefined {
    const row = this.#db.prepare('SELECT * FROM apps WHERE name = ?').get(name) as unknown as
      AppRow | undefined;
    return row === undefined ? undefined : toApp(row);
  }

  list(): AppRecord[] {
    const rows = this.#db.prepare('SELECT * FROM apps ORDER BY name').all() as unknown as AppRow[];
    return rows.map(toApp);
  }

  /** Adds an app without a live release. */
  insert(name: string, time: string): void {
    this.#db
      .prepare(`INSERT INTO apps (name, state, created_at, updated_at) VALUES (?, 'stopped', ?, ?)`)
      .run(name, time, time);
  }

  setState(name: string, state: StoredAppState, time: string): void {
    this.#db
      .prepare('UPDATE apps SET state = ?, updated_at = ? WHERE name = ?')
      .run(state, time, name);
  }

  /** Deletes an app and its releases. */
  delete(name: string): void {
    this.#db.prepare('DELETE FROM releases WHERE app = ?').run(name);
    this.#db.prepare('DELETE FROM apps WHERE name = ?').run(name);
  }

  insertRelease(release: NewRelease): ReleaseRecord {
    const result = this.#db
      .prepare(
        `INSERT INTO releases (app, state, source_id, rollback_of, services, images, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        release.app,
        release.state,
        release.sourceId,
        release.rollbackOf,
        JSON.stringify(release.services),
        fromMap(release.images),
        release.createdBy,
        release.createdAt,
        release.createdAt,
      );
    return this.release(Number(result.lastInsertRowid));
  }

  /** A release that must exist. */
  release(id: number): ReleaseRecord {
    const row = this.#db.prepare('SELECT * FROM releases WHERE id = ?').get(id) as unknown as
      ReleaseRow | undefined;
    if (row === undefined) throw new Error('The release is not stored.');
    return toRelease(row);
  }

  /** The releases of an app, newest first. */
  releases(app: string): ReleaseRecord[] {
    const rows = this.#db
      .prepare('SELECT * FROM releases WHERE app = ? ORDER BY id DESC')
      .all(app) as unknown as ReleaseRow[];
    return rows.map(toRelease);
  }

  /** The current release of an app, whether it runs or is stopped. */
  live(app: string): ReleaseRecord | undefined {
    const row = this.#db
      .prepare(`SELECT * FROM releases WHERE app = ? AND state = 'live'`)
      .get(app) as unknown as ReleaseRow | undefined;
    return row === undefined ? undefined : toRelease(row);
  }

  /** Every release that was not finished when the previous process ended, or that an operation works on now. */
  unfinished(): ReleaseRecord[] {
    const rows = this.#db
      .prepare(`SELECT * FROM releases WHERE state IN ${UNFINISHED} ORDER BY id`)
      .all() as unknown as ReleaseRow[];
    return rows.map(toRelease);
  }

  /**
   * Apps that no operation is changing, although something about them is not finished: a deletion that has begun, a
   * release that is neither live nor over, memory still reserved for containers that should not run, or a running
   * release that has not passed its checks.
   */
  unsettled(): string[] {
    const rows = this.#db
      .prepare(
        `SELECT DISTINCT a.name FROM apps a LEFT JOIN releases r ON r.app = a.name
         WHERE (a.state = 'deleting'
             OR r.state IN ${UNFINISHED}
             OR (r.state IN ('retired', 'failed') AND r.reserved_mib > 0)
             OR (r.state = 'live' AND a.state = 'stopped' AND r.reserved_mib > 0)
             OR (r.state = 'live' AND a.state = 'running' AND r.checked = 0))
           AND NOT EXISTS (SELECT 1 FROM operations o
             WHERE o.status IN ('queued', 'running') AND o.kind LIKE 'app.%' AND o.target = a.name)
         ORDER BY a.name`,
      )
      .all() as unknown as { name: string }[];
    return rows.map((row) => row.name);
  }

  /** Moves a release to its next state. Throws when it is not in the expected one. */
  advance(id: number, from: UnfinishedState, to: UnfinishedState, time: string): void {
    const result = this.#db
      .prepare('UPDATE releases SET state = ?, updated_at = ? WHERE id = ? AND state = ?')
      .run(to, time, id, from);
    if (Number(result.changes) !== 1) throw new Error(`The release is not in state ${from}.`);
  }

  /** Makes a release that passed its checks the live one of its app, and retires the one it replaces. */
  promote(id: number, time: string): void {
    const { app } = this.release(id);
    this.#db
      .prepare(
        `UPDATE releases SET state = 'retired', updated_at = ? WHERE app = ? AND state = 'live'`,
      )
      .run(time, app);
    const result = this.#db
      .prepare(
        `UPDATE releases SET state = 'live', checked = 1, updated_at = ? WHERE id = ? AND state = 'switching'`,
      )
      .run(time, id);
    if (Number(result.changes) !== 1) throw new Error('The release is not in state switching.');
    this.setState(app, 'running', time);
  }

  /** Marks an unfinished release as failed. Returns false when it had already finished. */
  fail(
    id: number,
    error: { code: ErrorCode; message: string; failure: ReleaseFailure },
    time: string,
  ): boolean {
    const result = this.#db
      .prepare(
        `UPDATE releases SET state = 'failed', updated_at = ?, error_code = ?, error_message = ?, failure = ?
         WHERE id = ? AND state IN ${UNFINISHED}`,
      )
      .run(time, error.code, error.message, JSON.stringify(error.failure), id);
    return Number(result.changes) === 1;
  }

  setImages(id: number, images: ReadonlyMap<string, string>): void {
    this.#db.prepare('UPDATE releases SET images = ? WHERE id = ?').run(fromMap(images), id);
  }

  /** Records the network of a release and the containers created on it so far. They have not passed any check yet. */
  setRuntime(id: number, networkId: string | null, containers: ReadonlyMap<string, string>): void {
    this.#db
      .prepare('UPDATE releases SET network_id = ?, containers = ?, checked = 0 WHERE id = ?')
      .run(networkId, fromMap(containers), id);
  }

  setChecked(id: number, checked: boolean): void {
    this.#db.prepare('UPDATE releases SET checked = ? WHERE id = ?').run(checked ? 1 : 0, id);
  }

  setReserved(id: number, memoryMiB: number): void {
    this.#db.prepare('UPDATE releases SET reserved_mib = ? WHERE id = ?').run(memoryMiB, id);
  }

  /** Memory reserved by every release of every app. */
  reservedMiB(): number {
    const row = this.#db
      .prepare('SELECT COALESCE(SUM(reserved_mib), 0) AS total FROM releases')
      .get() as { total: number };
    return row.total;
  }

  deleteRelease(id: number): void {
    this.#db.prepare('DELETE FROM releases WHERE id = ?').run(id);
  }
}

function fromMap(map: ReadonlyMap<string, string>): string {
  return JSON.stringify(Object.fromEntries(map));
}

function toMap(text: string): Map<string, string> {
  return new Map(Object.entries(JSON.parse(text) as Record<string, string>));
}

function toApp(row: AppRow): AppRecord {
  return {
    name: row.name,
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toRelease(row: ReleaseRow): ReleaseRecord {
  return {
    id: row.id,
    name: releaseName(row.id),
    app: row.app,
    state: row.state,
    sourceId: row.source_id,
    rollbackOf: row.rollback_of === null ? null : releaseName(row.rollback_of),
    services: JSON.parse(row.services) as ServiceConfig[],
    images: toMap(row.images),
    networkId: row.network_id,
    containers: toMap(row.containers),
    checked: row.checked === 1,
    reservedMiB: row.reserved_mib,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    failure: row.failure === null ? null : (JSON.parse(row.failure) as ReleaseFailure),
    createdBy: row.created_by,
    createdAt: row.created_at,
  };
}
