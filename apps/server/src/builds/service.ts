import { randomBytes } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, realpath, rm, type FileHandle } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import {
  ManifestError,
  MANIFEST_FILE,
  parseManifest,
  RelativePathSchema,
  SourceIdSchema,
  type Build,
  type BuildFailure,
  type BuildLog,
  type Manifest,
} from '@its-hosted/contracts';
import type { Clock } from '../clock.js';
import { assertValidInstanceId, ownLabels } from '../engine/labels.js';
import { NAME_PATTERN } from '../engine/spec.js';
import type { BuildEnd, BuildRecord, StoredLog } from '../store/builds.js';
import type { Store } from '../store/store.js';
import type { SystemInfo } from '../system.js';
import { BuildError, type Builder, type BuildJob } from './builder.js';
import { copyFolder, NotPlainError, openFolder, openUnder } from './source-files.js';
import { BoundedLog, MAX_LOG_BYTES, summarizeFailure } from './log.js';

const MIB = 1024 * 1024;
/** `its-hosted.yaml` larger than this is not read. */
const MAX_MANIFEST_BYTES = 256 * 1024;
/** Names the folder of one copy, inside the folder of the copies. */
const COPY_PREFIX = 'context-';
const FINISHED = new Set<Build['status']>(['succeeded', 'failed', 'cancelled']);
const INTERRUPTED_MESSAGE = 'The server stopped before the build finished.';
const UNSTORED_LOG = '[its-hosted: the log of this build could not be stored]\n';

export function newBuildId(): string {
  return `bld_${randomBytes(16).toString('hex')}`;
}

/**
 * The image tag of one build. `_` cannot appear in names, so two apps never share a tag. It ends
 * with the 128 random bits of the build's id, so no image can have it before the build: loading
 * the result never takes a tag away from an image of someone else, or of an earlier build.
 */
export function imageName(
  instanceId: string,
  app: string,
  service: string,
  release: string,
  buildId: string,
): string {
  return `its-hosted-${instanceId}/${app}_${service}:${release}-${buildId.replace('bld_', '')}`;
}

export interface BuildSettings {
  /** Builds that may run at the same time. */
  concurrency: number;
  /** A build does not start with less free disk than this. */
  minFreeDiskBytes: number;
  /** Size of a stored log. Defaults to 1 MiB. */
  maxLogBytes?: number;
}

/** Called with errors nobody handled and failed prunes. Log only `describeError(error)`. */
export type BuildErrorHandler = (error: unknown) => void;

export interface BuildServiceOptions {
  store: Store;
  clock: Clock;
  system: SystemInfo;
  builder: Builder;
  instanceId: string;
  /**
   * The folder of the uploaded sources, set by the admin. A source is its subfolder named by its
   * id, which must be a folder itself, not a link.
   */
  sourcesDir: string;
  /**
   * Where the private copy of what each build reads is made, outside the folder of the sources.
   * Defaults to the temporary folder of the system.
   */
  copiesDir?: string;
  settings: BuildSettings;
  onUnexpectedError?: BuildErrorHandler;
}

export interface BuildRequest {
  /** The manifest of the source, from `readManifest`. */
  manifest: Manifest;
  service: string;
  release: string;
  sourceId: string;
  createdBy: string | null;
}

/** The server is stopping: no build is queued and running ones end as `interrupted`. */
export class BuildsStoppingError extends Error {
  override readonly name = 'BuildsStoppingError';
}

class BuildCancelledError extends Error {
  override readonly name = 'BuildCancelledError';
}

/**
 * The state of a build could not be stored: its result, even without its log, or its move from
 * `queued` to `running`. The queue stops: no build starts, none is queued, and waiting for one that
 * is not running fails, until the server restarts, fails a build left `running` with `interrupted`
 * and runs the queue again.
 */
export class BuildQueueFailedError extends Error {
  override readonly name = 'BuildQueueFailedError';

  constructor() {
    super(
      'The build queue stopped because the state of a build could not be stored. Restart the server.',
    );
  }
}

/** How a build ended, before the time is set. */
type Outcome = Omit<BuildEnd, 'finishedAt'>;

interface RunningBuild {
  controller: AbortController;
  log: BoundedLog;
  done: Promise<void>;
}

export function toBuild(record: BuildRecord): Build {
  const build: Build = {
    id: record.id,
    app: record.app,
    release: record.release,
    service: record.service,
    sourceId: record.sourceId,
    image: record.image,
    status: record.status,
    createdAt: record.createdAt,
  };
  if (record.imageId !== null) build.imageId = record.imageId;
  if (record.startedAt !== null) build.startedAt = record.startedAt;
  if (record.finishedAt !== null) build.finishedAt = record.finishedAt;
  if (record.status === 'failed') {
    build.error = {
      code: record.errorCode ?? 'internal',
      message: record.errorMessage ?? 'The build failed.',
    };
  }
  if (record.failure !== null) build.failure = record.failure;
  return build;
}

/** The build context and Dockerfile, as paths inside the project, or undefined if they leave it. */
function confinedPaths(path: string, dockerfile: string): { context: string; file: string } | null {
  if (!RelativePathSchema.safeParse(path).success) return null;
  if (!RelativePathSchema.safeParse(dockerfile).success) return null;
  const context = posix.normalize(path);
  const file = posix.normalize(posix.join(context, dockerfile));
  for (const value of [context, file]) {
    if (value === '..' || value.startsWith('../') || value.startsWith('/')) return null;
  }
  return { context, file };
}

/**
 * A stored queue of image builds. At most `concurrency` run at once, in the order they were
 * requested; the others stay `queued`, also across a restart. A build that was running when the
 * previous server stopped fails with `interrupted`.
 *
 * `enqueue` and `cancel` are synchronous so a route can call them inside `reply.audited`: their
 * effects outside the store (starting or aborting a build) only happen once that is committed.
 * Status changes of a running build are internal bookkeeping and have no audit record.
 */
export class BuildService {
  readonly #store: Store;
  readonly #clock: Clock;
  readonly #system: SystemInfo;
  readonly #builder: Builder;
  readonly #instanceId: string;
  readonly #sourcesDir: string;
  readonly #copiesDir: string;
  readonly #settings: Required<BuildSettings>;
  readonly #onUnexpectedError: BuildErrorHandler;
  readonly #running = new Map<string, RunningBuild>();
  readonly #waiters = new Map<string, Set<() => void>>();
  /** Set once the state of a build could not be stored: the queue then stays stopped. */
  #failed: BuildQueueFailedError | undefined;
  readonly #stopping = new AbortController();
  #starting: Promise<void> | undefined;
  #started = false;
  #pumpScheduled = false;

  constructor(options: BuildServiceOptions) {
    assertValidInstanceId(options.instanceId);
    if (!Number.isInteger(options.settings.concurrency) || options.settings.concurrency < 1) {
      throw new TypeError('Build concurrency must be a positive integer.');
    }
    this.#store = options.store;
    this.#clock = options.clock;
    this.#system = options.system;
    this.#builder = options.builder;
    this.#instanceId = options.instanceId;
    this.#sourcesDir = options.sourcesDir;
    this.#copiesDir = options.copiesDir ?? tmpdir();
    this.#settings = { maxLogBytes: MAX_LOG_BYTES, ...options.settings };
    this.#onUnexpectedError = options.onUnexpectedError ?? (() => {});
  }

  /**
   * Waits until the builder has ended what the previous process left running, fails those builds
   * and starts the queue. Until then no build starts, so a leftover never runs beside a new one.
   */
  start(): Promise<void> {
    this.#starting ??= this.#start();
    return this.#starting;
  }

  async #start(): Promise<void> {
    if (this.#stopping.signal.aborted) return;
    try {
      await this.#builder.recover(this.#stopping.signal);
      await this.#removeCopies();
    } catch (error) {
      if (this.#stopping.signal.aborted) return;
      throw error;
    }
    if (this.#stopping.signal.aborted) return;
    const interrupted = this.#store.transaction(() =>
      this.#store.builds.interruptRunning(this.#now()),
    );
    // Waiters may have come before the recovery ended: these builds never run again.
    for (const id of interrupted) this.#notify(id);
    this.#started = true;
    this.#schedulePump();
  }

  /**
   * Stops the queue and the running builds, and waits until they have ended and their state is
   * stored. Queued builds stay queued for the next start.
   */
  async stop(): Promise<void> {
    const reason = new BuildsStoppingError('The server is stopping.');
    this.#stopping.abort(reason);
    await this.#starting?.catch(() => {});
    for (const running of this.#running.values()) running.controller.abort(reason);
    while (this.#running.size > 0) {
      await Promise.allSettled([...this.#running.values()].map((running) => running.done));
    }
  }

  /** Reads and validates `its-hosted.yaml` of an uploaded source. */
  async readManifest(sourceId: string): Promise<Manifest> {
    if (!SourceIdSchema.safeParse(sourceId).success || !this.#store.sources.get(sourceId)) {
      throw new BuildError('not_found', 'There is no source with this id.');
    }
    const root = await this.#openSource(sourceId);
    let text: string;
    try {
      // Opened without following a link, and checked on what was opened.
      const file = await openUnder(root, MANIFEST_FILE, 'file');
      try {
        const stats = await file.stat();
        if (stats.size > MAX_MANIFEST_BYTES) {
          throw new BuildError('invalid_manifest', `${MANIFEST_FILE} is larger than 256 KiB.`);
        }
        const buffer = Buffer.alloc(MAX_MANIFEST_BYTES + 1);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        if (bytesRead > MAX_MANIFEST_BYTES) {
          throw new BuildError('invalid_manifest', `${MANIFEST_FILE} is larger than 256 KiB.`);
        }
        text = buffer.subarray(0, bytesRead).toString('utf8');
      } finally {
        await file.close();
      }
    } catch (error) {
      if (error instanceof BuildError) throw error;
      throw new BuildError('invalid_manifest', `The source has no ${MANIFEST_FILE} file.`);
    } finally {
      await root.close();
    }
    try {
      return parseManifest(text);
    } catch (error) {
      if (error instanceof ManifestError) throw new BuildError('invalid_manifest', error.message);
      throw error;
    }
  }

  /**
   * Queues the build of one service of a source. Synchronous: run it inside `reply.audited`. Keeps
   * the source for another 24 hours. Refuses a Dockerfile or context outside the source.
   */
  enqueue(request: BuildRequest): Build {
    if (this.#stopping.signal.aborted) throw new BuildsStoppingError('The server is stopping.');
    if (this.#failed !== undefined) throw this.#failed;
    if (!NAME_PATTERN.test(request.release)) throw new TypeError('The release name is not valid.');
    const app = request.manifest.name;
    const service = Object.hasOwn(request.manifest.services, request.service)
      ? request.manifest.services[request.service]
      : undefined;
    if (service === undefined || !NAME_PATTERN.test(request.service)) {
      throw new BuildError('invalid_manifest', 'The manifest has no service with this name.');
    }
    if (!NAME_PATTERN.test(app)) {
      throw new BuildError(
        'invalid_manifest',
        'App and service names must end with a letter or a digit to name an image.',
      );
    }
    if (confinedPaths(service.path, service.dockerfile) === null) {
      throw new BuildError(
        'invalid_manifest',
        `The Dockerfile and the build context of service ${request.service} must be inside the source.`,
      );
    }
    const now = this.#now();
    if (!this.#store.sources.markUsed(request.sourceId, now)) {
      throw new BuildError('not_found', 'There is no source with this id.');
    }
    const id = newBuildId();
    this.#store.builds.insert({
      id,
      app,
      release: request.release,
      service: request.service,
      sourceId: request.sourceId,
      context: service.path,
      dockerfile: service.dockerfile,
      image: imageName(this.#instanceId, app, request.service, request.release, id),
      createdBy: request.createdBy,
      createdAt: now,
    });
    this.#schedulePump();
    return this.#getOrThrow(id);
  }

  /**
   * Cancels a build. A queued one is cancelled at once; a running one is stopped once this is
   * committed, and is `cancelled` when its process has ended. Synchronous, like `enqueue`.
   * Returns undefined if there is no such build.
   */
  cancel(id: string): Build | undefined {
    const record = this.#store.builds.get(id);
    if (record === undefined) return undefined;
    if (record.status === 'queued') {
      this.#store.builds.cancelQueued(id, this.#now());
      this.#afterCommit(() => this.#notify(id));
    } else if (record.status === 'running' && this.#store.builds.requestCancel(id)) {
      this.#afterCommit(() => {
        if (this.#store.builds.get(id)?.cancelRequested !== true) return;
        this.#running.get(id)?.controller.abort(new BuildCancelledError('Cancelled.'));
      });
    }
    return this.#getOrThrow(id);
  }

  get(id: string): Build | undefined {
    const record = this.#store.builds.get(id);
    return record === undefined ? undefined : toBuild(record);
  }

  /** The log of a build: what it printed so far while it runs, the stored log once it ended. */
  log(id: string): BuildLog | undefined {
    const record = this.#store.builds.get(id);
    if (record === undefined) return undefined;
    const live = this.#running.get(id);
    const stored = live === undefined ? this.#store.builds.log(id) : live.log.snapshot();
    return {
      buildId: id,
      status: record.status,
      untrusted: true,
      text: stored?.text ?? '',
      omittedBytes: stored?.omittedBytes ?? 0,
    };
  }

  /**
   * Resolves with the build once it has ended. Rejects with the signal's reason on abort, and with
   * `BuildQueueFailedError` if the queue stopped while the build was not running. A build that was
   * running when the queue stopped is still waited for: it ends and is stored, or fails then.
   */
  wait(id: string, signal: AbortSignal): Promise<Build> {
    return new Promise((resolvePromise, reject) => {
      const check = (): boolean => {
        const build = this.get(id);
        if (build === undefined)
          reject(new BuildError('not_found', 'There is no build with this id.'));
        else if (FINISHED.has(build.status)) resolvePromise(build);
        else if (this.#failed !== undefined && !this.#running.has(id)) reject(this.#failed);
        else return false;
        return true;
      };
      if (signal.aborted) return reject(signal.reason);
      if (check()) return;
      const waiters = this.#waiters.get(id) ?? new Set();
      this.#waiters.set(id, waiters);
      const cleanup = (): void => {
        waiters.delete(listener);
        if (waiters.size === 0) this.#waiters.delete(id);
        signal.removeEventListener('abort', onAbort);
      };
      const listener = (): void => {
        if (check()) cleanup();
      };
      const onAbort = (): void => {
        cleanup();
        reject(signal.reason);
      };
      waiters.add(listener);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * Deletes the builds of a release and their logs, when the release is removed. Synchronous: run
   * it in the transaction that removes the release. Its builds must have ended.
   */
  removeRelease(app: string, release: string): number {
    if (this.#store.builds.unfinishedInRelease(app, release) > 0) {
      throw new Error('The release still has builds that have not ended. Cancel them first.');
    }
    return this.#store.builds.deleteRelease(app, release);
  }

  #getOrThrow(id: string): Build {
    const build = this.get(id);
    if (build === undefined) throw new Error(`Build ${id} was not stored.`);
    return build;
  }

  /** Runs `effect` after the current synchronous work, and so after its transaction ended. */
  #afterCommit(effect: () => void): void {
    void Promise.resolve()
      .then(effect)
      .catch((error: unknown) => this.#onUnexpectedError(error));
  }

  #schedulePump(): void {
    if (this.#pumpScheduled) return;
    this.#pumpScheduled = true;
    this.#afterCommit(() => {
      this.#pumpScheduled = false;
      this.#pump();
    });
  }

  /**
   * Starts queued builds while there is room. When a build cannot be moved from `queued` to
   * `running`, the queue stops (`BuildQueueFailedError`) rather than leave it queued with nothing
   * that would try again, and every waiter of a build that is not running learns it at once.
   */
  #pump(): void {
    if (!this.#started || this.#stopping.signal.aborted || this.#failed !== undefined) return;
    try {
      while (this.#running.size < this.#settings.concurrency) {
        const next = this.#store.transaction(() => {
          const queued = this.#store.builds.nextQueued();
          if (queued !== undefined) this.#store.builds.markRunning(queued.id, this.#now());
          return queued;
        });
        if (next === undefined) return;
        this.#launch(next);
      }
    } catch (error) {
      this.#onUnexpectedError(error);
      this.#stopQueue();
    }
  }

  /** Stops the queue for good and settles every waiter of a build that is not running. */
  #stopQueue(): void {
    this.#failed = new BuildQueueFailedError();
    this.#onUnexpectedError(this.#failed);
    for (const id of [...this.#waiters.keys()]) this.#notify(id);
  }

  #launch(record: BuildRecord): void {
    const controller = new AbortController();
    const log = new BoundedLog(this.#settings.maxLogBytes);
    const done = this.#execute(record, controller.signal, log)
      .catch((error: unknown): Outcome => {
        this.#onUnexpectedError(error);
        return { status: 'failed', errorCode: 'internal', errorMessage: 'The build failed.' };
      })
      .then((end) => this.#settle(record, end, log))
      .finally(() => {
        this.#running.delete(record.id);
        if (this.#failed === undefined) {
          this.#notify(record.id);
          this.#schedulePump();
        } else {
          // Every waiter, of this build or of one that will not start now, learns it at once.
          for (const id of [...this.#waiters.keys()]) this.#notify(id);
        }
      });
    this.#running.set(record.id, { controller, log, done });
  }

  /**
   * Runs one build under one deadline: the disk checks, the preparation of the
   * builder, the copy of the context, the build and the prune after it share the time limit. `signal` aborts on a cancellation or a stop.
   */
  async #execute(record: BuildRecord, signal: AbortSignal, log: BoundedLog): Promise<Outcome> {
    const onOutput = (chunk: Buffer): void => log.append(chunk);
    const deadline = this.#builder.startDeadline(signal);
    const limited = deadline.signal;
    let outcome: Outcome;
    let built = false;
    let context: FileHandle | undefined;
    let copy: string | undefined;
    try {
      const source = await this.#openContext(record);
      context = source.context;
      // Disk first: preparing may create the builder and pull its image. The prune it may need
      // never creates anything.
      await this.#checkDisk(limited);
      await this.#builder.prepare({ signal: limited, onOutput });
      // Again right before the build: the image and state volume the preparation may have added
      // can take what was left above the minimum.
      await this.#checkDisk(limited);
      copy = await this.#newCopy();
      await this.#copy(record, context, copy, limited);
      // The copy may be on the same disk.
      await this.#checkDisk(limited);
      built = true;
      const job: BuildJob = {
        context: copy,
        dockerfile: join(copy, source.dockerfile),
        image: record.image,
        labels: ownLabels(this.#instanceId, {
          app: record.app,
          release: record.release,
          service: record.service,
        }),
      };
      const { imageId } = await this.#builder.build(job, { signal: limited, onOutput });
      // A build whose deadline passed while its result was collected did not succeed.
      limited.throwIfAborted();
      outcome = { status: 'succeeded', imageId };
    } catch (error) {
      outcome = this.#failure(error, signal);
      built &&= outcome.errorCode === 'build_failed' || outcome.errorCode === 'build_timeout';
    } finally {
      await context?.close();
      if (copy !== undefined) await this.#removeCopy(copy);
    }
    // Each build adds to the cache: bring it back under its limit, within what is left of the
    // deadline. A prune the deadline stops does not change how the build ended.
    try {
      if (built && !limited.aborted) await this.#prune(limited);
    } finally {
      deadline.clear();
    }
    // A cancellation or a stop that came while cleaning up decides how the build ended.
    return signal.aborted ? this.#aborted(signal) : outcome;
  }

  #failure(error: unknown, signal: AbortSignal): Outcome {
    if (signal.aborted) return this.#aborted(signal);
    if (error instanceof BuildError) {
      return { status: 'failed', errorCode: error.code, errorMessage: error.message };
    }
    this.#onUnexpectedError(error);
    return { status: 'failed', errorCode: 'internal', errorMessage: 'The build failed.' };
  }

  #aborted(signal: AbortSignal): Outcome {
    return signal.reason instanceof BuildCancelledError
      ? { status: 'cancelled' }
      : { status: 'failed', errorCode: 'interrupted', errorMessage: INTERRUPTED_MESSAGE };
  }

  /**
   * Stores how the build ended. When that fails, it is stored once more without the log and
   * with only the service in the failure summary, with a line that says the log is missing. When that fails too, the queue
   * stops (`BuildQueueFailedError`), so its memory never disagrees with the store for long.
   */
  #settle(record: BuildRecord, outcome: Outcome, log: BoundedLog): void {
    try {
      log.end();
      const stored = log.snapshot();
      const failure = summarizeFailure(record.service, log.failingStep, stored.text);
      this.#finish(record, outcome, stored, failure);
      return;
    } catch (error) {
      this.#onUnexpectedError(error);
    }
    const unknown = summarizeFailure(record.service, null, '');
    try {
      this.#finish(record, outcome, { text: UNSTORED_LOG, omittedBytes: 0 }, unknown);
      return;
    } catch (error) {
      this.#onUnexpectedError(error);
    }
    try {
      this.#finish(record, outcome, undefined, unknown);
    } catch (error) {
      this.#onUnexpectedError(error);
      this.#failed ??= new BuildQueueFailedError();
      this.#onUnexpectedError(this.#failed);
    }
  }

  /** Stores the end of a build. Every failed build keeps `failure`; one cancelled meanwhile does not. */
  #finish(
    record: BuildRecord,
    outcome: Outcome,
    stored: StoredLog | undefined,
    failure: BuildFailure,
  ): void {
    this.#store.transaction(() => {
      // A cancellation committed before the build ended wins, even if its abort has not run yet.
      const end: Outcome =
        this.#store.builds.get(record.id)?.cancelRequested === true
          ? { status: 'cancelled' }
          : outcome;
      const summarized = end.status === 'failed' ? { failure } : {};
      this.#store.builds.finish(
        record.id,
        { ...end, ...summarized, finishedAt: this.#now() },
        stored,
      );
    });
  }

  /**
   * Opens the build context of a source and checks its Dockerfile, neither reached through a link.
   * The open folder is the one that was checked, whatever is put in its place later.
   */
  async #openContext(record: BuildRecord): Promise<{ context: FileHandle; dockerfile: string }> {
    const used = this.#store.transaction(() =>
      this.#store.sources.markUsed(record.sourceId, this.#now()),
    );
    if (!used) throw new BuildError('not_found', 'The source of this build was removed.');
    if (confinedPaths(record.context, record.dockerfile) === null) {
      throw new BuildError(
        'invalid_manifest',
        `The Dockerfile and the build context of service ${record.service} must be inside the source.`,
      );
    }
    const refuse = (what: string) => (error: unknown) => {
      if (!(error instanceof NotPlainError)) throw error;
      throw new BuildError('invalid_manifest', what);
    };
    const root = await this.#openSource(record.sourceId);
    let context: FileHandle;
    try {
      context = await openUnder(root, record.context, 'folder').catch(
        refuse(`The build context of service ${record.service} is not a folder of the source.`),
      );
    } finally {
      await root.close();
    }
    try {
      const file = await openUnder(context, record.dockerfile, 'file').catch(
        refuse(`The Dockerfile of service ${record.service} is not a file of the source.`),
      );
      await file.close();
    } catch (error) {
      await context.close();
      throw error;
    }
    return { context, dockerfile: posix.normalize(record.dockerfile) };
  }

  /**
   * Copies the build context to a folder only the server's user can enter. Docker reads the copy
   * by its path, so changing the uploaded source after it was checked changes nothing it reads.
   */
  async #copy(
    record: BuildRecord,
    context: FileHandle,
    copy: string,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      await copyFolder(context, copy, signal);
    } catch (error) {
      if (error instanceof NotPlainError) {
        throw new BuildError(
          'invalid_manifest',
          `The build context of service ${record.service} has something that is not a regular file or folder.`,
        );
      }
      if ((error as NodeJS.ErrnoException).code === 'ENOSPC') {
        throw new BuildError('low_disk', 'There is no room for the temporary copy of the source.');
      }
      throw error;
    }
  }

  /** The folder of this installation's copies. Only the server's user can enter it. */
  get #copiesRoot(): string {
    return join(this.#copiesDir, `its-hosted-${this.#instanceId}`);
  }

  /** True when the folder of the copies is the server's own: only it can have put anything there. */
  async #ownsCopiesRoot(): Promise<boolean> {
    const stats = await lstat(this.#copiesRoot).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    return (
      stats !== undefined &&
      stats.isDirectory() &&
      stats.uid === process.getuid?.() &&
      (stats.mode & 0o077) === 0
    );
  }

  /** A new folder for one copy. Never uses a folder that others may have made or can enter. */
  async #newCopy(): Promise<string> {
    await mkdir(this.#copiesRoot, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') throw error;
    });
    if (!(await this.#ownsCopiesRoot())) {
      throw new BuildError(
        'builder_conflict',
        `The folder its-hosted-${this.#instanceId} in the temporary folder is not private to the server. Remove it.`,
      );
    }
    return mkdtemp(join(this.#copiesRoot, COPY_PREFIX));
  }

  /** Removes the copies a previous process left. Called once nothing it started runs any more. */
  async #removeCopies(): Promise<void> {
    if (!(await this.#ownsCopiesRoot())) return;
    for (const entry of await readdir(this.#copiesRoot)) {
      if (entry.startsWith(COPY_PREFIX)) await this.#removeCopy(join(this.#copiesRoot, entry));
    }
  }

  /** A copy that cannot be removed does not change how its build ended. The next start tries again. */
  async #removeCopy(copy: string): Promise<void> {
    try {
      await rm(copy, { recursive: true, force: true });
    } catch (error) {
      this.#onUnexpectedError(error);
    }
  }

  /**
   * Opens the folder of a source: the subfolder named by its id of the sources folder, itself a
   * folder and not a link, so nothing under it is outside the sources folder.
   */
  async #openSource(sourceId: string): Promise<FileHandle> {
    const missing = new BuildError(
      'not_found',
      'The source of this build is not a folder of the uploads.',
    );
    if (!SourceIdSchema.safeParse(sourceId).success) throw missing;
    let base: FileHandle | undefined;
    try {
      // Only the folder the admin configured may be a link.
      base = await openFolder(await realpath(this.#sourcesDir));
      return await openUnder(base, sourceId, 'folder');
    } catch (error) {
      if (error instanceof NotPlainError) throw missing;
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw missing;
      throw error;
    } finally {
      await base?.close();
    }
  }

  /** Refuses to build on a nearly full disk, after trying to make room in the build cache. */
  async #checkDisk(signal: AbortSignal): Promise<void> {
    const minimum = this.#settings.minFreeDiskBytes;
    if (this.#system.disk().freeBytes >= minimum) return;
    await this.#prune(signal);
    signal.throwIfAborted();
    if (this.#system.disk().freeBytes >= minimum) return;
    throw new BuildError(
      'low_disk',
      `Free disk space is under the minimum of ${Math.round(minimum / MIB)} MiB for builds.`,
    );
  }

  async #prune(signal: AbortSignal): Promise<void> {
    try {
      await this.#builder.prune(signal);
    } catch (error) {
      if (!signal.aborted) this.#onUnexpectedError(error);
    }
  }

  #notify(id: string): void {
    for (const listener of [...(this.#waiters.get(id) ?? [])]) listener();
  }

  #now(): string {
    return this.#clock.now().toISOString();
  }
}
