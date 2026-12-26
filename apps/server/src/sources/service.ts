import { randomBytes } from 'node:crypto';
import { mkdir, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { SourceIdSchema, type Source } from '@its-hosted/contracts';
import type { Clock } from '../clock.js';
import type { SourceLimits } from '../config.js';
import type { Store } from '../store/store.js';
import type { SourceRecord } from '../store/sources.js';
import { extractArchive, SourceError, type ExtractResult } from './extract.js';

/** A source nobody used for this long is removed. */
export const SOURCE_TTL_MS = 24 * 60 * 60 * 1000;
/** How often the server looks for expired sources. */
export const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/** Archives being extracted. Emptied at every start: nothing in it survives a restart. */
const STAGING = '.staging';

export function newSourceId(): string {
  return `src_${randomBytes(16).toString('hex')}`;
}

/** Called with errors of background work. Log only `describeError(error)`. */
export type SourceErrorHandler = (error: unknown) => void;

export interface SourceServiceOptions {
  store: Store;
  clock: Clock;
  /** Where sources live, normally `<data>/sources`. */
  dir: string;
  limits: SourceLimits;
  onUnexpectedError?: SourceErrorHandler;
  /** Moves an extracted folder to its final place. Injected so tests can pause the move. */
  rename?: (from: string, to: string) => Promise<void>;
}

/** Extracted, in its final folder, but not stored yet. */
export interface ReceivedSource extends ExtractResult {
  id: string;
}

/** The server is stopping: no upload starts and running ones are cut short. */
export class SourcesStoppingError extends Error {
  override readonly name = 'SourcesStoppingError';
}

export function toSource(record: SourceRecord): Source {
  return {
    id: record.id,
    digest: record.digest,
    fileCount: record.fileCount,
    sizeBytes: record.sizeBytes,
    createdAt: record.createdAt,
  };
}

/**
 * Receives uploaded sources and removes them when they expire. Each source is a folder named by
 * its random id, which never changes, so nothing else can take its place.
 */
export class SourceService {
  readonly limits: SourceLimits;
  readonly #store: Store;
  readonly #clock: Clock;
  readonly #dir: string;
  readonly #onUnexpectedError: SourceErrorHandler;
  readonly #rename: (from: string, to: string) => Promise<void>;
  readonly #stopping = new AbortController();
  readonly #active = new Set<Promise<unknown>>();
  #timer: NodeJS.Timeout | undefined;
  #sweeping: Promise<number> | undefined;

  constructor(options: SourceServiceOptions) {
    this.#store = options.store;
    this.#clock = options.clock;
    this.#dir = options.dir;
    this.limits = options.limits;
    this.#onUnexpectedError = options.onUnexpectedError ?? (() => {});
    this.#rename = options.rename ?? rename;
  }

  /** The folder of the stored sources, each in its subfolder named by its id. */
  get dir(): string {
    return this.#dir;
  }

  /** The folder of a stored source. */
  pathOf(id: string): string {
    return join(this.#dir, id);
  }

  /**
   * Removes what an earlier process left half done, then expired sources, and starts the hourly
   * sweep. Runs before the server takes requests.
   */
  async start(): Promise<void> {
    await this.#track(this.#recover());
    await this.sweep();
    if (this.#stopping.signal.aborted) return;
    this.#timer = setInterval(() => {
      this.sweep().catch(this.#onUnexpectedError);
    }, SWEEP_INTERVAL_MS);
    this.#timer.unref();
  }

  /**
   * Stops the sweep, cuts running uploads short and waits until all background work has ended,
   * including work started while it waits, such as removing an upload that stopping cut short.
   */
  async stop(): Promise<void> {
    this.#stopping.abort(new SourcesStoppingError('The server is stopping.'));
    clearInterval(this.#timer);
    while (this.#active.size > 0) await Promise.allSettled(this.#active);
  }

  /**
   * Extracts an archive into a new folder. On any failure the folder is removed, so a refused
   * upload leaves nothing behind. The caller stores the result with `commit`, or calls `discard`.
   */
  async receive(input: Readable): Promise<ReceivedSource> {
    this.#throwIfStopping();
    return this.#track(this.#receive(input));
  }

  /**
   * Stores a received source. Synchronous: run it inside `reply.audited`. Refused once the server
   * is stopping; the caller then discards the source.
   */
  commit(received: ReceivedSource, createdBy: string | null): Source {
    this.#throwIfStopping();
    const record = {
      id: received.id,
      digest: received.digest,
      fileCount: received.fileCount,
      sizeBytes: received.sizeBytes,
      createdBy,
      createdAt: this.#clock.now().toISOString(),
    };
    this.#store.sources.insert(record);
    return toSource({ ...record, lastUsedAt: record.createdAt });
  }

  /** Removes a received source that could not be stored. */
  async discard(received: ReceivedSource): Promise<void> {
    await this.#track(rm(this.pathOf(received.id), { recursive: true, force: true }));
  }

  /**
   * Removes sources not used for 24 hours: first their records, in one transaction, then their
   * folders. Sources that queued or running builds need are kept. A folder left behind by a failed
   * removal is cleared at the next start. Returns how many sources were removed. Internal
   * bookkeeping: it has no audit record.
   */
  sweep(): Promise<number> {
    this.#sweeping ??= this.#track(this.#sweep()).finally(() => {
      this.#sweeping = undefined;
    });
    return this.#sweeping;
  }

  async #sweep(): Promise<number> {
    const cutoff = new Date(this.#clock.now().getTime() - SOURCE_TTL_MS).toISOString();
    const expired = this.#store.transaction(() => this.#store.sources.deleteUnusedSince(cutoff));
    for (const id of expired) await rm(this.pathOf(id), { recursive: true, force: true });
    return expired.length;
  }

  async #receive(input: Readable): Promise<ReceivedSource> {
    const id = newSourceId();
    const staging = join(this.#dir, STAGING, id);
    await mkdir(join(this.#dir, STAGING), { recursive: true, mode: 0o700 });
    await mkdir(staging, { mode: 0o700 });
    let result: ExtractResult;
    try {
      result = await extractArchive(input, staging, this.limits, this.#stopping.signal);
      this.#throwIfStopping();
      await this.#rename(staging, this.pathOf(id));
    } catch (error) {
      await rm(staging, { recursive: true, force: true });
      if (error instanceof SourceError) throw error;
      if (this.#stopping.signal.aborted) throw new SourcesStoppingError('The server is stopping.');
      throw error;
    }
    // Stopping may have begun while the folder was moved: it must not be stored then.
    if (this.#stopping.signal.aborted) {
      await rm(this.pathOf(id), { recursive: true, force: true });
      throw new SourcesStoppingError('The server is stopping.');
    }
    return { id, ...result };
  }

  #throwIfStopping(): void {
    if (this.#stopping.signal.aborted) throw new SourcesStoppingError('The server is stopping.');
  }

  /**
   * Folders without a record and records without a folder both come from an interrupted change.
   * Only folders named like a generated source id are considered: any other entry was not made
   * by this service and is left alone.
   */
  async #recover(): Promise<void> {
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    await rm(join(this.#dir, STAGING), { recursive: true, force: true });
    const known = new Set(this.#store.sources.ids());
    const entries = await readdir(this.#dir, { withFileTypes: true });
    const present = new Set(
      entries
        .filter((entry) => entry.isDirectory() && SourceIdSchema.safeParse(entry.name).success)
        .map((entry) => entry.name),
    );
    for (const name of present) {
      if (!known.has(name)) await rm(this.pathOf(name), { recursive: true, force: true });
    }
    const missing = [...known].filter((id) => !present.has(id));
    if (missing.length > 0) {
      this.#store.transaction(() => missing.forEach((id) => this.#store.sources.delete(id)));
    }
  }

  #track<T>(work: Promise<T>): Promise<T> {
    this.#active.add(work);
    void work.then(
      () => this.#active.delete(work),
      () => this.#active.delete(work),
    );
    return work;
  }
}
