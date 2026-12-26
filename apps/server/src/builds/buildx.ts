import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { LABELS } from '../engine/labels.js';
import {
  BuildError,
  type BuiltImage,
  type BuildJob,
  type BuildOptions,
  type Builder,
  type Deadline,
} from './builder.js';

/** Timers, injected so tests never wait. Returns a function that cancels the timer. */
export interface Timers {
  setTimeout(callback: () => void, ms: number): () => void;
}

export const systemTimers: Timers = {
  setTimeout: (callback, ms) => {
    const timer = setTimeout(callback, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

/** The longest delay a Node timer keeps: a longer one fires after about 1 ms. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** Docker's default CPU period, in microseconds. The quota is a share of it. */
const CPU_PERIOD = 100_000;
const MIB = 1024 * 1024;
/** Time a process gets to end after `SIGTERM`, before it is killed. */
export const KILL_GRACE_MS = 3_000;
/** How often `recover` looks again at a command a previous server left running. */
export const RECOVER_POLL_MS = 100;
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
/** Most of the output of a command whose output is read, such as `buildx ls`. */
const MAX_CAPTURE_BYTES = 4 * MIB;
const LOCK_FILE = /^[0-9a-f]{32}\.lock$/;
const SQLITE_BUSY = 5;
const CONTAINER_ID = /^[0-9a-f]{64}$/;
/**
 * The BuildKit image buildx uses by default. The server pulls this tag from its registry when it
 * creates its BuildKit container, and then uses only the digest the registry reported: a local
 * image given this tag is never run.
 */
export const BUILDKIT_IMAGE = 'moby/buildkit:buildx-stable-1';
const BUILDKIT_REPOSITORY = 'moby/buildkit';
/** The line of `docker image pull` that reports the digest of what the registry sent. */
const PULLED_DIGEST = /^Digest: (sha256:[0-9a-f]{64})$/m;
const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** The BuildKit image by the digest the registry reported, which no local tag can change. */
export function pinnedImage(digest: string): string {
  if (!DIGEST.test(digest)) throw new TypeError('The digest of the BuildKit image is not valid.');
  return `${BUILDKIT_REPOSITORY}@${digest}`;
}

/**
 * What the server recorded when it created its BuildKit container: the container's id, the image
 * it was created from, by digest, and that image's immutable id.
 */
export interface BuilderRecord {
  id: string;
  image: string;
  imageId: string;
  /** The entrypoint of that image, which the container must keep. */
  entrypoint: string[] | null;
}
/** Where BuildKit keeps its state and cache, in a volume of its own. */
const BUILDKIT_STATE_DIR = '/var/lib/buildkit';
/**
 * The only buildkitd flag buildx may store on a builder created without any. The server's builder
 * uses the `remote` driver, which starts nothing, so the flag would have no effect.
 */
const DEFAULT_BUILDKITD_FLAGS = ['--allow-insecure-entitlement=network.host'];
/** Network modes Docker reports for a container created without one. */
const DEFAULT_NETWORK_MODES = new Set(['', 'default', 'bridge']);
const DEFAULT_IPC_MODES = new Set(['', 'private', 'shareable']);
/** How often a started BuildKit container is asked whether it answers, and the step between waits. */
export const READY_TRIES = 15;
export const READY_POLL_MS = 120;
/** Characters of the container id in the name of the buildx builder that points at it. */
const BUILDER_ID_CHARS = 12;

/**
 * Variables the Docker CLI may need. Nothing else of the server's environment reaches it, so a
 * value meant for the server never reaches a build either. `BUILDX_CONFIG` is always the server's
 * own folder, never the one of the environment.
 */
const PASSED_ENV = [
  'PATH',
  'HOME',
  'TMPDIR',
  'DOCKER_HOST',
  'DOCKER_CONFIG',
  'DOCKER_CONTEXT',
  'DOCKER_CERT_PATH',
  'DOCKER_TLS_VERIFY',
] as const;

/**
 * Runs one Docker CLI call for the server, as `node -e RUNNER <lock> <server pid> <grace ms>
 * <binary> <args...>`. It leads the process group of the call and holds an exclusive lock on `<lock>` until
 * it exits, so a later server can tell whether the call still runs. When the server goes away
 * without stopping the call, even killed, its end of the runner's standard input closes: the runner
 * then stops the group with `SIGTERM` and kills it after the grace time. If the server had already
 * gone before the lock was taken, the CLI is never started. When the CLI ends, for any reason, the
 * runner kills what is left of the group together with itself, so the lock is never free while a
 * process of the call may still work. The runner prints nothing: its output is the CLI's. The exit
 * code of the CLI, or a failure of the runner, is reported on file descriptor 3.
 */
export const RUNNER = `'use strict';
const { spawn } = require('node:child_process');
const { writeSync } = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const [lockFile, serverPid, graceMs, binary, ...args] = process.argv.slice(1);
const report = (text) => {
  try { writeSync(3, text); } catch {}
};
const killGroup = (signal) => {
  try { process.kill(-process.pid, signal); } catch {}
};
// The server signals the whole group: the CLI decides when to end, and this runner follows it.
process.on('SIGTERM', () => {});
let lock;
try {
  lock = new DatabaseSync(lockFile, { timeout: 0 });
  lock.exec('BEGIN EXCLUSIVE');
} catch {
  report('runner_failed');
  process.exit(70);
}
if (process.ppid !== Number(serverPid)) process.exit(70);
let orphaned = false;
const child = spawn(binary, args, { stdio: ['ignore', 'inherit', 'inherit'] });
child.once('error', () => {
  report('spawn_failed');
  process.exit(70);
});
child.once('exit', (code) => {
  // Reported first: ending the group ends this runner too. Whatever the CLI left behind, even if
  // it ignores SIGTERM, is killed by the same signal that releases the lock, never after it.
  report('exit:' + (code ?? 1));
  // Also keeps the lock referenced, so it is held until then.
  if (lock.isOpen) killGroup('SIGKILL');
  process.exit(code ?? 1);
});
const orphan = () => {
  if (orphaned) return;
  orphaned = true;
  killGroup('SIGTERM');
  setTimeout(() => killGroup('SIGKILL'), Number(graceMs));
};
process.stdin.once('end', orphan);
process.stdin.once('error', orphan);
process.stdin.resume();
`;

export interface BuilderLimits {
  /** CPUs the BuildKit container may use. */
  cpus: number;
  /** Memory of the BuildKit container, without swap. */
  memoryMiB: number;
  /**
   * Longest time one build may take, from the first check of the builder to the prune after it,
   * all commands together.
   */
  timeoutMs: number;
  /** Size the build cache is pruned to. */
  cacheMaxBytes: number;
}

export interface BuildxOptions {
  instanceId: string;
  limits: BuilderLimits;
  /**
   * A folder of the server, used only by this builder, where each running command holds a lock.
   * Absolute. A later server reads it in `recover`.
   */
  runDir: string;
  /**
   * A folder of the server, used only by this builder and readable only by its owner: it keeps the
   * id of the BuildKit container the server created and the buildx configuration (`BUILDX_CONFIG`)
   * whose builder points at that id. Absolute.
   */
  stateDir: string;
  /** The Docker CLI. Defaults to `docker` on the `PATH`; tests use a fake binary. */
  binary?: string;
  timers?: Timers;
  /** Where the allowed variables are read from. Defaults to the server's environment. */
  env?: NodeJS.ProcessEnv;
}

interface Run {
  exitCode: number | null;
  /** Standard output, when it was asked for. */
  stdout: string;
}

interface RunOptions {
  signal: AbortSignal;
  /** Receives both output streams. Without it, standard output is returned and the rest dropped. */
  onOutput?: (chunk: Buffer) => void;
  /**
   * Returns what the command did even when the signal aborted after it ended, so the caller can
   * keep track of what it created before it throws the reason.
   */
  keepResult?: boolean;
}

/** A builder as `docker buildx ls --format json` describes it. Only the fields that are checked. */
interface ListedBuilder {
  Name?: unknown;
  Driver?: unknown;
  Nodes?: unknown;
}

interface ListedNode {
  Name?: unknown;
  Endpoint?: unknown;
  Flags?: unknown;
  DriverOpts?: unknown;
  Files?: unknown;
}

/** A container as `docker container inspect` describes it. Only the fields that are checked. */
interface ContainerInfo {
  Id?: unknown;
  Name?: unknown;
  /** The immutable id of the image the container runs. */
  Image?: unknown;
  State?: { Running?: unknown } | null;
  Config?: { Image?: unknown; Entrypoint?: unknown; Cmd?: unknown; Labels?: unknown } | null;
  HostConfig?: {
    Memory?: unknown;
    MemorySwap?: unknown;
    CpuPeriod?: unknown;
    CpuQuota?: unknown;
    Binds?: unknown;
    CapAdd?: unknown;
    Devices?: unknown;
    VolumesFrom?: unknown;
    NetworkMode?: unknown;
    PidMode?: unknown;
    IpcMode?: unknown;
    UTSMode?: unknown;
  } | null;
  Mounts?: unknown;
}

interface ContainerMount {
  Type?: unknown;
  Destination?: unknown;
}

const isEmpty = (value: unknown): boolean =>
  value === undefined || value === null || (Array.isArray(value) && value.length === 0);

const isEmptyObject = (value: unknown): boolean =>
  value === undefined ||
  value === null ||
  (typeof value === 'object' && Object.keys(value).length === 0);

/** An entrypoint as Docker prints it in JSON: a list of strings or null. Undefined otherwise. */
function parseEntrypoint(json: string): string[] | null | undefined {
  try {
    const value: unknown = JSON.parse(json);
    if (value === null) return null;
    if (Array.isArray(value) && value.every((part) => typeof part === 'string')) return value;
  } catch {
    // Not JSON.
  }
  return undefined;
}

/** No buildkitd flags, or only those buildx may store by default. */
const hasDefaultFlags = (value: unknown): boolean =>
  isEmpty(value) || isDeepStrictEqual(value, DEFAULT_BUILDKITD_FLAGS);

/** The digest of the manifest in the file of `--metadata-file`, or undefined when the builder did not report it. */
function manifestDigest(json: string): string | undefined {
  try {
    const digest = (JSON.parse(json) as Record<string, unknown> | null)?.['containerimage.digest'];
    return typeof digest === 'string' && IMAGE_ID.test(digest) ? digest : undefined;
  } catch {
    return undefined;
  }
}

/** `differences` are fixed names of what was checked, never values Docker reported. */
function conflict(container: string, differences: readonly string[] = []): BuildError {
  const which = differences.length === 0 ? '' : ` (${differences.join(', ')})`;
  return new BuildError(
    'builder_conflict',
    `The BuildKit container ${container} is not the one this server created, or its configuration ` +
      `changed${which}. Remove it with docker container rm so the server can create it again.`,
  );
}

/** Waits for `promise`, or throws the reason of `signal` when it aborts first. */
function waitFor(promise: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    void promise.then(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    });
  });
}

/**
 * Runs `docker buildx` with argument arrays, never through a shell, on a BuildKit container that
 * the server creates itself, with CPU and memory limits. No entitlement (`--allow`) is ever granted.
 *
 * The container carries this installation's labels, and its immutable id is recorded in the state
 * folder when it is created. Only the recorded id is ever inspected, started or built on: a
 * container that merely has its name or labels is someone else's and is never started, pruned or
 * removed. Before every build and prune the recorded container is inspected by its id: its name,
 * labels, image, command, limits, mounts and namespaces must be exactly those the server created.
 * Builds and prunes go through a buildx builder with the `remote` driver whose endpoint is
 * `docker-container://<id>`, stored in a buildx configuration only the server can read: buildx
 * reaches BuildKit with `docker exec` on that id, so a container put in place of the checked one is
 * never used. The container's name includes a digest of its limits: changing them creates a new
 * container, and the old one is left for the admin to remove.
 */
export class BuildxBuilder implements Builder {
  /** Names this installation's BuildKit container, with a digest of its limits. */
  readonly name: string;
  readonly #instanceId: string;
  readonly #limits: BuilderLimits;
  readonly #runDir: string;
  readonly #stateDir: string;
  readonly #binary: string;
  readonly #timers: Timers;
  readonly #env: NodeJS.ProcessEnv;
  /** Ends once the check before it has ended: checks run one at a time. */
  #checked: Promise<void> = Promise.resolve();
  /** The buildx builder of the container that passed the last check. */
  #ready: string | undefined;

  constructor(options: BuildxOptions) {
    if (!isAbsolute(options.runDir)) throw new TypeError('The run folder must be absolute.');
    if (!isAbsolute(options.stateDir)) throw new TypeError('The state folder must be absolute.');
    const { timeoutMs } = options.limits;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMER_MS) {
      throw new TypeError(`The build time limit must be between 1 and ${MAX_TIMER_MS} ms.`);
    }
    this.#instanceId = options.instanceId;
    this.#limits = options.limits;
    this.#runDir = options.runDir;
    this.#stateDir = options.stateDir;
    this.#binary = options.binary ?? 'docker';
    this.#timers = options.timers ?? systemTimers;
    const source = options.env ?? process.env;
    this.#env = {
      ...Object.fromEntries(
        PASSED_ENV.flatMap((key) => (source[key] === undefined ? [] : [[key, source[key]]])),
      ),
      BUILDX_CONFIG: join(options.stateDir, 'buildx'),
    };
    const digest = createHash('sha256')
      .update(`${options.limits.cpus}|${options.limits.memoryMiB}`)
      .digest('hex')
      .slice(0, 8);
    this.name = `its-hosted-${options.instanceId}-${digest}`;
  }

  /** The name of the BuildKit container the server creates. */
  get containerName(): string {
    return `${this.name}-buildkit`;
  }

  /** The name of the buildx builder whose endpoint is the container `id`. */
  builderName(id: string): string {
    return `${this.name}-${id.slice(0, BUILDER_ID_CHARS)}`;
  }

  /** Where the id of the BuildKit container is recorded once Docker created it. */
  get recordFile(): string {
    return join(this.#stateDir, `${this.name}.container`);
  }

  /** Arguments that print the full id of the container `id`, or nothing if it no longer exists. */
  containerListArgs(id: string): string[] {
    return [
      'container',
      'ls',
      '--all',
      '--no-trunc',
      '--filter',
      `id=${id}`,
      '--format',
      '{{.ID}}',
    ];
  }

  /** Arguments that print the full id of any container with the BuildKit container's name. */
  namedListArgs(): string[] {
    return [
      'container',
      'ls',
      '--all',
      '--no-trunc',
      '--filter',
      `name=^/?${this.containerName}$`,
      '--format',
      '{{.ID}}',
    ];
  }

  /** Arguments that pull the BuildKit image from its registry, which reports its digest. */
  pullArgs(): string[] {
    return ['image', 'pull', BUILDKIT_IMAGE];
  }

  /** Arguments that print the immutable id of the local image `image`, and its entrypoint. */
  imageArgs(image: string): string[] {
    return ['image', 'inspect', '--format', '{{.Id}} {{json .Config.Entrypoint}}', image];
  }

  /**
   * Arguments that create the BuildKit container from `image`, stopped, and print its id. It runs
   * privileged, as BuildKit needs, with its limits, this installation's labels and a new anonymous
   * volume for its state, which no other container has used.
   */
  createArgs(image: string): string[] {
    const memory = `${this.#limits.memoryMiB}m`;
    return [
      'container',
      'create',
      '--name',
      this.containerName,
      '--label',
      `${LABELS.instance}=${this.#instanceId}`,
      '--label',
      `${LABELS.builder}=${this.name}`,
      '--privileged',
      '--memory',
      memory,
      '--memory-swap',
      memory,
      '--cpu-period',
      String(CPU_PERIOD),
      '--cpu-quota',
      String(Math.round(this.#limits.cpus * CPU_PERIOD)),
      '--mount',
      `type=volume,target=${BUILDKIT_STATE_DIR},volume-label=${LABELS.instance}=${this.#instanceId}`,
      image,
    ];
  }

  /** Arguments that print the configuration Docker reports for the container `id`. */
  containerArgs(id: string): string[] {
    return ['container', 'inspect', '--format', '{{json .}}', id];
  }

  /** Arguments that start the container `id`, after it was checked. */
  startArgs(id: string): string[] {
    return ['container', 'start', id];
  }

  /** Arguments that succeed once BuildKit in the container `id` answers, as buildx waits for it. */
  readyArgs(id: string): string[] {
    return ['container', 'exec', id, 'buildctl', 'debug', 'workers'];
  }

  /** Arguments that describe the stored builders, one JSON object per line. */
  listArgs(): string[] {
    return ['buildx', 'ls', '--format', 'json'];
  }

  /** The endpoint of the buildx builder of the container `id`: buildx runs `docker exec` on it. */
  endpoint(id: string): string {
    return `docker-container://${id}`;
  }

  /** Arguments that store the buildx builder of the container `id`. Nothing is started. */
  builderCreateArgs(id: string): string[] {
    return [
      'buildx',
      'create',
      '--name',
      this.builderName(id),
      '--driver',
      'remote',
      this.endpoint(id),
    ];
  }

  /** Arguments that build one image on `builder` and load it into the engine. */
  buildArgs(builder: string, job: BuildJob, iidFile: string, metadataFile: string): string[] {
    const labels = Object.entries(job.labels)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .flatMap(([key, value]) => ['--label', `${key}=${value}`]);
    return [
      'buildx',
      'build',
      '--builder',
      builder,
      '--file',
      job.dockerfile,
      '--tag',
      job.image,
      ...labels,
      '--load',
      '--progress',
      'plain',
      '--iidfile',
      iidFile,
      '--metadata-file',
      metadataFile,
      job.context,
    ];
  }

  /** Arguments that shrink the build cache of `builder` to its limit. */
  pruneArgs(builder: string): string[] {
    return [
      'buildx',
      'prune',
      '--builder',
      builder,
      '--force',
      '--max-used-space',
      String(this.#limits.cacheMaxBytes),
    ];
  }

  startDeadline(signal: AbortSignal): Deadline {
    const controller = new AbortController();
    const follow = (): void => controller.abort(signal.reason);
    if (signal.aborted) follow();
    else signal.addEventListener('abort', follow, { once: true });
    const seconds = Math.round(this.#limits.timeoutMs / 1000);
    const cancel = this.#timers.setTimeout(() => {
      controller.abort(
        new BuildError('build_timeout', `The build passed its time limit of ${seconds} seconds.`),
      );
    }, this.#limits.timeoutMs);
    return {
      signal: controller.signal,
      clear: () => {
        cancel();
        signal.removeEventListener('abort', follow);
      },
    };
  }

  async prepare(options: BuildOptions): Promise<void> {
    await this.#check(options, true);
  }

  /** Builds on the container that passed the last check, by its id. */
  async build(job: BuildJob, options: BuildOptions): Promise<BuiltImage> {
    const builder = this.#ready;
    if (builder === undefined) {
      throw new BuildError('build_failed', 'The builder was not prepared.');
    }
    options.signal.throwIfAborted();
    const dir = await mkdtemp(join(tmpdir(), 'its-hosted-build-'));
    let imageId: string;
    let imageDigest: string | undefined;
    try {
      const iidFile = join(dir, 'iid');
      const metadataFile = join(dir, 'metadata.json');
      const run = await this.#run(this.buildArgs(builder, job, iidFile, metadataFile), options);
      if (run.exitCode !== 0) throw new BuildError('build_failed', 'The build failed.');
      imageId = (await readFile(iidFile, 'utf8').catch(() => '')).trim();
      // Before the id is judged: a deadline that passed meanwhile is why the build ends.
      options.signal.throwIfAborted();
      if (!IMAGE_ID.test(imageId)) {
        throw new BuildError('build_failed', 'The builder did not report the id of the image.');
      }
      imageDigest = manifestDigest(await readFile(metadataFile, 'utf8').catch(() => ''));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    // The deadline may have passed while the id was read and the folder removed.
    options.signal.throwIfAborted();
    return { imageId, ...(imageDigest === undefined ? {} : { imageDigest }) };
  }

  /**
   * Prunes only a builder that passes the same check as before a build. Without a recorded
   * container, it has nothing to do: nothing is created, so no image is pulled.
   */
  async prune(signal: AbortSignal): Promise<void> {
    const builder = await this.#check({ signal }, false);
    if (builder === undefined) return;
    const run = await this.#run(this.pruneArgs(builder), { signal, onOutput: () => {} });
    if (run.exitCode !== 0) throw new Error('The build cache could not be pruned.');
  }

  /**
   * Waits until every command a previous server left running has ended, then removes its lock.
   * Their runners stop them once that server is gone, within the grace time. A lock that cannot
   * be read fails the start rather than being taken as released.
   */
  async recover(signal: AbortSignal): Promise<void> {
    await mkdir(this.#runDir, { recursive: true, mode: 0o700 });
    for (const entry of await readdir(this.#runDir)) {
      if (!LOCK_FILE.test(entry)) continue;
      const lockFile = join(this.#runDir, entry);
      while (isLocked(lockFile)) await this.#sleep(RECOVER_POLL_MS, signal);
      await removeLock(lockFile);
    }
  }

  /**
   * Checks the recorded BuildKit container, creating it first when there is none and `create` is
   * set, makes sure it runs, and returns the name of the buildx builder that points at its id.
   * Returns undefined when there is no recorded container and none was created. Throws
   * `builder_conflict` when the container differs from what this server creates, or when another
   * container already has its name. Checks run one at a time, so two builds never both create it.
   */
  async #check(options: RunOptions, create: boolean): Promise<string | undefined> {
    const previous = this.#checked;
    let release!: () => void;
    this.#checked = new Promise<void>((resolve) => (release = resolve));
    try {
      await waitFor(previous, options.signal);
      const builder = await this.#checkNow(options, create);
      if (builder !== undefined) this.#ready = builder;
      return builder;
    } finally {
      // A check that gave up waiting lets the next one go only after the one before it ended.
      void previous.then(release);
    }
  }

  async #checkNow(options: RunOptions, create: boolean): Promise<string | undefined> {
    const quiet = { signal: options.signal };
    await mkdir(this.#stateDir, { recursive: true, mode: 0o700 });
    let record = await this.#recorded(quiet);
    if (record === undefined) {
      // Creating the container pulls the BuildKit image: only for a build, never for a prune.
      if (!create) return undefined;
      record = await this.#create(quiet);
    }
    const { id } = record;
    if (!(await this.#isRunning(record, quiet))) {
      const started = await this.#run(this.startArgs(id), quiet);
      if (started.exitCode !== 0) {
        throw new BuildError('build_failed', 'The builder could not be started.');
      }
      await this.#waitReady(id, options.signal);
      if (!(await this.#isRunning(record, quiet))) {
        throw new BuildError('build_failed', 'The builder could not be started.');
      }
    }
    return this.#builderFor(id, options);
  }

  /** The recorded container, or undefined when none is recorded or it was removed. */
  async #recorded(options: RunOptions): Promise<BuilderRecord | undefined> {
    let text: string;
    try {
      text = await readFile(this.recordFile, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    const [id = '', digest = '', imageId = '', command = '', ...rest] = text.trim().split('\n');
    const entrypoint = parseEntrypoint(command);
    if (
      !CONTAINER_ID.test(id) ||
      !DIGEST.test(digest) ||
      !IMAGE_ID.test(imageId) ||
      entrypoint === undefined ||
      rest.length > 0
    ) {
      throw new BuildError('build_failed', 'The record of the builder could not be read.');
    }
    const listed = (await this.#read(this.containerListArgs(id), options)).trim();
    // Removed, by the admin for example: a new one is created and recorded.
    if (listed === '') return undefined;
    if (listed !== id) throw conflict(this.containerName);
    return { id, image: pinnedImage(digest), imageId, entrypoint };
  }

  /**
   * Creates the BuildKit container and records it. A container that already has its name was not
   * created by this server, whatever its labels say: it is refused and left alone. The image is
   * pulled from its registry first, and the container is created from the digest the registry
   * reported, never from the tag: a local image given the tag is never used.
   */
  async #create(options: RunOptions): Promise<BuilderRecord> {
    const named = (await this.#read(this.namedListArgs(), options)).trim();
    if (named !== '') throw conflict(this.containerName);
    const pulled = await this.#run(this.pullArgs(), options);
    const digest = pulled.exitCode === 0 ? PULLED_DIGEST.exec(pulled.stdout)?.[1] : undefined;
    if (digest === undefined) {
      throw new BuildError('build_failed', 'The BuildKit image could not be pulled.');
    }
    const image = pinnedImage(digest);
    const described = (await this.#read(this.imageArgs(image), options)).trim();
    const imageId = described.split(' ', 1)[0] ?? '';
    const entrypoint = parseEntrypoint(described.slice(imageId.length + 1));
    if (!IMAGE_ID.test(imageId) || entrypoint === undefined) {
      throw new BuildError('build_failed', 'The BuildKit image could not be checked.');
    }
    const created = await this.#run(this.createArgs(image), { ...options, keepResult: true });
    const id = created.stdout.trim();
    const ok = created.exitCode === 0 && CONTAINER_ID.test(id);
    const record = { id, image, imageId, entrypoint };
    // Recorded even when the deadline passed meanwhile, so the next build finds it.
    if (ok) await this.#record(record, digest);
    options.signal.throwIfAborted();
    if (!ok) throw new BuildError('build_failed', 'The builder could not be created.');
    return record;
  }

  async #record(record: BuilderRecord, digest: string): Promise<void> {
    const temporary = `${this.recordFile}.${randomBytes(4).toString('hex')}.tmp`;
    const lines = [record.id, digest, record.imageId, JSON.stringify(record.entrypoint)];
    await writeFile(temporary, `${lines.join('\n')}\n`, { mode: 0o600 });
    await rename(temporary, this.recordFile);
  }

  /** The buildx builder whose endpoint is the container `id`, stored first when it is missing. */
  async #builderFor(id: string, options: RunOptions): Promise<string> {
    const quiet = { signal: options.signal };
    const name = this.builderName(id);
    let listed = await this.#find(name, quiet);
    if (listed === undefined) {
      // What counts is that the builder is now listed, with the expected endpoint.
      await this.#run(this.builderCreateArgs(id), {
        signal: options.signal,
        onOutput: options.onOutput ?? (() => {}),
      });
      listed = await this.#find(name, quiet);
      if (listed === undefined) {
        throw new BuildError('build_failed', 'The builder could not be created.');
      }
    }
    if (!this.#isOurs(listed, id)) {
      throw new BuildError(
        'builder_conflict',
        `The buildx builder ${name} in the server's state folder does not point at its BuildKit ` +
          'container. Remove it from that folder so the server can create it again.',
      );
    }
    return name;
  }

  /** Whether the recorded container runs. Throws `builder_conflict` unless it is the builder's own. */
  async #isRunning(record: BuilderRecord, options: RunOptions): Promise<boolean> {
    const run = await this.#run(this.containerArgs(record.id), options);
    if (run.exitCode !== 0) {
      throw new BuildError('build_failed', 'The builder could not be checked.');
    }
    let info: ContainerInfo;
    try {
      info = JSON.parse(run.stdout) as ContainerInfo;
    } catch {
      throw conflict(this.containerName);
    }
    if (typeof info !== 'object' || info === null) throw conflict(this.containerName);
    const differences = this.#differences(info, record);
    if (differences.length > 0) throw conflict(this.containerName, differences);
    return info.State?.Running === true;
  }

  /** Waits until BuildKit in the started container `id` answers, as buildx does after a start. */
  async #waitReady(id: string, signal: AbortSignal): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      const run = await this.#run(this.readyArgs(id), { signal });
      if (run.exitCode === 0) return;
      if (attempt >= READY_TRIES) {
        throw new BuildError('build_failed', 'The builder could not be started.');
      }
      await this.#sleep(attempt * READY_POLL_MS, signal);
    }
  }

  /** The stored builder named `name`, or undefined. Other builders are never reported. */
  async #find(name: string, options: RunOptions): Promise<ListedBuilder | undefined> {
    const text = await this.#read(this.listArgs(), options);
    for (const line of text.split('\n')) {
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof value === 'object' && value !== null && (value as ListedBuilder).Name === name) {
        return value as ListedBuilder;
      }
    }
    return undefined;
  }

  /** True when the builder has one `remote` node on the container `id`, without other settings. */
  #isOurs(listed: ListedBuilder, id: string): boolean {
    if (listed.Driver !== 'remote') return false;
    if (!Array.isArray(listed.Nodes) || listed.Nodes.length !== 1) return false;
    const node = listed.Nodes[0] as ListedNode;
    if (typeof node !== 'object' || node === null) return false;
    return (
      node.Name === `${this.builderName(id)}0` &&
      node.Endpoint === this.endpoint(id) &&
      hasDefaultFlags(node.Flags) &&
      isEmptyObject(node.DriverOpts) &&
      isEmptyObject(node.Files)
    );
  }

  /**
   * What differs from the container this server created, as fixed names: nothing when it has the
   * recorded id and name, this
   * installation's labels, the recorded id of the BuildKit image it was created from by digest,
   * that image's entrypoint and no other command, the limits, only the state volume as a mount, and no host namespace, device, bind
   * mount or added capability. The labels and the image reference alone prove nothing, since
   * anyone with Docker access can copy labels and tag another image: the recorded ids do.
   */
  #differences(info: ContainerInfo, record: BuilderRecord): string[] {
    const config = info.Config;
    const host = info.HostConfig;
    if (typeof config !== 'object' || config === null) return ['configuration'];
    if (typeof host !== 'object' || host === null) return ['configuration'];
    const labels = (
      typeof config.Labels === 'object' && config.Labels !== null ? config.Labels : {}
    ) as Record<string, unknown>;
    const memory = this.#limits.memoryMiB * MIB;
    const mounts = info.Mounts;
    const mount = (
      Array.isArray(mounts) && mounts.length === 1 ? mounts[0] : null
    ) as ContainerMount | null;
    const checks: Record<string, boolean> = {
      id: info.Id === record.id,
      name: info.Name === `/${this.containerName}`,
      image: info.Image === record.imageId && config.Image === record.image,
      labels: labels[LABELS.instance] === this.#instanceId && labels[LABELS.builder] === this.name,
      command: isDeepStrictEqual(config.Entrypoint, record.entrypoint) && isEmpty(config.Cmd),
      memory: host.Memory === memory && host.MemorySwap === memory,
      cpus:
        host.CpuPeriod === CPU_PERIOD &&
        host.CpuQuota === Math.round(this.#limits.cpus * CPU_PERIOD),
      capabilities: isEmpty(host.CapAdd),
      devices: isEmpty(host.Devices),
      namespaces:
        DEFAULT_NETWORK_MODES.has(host.NetworkMode as string) &&
        (host.PidMode ?? '') === '' &&
        DEFAULT_IPC_MODES.has((host.IpcMode ?? '') as string) &&
        (host.UTSMode ?? '') === '',
      mounts:
        isEmpty(host.Binds) &&
        isEmpty(host.VolumesFrom) &&
        typeof mount === 'object' &&
        mount !== null &&
        mount.Type === 'volume' &&
        mount.Destination === BUILDKIT_STATE_DIR,
    };
    return Object.keys(checks).filter((name) => checks[name] !== true);
  }

  /** Standard output of a command that must succeed. Its output never reaches a build log. */
  async #read(args: string[], options: RunOptions): Promise<string> {
    const run = await this.#run(args, { signal: options.signal });
    if (run.exitCode !== 0)
      throw new BuildError('build_failed', 'The builder could not be checked.');
    return run.stdout;
  }

  #sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const onAbort = (): void => {
        cancel();
        reject(signal.reason);
      };
      const cancel = this.#timers.setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * Runs the CLI through `RUNNER`, in its own process group, so the `docker-buildx` plugin it
   * starts is stopped with it, and so it is stopped if this server dies. On abort, including the
   * build's deadline, the group gets `SIGTERM`, then `SIGKILL` after a grace time. Resolves only
   * once the process has ended; throws the abort reason if the signal aborted, unless `keepResult`
   * is set. The time limit is the deadline's, shared by every command of a build: no command gets
   * one of its own.
   */
  async #run(args: string[], options: RunOptions): Promise<Run> {
    options.signal.throwIfAborted();
    await mkdir(this.#runDir, { recursive: true, mode: 0o700 });
    options.signal.throwIfAborted();
    const lockFile = join(this.#runDir, `${randomBytes(16).toString('hex')}.lock`);
    const child = spawn(
      process.execPath,
      ['-e', RUNNER, lockFile, String(process.pid), String(KILL_GRACE_MS), this.#binary, ...args],
      { shell: false, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'], env: this.#env },
    );
    let cancelKill: (() => void) | undefined;
    const stop = (): void => {
      signalGroup(child, 'SIGTERM');
      cancelKill ??= this.#timers.setTimeout(() => signalGroup(child, 'SIGKILL'), KILL_GRACE_MS);
    };
    options.signal.addEventListener('abort', stop, { once: true });
    // Nothing is written: the runner only waits for this pipe to close.
    child.stdin?.on('error', () => {});
    const captured: Buffer[] = [];
    let capturedBytes = 0;
    if (options.onOutput === undefined) {
      child.stdout?.on('data', (chunk: Buffer) => {
        if (capturedBytes + chunk.length > MAX_CAPTURE_BYTES) return;
        captured.push(chunk);
        capturedBytes += chunk.length;
      });
      child.stderr?.resume();
    } else {
      child.stdout?.on('data', options.onOutput);
      child.stderr?.on('data', options.onOutput);
    }
    let report = '';
    const status = child.stdio[3] as NodeJS.ReadableStream | null;
    status?.on('data', (chunk: Buffer) => {
      report += chunk.toString();
    });
    try {
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      if (options.keepResult !== true) options.signal.throwIfAborted();
      if (report.includes('spawn_failed')) {
        throw new BuildError('build_failed', 'The Docker CLI could not be started.');
      }
      if (report.includes('runner_failed')) throw new Error('The Docker CLI runner failed.');
      // The runner ends with a signal, so the exit code of the CLI is the one it reported.
      const reported = /exit:(\d+)/.exec(report)?.[1];
      return {
        exitCode: reported === undefined ? exitCode : Number(reported),
        stdout: Buffer.concat(captured).toString(),
      };
    } catch (error) {
      if (options.signal.aborted) throw options.signal.reason;
      throw error;
    } finally {
      options.signal.removeEventListener('abort', stop);
      cancelKill?.();
      child.stdin?.destroy();
      await removeLock(lockFile);
    }
  }
}

/**
 * True while a runner holds the lock, that is while its command may still run. Only a lock that
 * no longer exists counts as released without being taken: any other error is thrown.
 */
function isLocked(lockFile: string): boolean {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(lockFile, { timeout: 0 });
  } catch (error) {
    if (isMissing(lockFile)) return false;
    throw error;
  }
  try {
    db.exec('BEGIN EXCLUSIVE');
    return false;
  } catch (error) {
    if ((error as { errcode?: unknown }).errcode === SQLITE_BUSY) return true;
    throw error;
  } finally {
    db.close();
  }
}

/** True only when the file is confirmed not to exist. */
function isMissing(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

async function removeLock(lockFile: string): Promise<void> {
  await rm(lockFile, { force: true });
  await rm(`${lockFile}-journal`, { force: true });
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // The group has already ended.
  }
}
