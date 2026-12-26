import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import {
  BuildError,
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
export const KILL_GRACE_MS = 10_000;
/** How often `recover` looks again at a command a previous server left running. */
export const RECOVER_POLL_MS = 100;
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
/** Most of the output of a command whose output is read, such as `buildx ls`. */
const MAX_CAPTURE_BYTES = 4 * MIB;
/** A Docker endpoint as a URL, such as `unix:///var/run/docker.sock`. */
const ENDPOINT = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/\S+$/;
const LOCK_FILE = /^[0-9a-f]{32}\.lock$/;
const SQLITE_BUSY = 5;
const CONTAINER_ID = /^[0-9a-f]{64}$/;
/** The image buildx runs BuildKit from when no `image` driver option is set, as this server does. */
export const BUILDKIT_IMAGE = 'moby/buildkit:buildx-stable-1';
/** Where buildx mounts the state volume of the BuildKit container. */
const BUILDKIT_STATE_DIR = '/var/lib/buildkit';
/**
 * The only buildkitd flag buildx sets on a `docker-container` builder created without any. It lets
 * the daemon grant `network.host`, which a build only gets if the client asks with `--allow`.
 */
const DEFAULT_BUILDKITD_FLAGS = ['--allow-insecure-entitlement=network.host'];
/** Network modes Docker reports for a container created without one. */
const DEFAULT_NETWORK_MODES = new Set(['', 'default', 'bridge']);
const DEFAULT_IPC_MODES = new Set(['', 'private', 'shareable']);
/** How often a started BuildKit container is asked whether it answers, and the step between waits. */
export const READY_TRIES = 15;
export const READY_POLL_MS = 120;

/**
 * Variables the Docker CLI may need. Nothing else of the server's environment reaches it, so a
 * value meant for the server never reaches a build either.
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
  'BUILDX_CONFIG',
] as const;

/**
 * Runs one Docker CLI call for the server, as `node -e RUNNER <lock> <server pid> <grace ms>
 * <binary> <args...>`. It leads the process group of the call and holds an exclusive lock on `<lock>` until
 * it exits, so a later server can tell whether the call still runs. When the server goes away
 * without stopping the call, even killed, its end of the runner's standard input closes: the runner
 * then stops the group with `SIGTERM` and kills it after the grace time. If the server had already
 * gone before the lock was taken, the CLI is never started. The runner prints nothing: its output
 * is the CLI's. A failure of its own is reported on file descriptor 3.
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
  // Also keeps the lock referenced, so it is held until the runner exits.
  if (lock.isOpen && orphaned) killGroup('SIGKILL');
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
  State?: { Running?: unknown } | null;
  Config?: { Image?: unknown; Entrypoint?: unknown; Cmd?: unknown } | null;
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
  Name?: unknown;
  Destination?: unknown;
}

const isEmpty = (value: unknown): boolean =>
  value === undefined || value === null || (Array.isArray(value) && value.length === 0);

/** No buildkitd flags, or only those buildx sets by default. */
const hasDefaultFlags = (value: unknown): boolean =>
  isEmpty(value) || isDeepStrictEqual(value, DEFAULT_BUILDKITD_FLAGS);

function conflict(name: string): BuildError {
  return new BuildError(
    'builder_conflict',
    `The builder ${name} has another configuration than this server creates. ` +
      'Remove it with docker buildx rm so the server can create it again.',
  );
}

/**
 * Runs `docker buildx` with argument arrays, never through a shell, on a dedicated builder with the
 * `docker-container` driver and CPU and memory limits. No entitlement (`--allow`) is ever granted.
 *
 * The builder's name includes a digest of its limits: changing them creates a new builder rather
 * than removing one, and the old one is left for the admin to remove. Before every build and prune
 * the builder is checked: its stored driver, node, endpoint, flags and options must be exactly
 * those this server creates, and so must the configuration Docker reports for its BuildKit
 * container: image, command, limits, mounts and namespaces. An existing container is checked
 * before it is started, and started by its immutable id. Otherwise it is refused with
 * `builder_conflict` and left alone, stopped if it was.
 */
export class BuildxBuilder implements Builder {
  readonly name: string;
  readonly #limits: BuilderLimits;
  readonly #runDir: string;
  readonly #binary: string;
  readonly #timers: Timers;
  readonly #env: NodeJS.ProcessEnv;

  constructor(options: BuildxOptions) {
    if (!isAbsolute(options.runDir)) throw new TypeError('The run folder must be absolute.');
    const { timeoutMs } = options.limits;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMER_MS) {
      throw new TypeError(`The build time limit must be between 1 and ${MAX_TIMER_MS} ms.`);
    }
    this.#limits = options.limits;
    this.#runDir = options.runDir;
    this.#binary = options.binary ?? 'docker';
    this.#timers = options.timers ?? systemTimers;
    const source = options.env ?? process.env;
    this.#env = Object.fromEntries(
      PASSED_ENV.flatMap((key) => (source[key] === undefined ? [] : [[key, source[key]]])),
    );
    const digest = createHash('sha256')
      .update(`${options.limits.cpus}|${options.limits.memoryMiB}`)
      .digest('hex')
      .slice(0, 8);
    this.name = `its-hosted-${options.instanceId}-${digest}`;
  }

  /** The name Docker gives the BuildKit container of the builder's only node. */
  get containerName(): string {
    return `buildx_buildkit_${this.name}0`;
  }

  /** The driver options the builder is created with, and must still have. */
  driverOpts(): Record<string, string> {
    const memory = `${this.#limits.memoryMiB}m`;
    return {
      memory,
      'memory-swap': memory,
      'cpu-period': String(CPU_PERIOD),
      'cpu-quota': String(Math.round(this.#limits.cpus * CPU_PERIOD)),
    };
  }

  /** Arguments that print the endpoint of the current Docker context. */
  endpointArgs(): string[] {
    return ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'];
  }

  /** Arguments that describe the stored builders, one JSON object per line. */
  listArgs(): string[] {
    return ['buildx', 'ls', '--format', 'json'];
  }

  /**
   * Arguments that store the builder on `endpoint`, without starting it: a container that already
   * has the name of its BuildKit container is checked before anything starts it.
   */
  createArgs(endpoint: string): string[] {
    const opts = this.driverOpts();
    return [
      'buildx',
      'create',
      '--name',
      this.name,
      '--driver',
      'docker-container',
      '--driver-opt',
      `memory=${opts.memory}`,
      '--driver-opt',
      `memory-swap=${opts['memory-swap']}`,
      '--driver-opt',
      `cpu-period=${opts['cpu-period']}`,
      '--driver-opt',
      `cpu-quota=${opts['cpu-quota']}`,
      endpoint,
    ];
  }

  /** Arguments that start the builder's BuildKit container from its stored configuration. */
  bootstrapArgs(): string[] {
    return ['buildx', 'inspect', '--bootstrap', this.name];
  }

  /** Arguments that print the full id of the BuildKit container, or nothing if there is none. */
  containerListArgs(): string[] {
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

  /** Arguments that build one image and load it into the engine. */
  buildArgs(job: BuildJob, iidFile: string): string[] {
    const labels = Object.entries(job.labels)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .flatMap(([key, value]) => ['--label', `${key}=${value}`]);
    return [
      'buildx',
      'build',
      '--builder',
      this.name,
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
      job.context,
    ];
  }

  /** Arguments that shrink the build cache to its limit. */
  pruneArgs(): string[] {
    return [
      'buildx',
      'prune',
      '--builder',
      this.name,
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

  async build(job: BuildJob, options: BuildOptions): Promise<{ imageId: string }> {
    const dir = await mkdtemp(join(tmpdir(), 'its-hosted-build-'));
    try {
      const iidFile = join(dir, 'iid');
      const run = await this.#run(this.buildArgs(job, iidFile), options);
      if (run.exitCode !== 0) throw new BuildError('build_failed', 'The build failed.');
      const imageId = (await readFile(iidFile, 'utf8').catch(() => '')).trim();
      if (!IMAGE_ID.test(imageId)) {
        throw new BuildError('build_failed', 'The builder did not report the id of the image.');
      }
      return { imageId };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /**
   * Prunes only a builder that passes the same check as before a build. Without the builder or its
   * container, it has nothing to do: neither is created, so no image is pulled.
   */
  async prune(signal: AbortSignal): Promise<void> {
    if (!(await this.#check({ signal }, false))) return;
    const run = await this.#run(this.pruneArgs(), { signal, onOutput: () => {} });
    if (run.exitCode !== 0) throw new Error('The build cache could not be pruned.');
  }

  /**
   * Waits until every command a previous server left running has ended, then removes its lock.
   * Their runners stop them once that server is gone, within the grace time.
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
   * Checks the builder, creating it first when `create` is set, and makes sure its BuildKit
   * container runs. Returns false when the builder or its container does not exist and was not
   * created. Throws `builder_conflict` when either differs from what this server creates; an
   * existing container is checked before it is started, and is then started by its id.
   *
   * Two steps act on a name, because buildx offers no id for them: creating the container of a
   * builder that has none (`buildx inspect --bootstrap`), and the build itself, which starts the
   * builder's container if it was stopped. Someone with Docker access can put another builder or
   * container in place between this check and those steps. The container is checked again after it
   * was created, and the build fails then; it is not prevented.
   */
  async #check(options: RunOptions, create: boolean): Promise<boolean> {
    const quiet = { signal: options.signal };
    const endpoint = (await this.#read(this.endpointArgs(), quiet)).trim();
    if (!ENDPOINT.test(endpoint)) {
      throw new BuildError('build_failed', 'The endpoint of the Docker context could not be read.');
    }
    let listed = await this.#find(quiet);
    if (listed === undefined) {
      if (!create) return false;
      // Only stored, never started here: a container that already has the name of its BuildKit
      // container is checked below before anything starts it. The exit code is not trusted: with
      // more than one build at a time, another build may have created it meanwhile. What counts is
      // that the builder is now listed. A timeout or an abort still ends the check, as the signal's
      // reason.
      await this.#run(this.createArgs(endpoint), {
        signal: options.signal,
        onOutput: options.onOutput ?? (() => {}),
      });
      listed = await this.#find(quiet);
      if (listed === undefined) {
        throw new BuildError('build_failed', 'The builder could not be created.');
      }
    }
    if (!this.#isOurs(listed, endpoint)) throw conflict(this.name);
    let id = await this.#containerId(quiet);
    if (id === undefined) {
      // Creating the container may pull the BuildKit image: only for a build, never for a prune.
      if (!create) return false;
      const booted = await this.#run(this.bootstrapArgs(), quiet);
      if (booted.exitCode !== 0) {
        throw new BuildError('build_failed', 'The builder could not be started.');
      }
      // Once the builder has started, a missing container means it runs somewhere else.
      id = await this.#containerId(quiet);
      if (id === undefined) throw conflict(this.name);
    }
    if (await this.#isRunning(id, quiet)) return true;
    const started = await this.#run(this.startArgs(id), quiet);
    if (started.exitCode !== 0) {
      throw new BuildError('build_failed', 'The builder could not be started.');
    }
    await this.#waitReady(id, options.signal);
    if (!(await this.#isRunning(id, quiet))) {
      throw new BuildError('build_failed', 'The builder could not be started.');
    }
    return true;
  }

  /** The full id of the container named like the builder's BuildKit container, or undefined. */
  async #containerId(options: RunOptions): Promise<string | undefined> {
    const text = (await this.#read(this.containerListArgs(), options)).trim();
    if (text === '') return undefined;
    // Anything else than one id cannot be checked.
    if (!CONTAINER_ID.test(text)) throw conflict(this.name);
    return text;
  }

  /** Whether the container `id` runs. Throws `builder_conflict` unless it is the builder's own. */
  async #isRunning(id: string, options: RunOptions): Promise<boolean> {
    const run = await this.#run(this.containerArgs(id), options);
    if (run.exitCode !== 0) {
      throw new BuildError('build_failed', 'The builder could not be checked.');
    }
    let info: ContainerInfo;
    try {
      info = JSON.parse(run.stdout) as ContainerInfo;
    } catch {
      throw conflict(this.name);
    }
    if (typeof info !== 'object' || info === null || !this.#isOurContainer(info, id)) {
      throw conflict(this.name);
    }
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

  /** The stored builder with this name, or undefined. Other builders are never reported. */
  async #find(options: RunOptions): Promise<ListedBuilder | undefined> {
    const text = await this.#read(this.listArgs(), options);
    for (const line of text.split('\n')) {
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        continue;
      }
      if (
        typeof value === 'object' &&
        value !== null &&
        (value as ListedBuilder).Name === this.name
      ) {
        return value as ListedBuilder;
      }
    }
    return undefined;
  }

  #isOurs(listed: ListedBuilder, endpoint: string): boolean {
    if (listed.Driver !== 'docker-container') return false;
    if (!Array.isArray(listed.Nodes) || listed.Nodes.length !== 1) return false;
    const node = listed.Nodes[0] as ListedNode;
    if (typeof node !== 'object' || node === null) return false;
    // A buildkitd configuration file is never part of the builders this server creates.
    const files = node.Files;
    const noFiles =
      files === undefined ||
      files === null ||
      (typeof files === 'object' && Object.keys(files).length === 0);
    return (
      node.Name === `${this.name}0` &&
      node.Endpoint === endpoint &&
      hasDefaultFlags(node.Flags) &&
      isDeepStrictEqual(node.DriverOpts, this.driverOpts()) &&
      noFiles
    );
  }

  /**
   * True when the container is the one buildx creates for this builder: its name and id, the
   * default BuildKit image and command, the limits, only the state volume as a mount, and no host
   * namespace, device, bind mount or added capability. Labels are not checked: buildx sets none,
   * and anyone with Docker access could copy them.
   */
  #isOurContainer(info: ContainerInfo, id: string): boolean {
    const config = info.Config;
    const host = info.HostConfig;
    if (typeof config !== 'object' || config === null) return false;
    if (typeof host !== 'object' || host === null) return false;
    const memory = this.#limits.memoryMiB * MIB;
    const mounts = info.Mounts;
    const mount = (
      Array.isArray(mounts) && mounts.length === 1 ? mounts[0] : null
    ) as ContainerMount | null;
    return (
      info.Id === id &&
      info.Name === `/${this.containerName}` &&
      config.Image === BUILDKIT_IMAGE &&
      (isEmpty(config.Entrypoint) || isDeepStrictEqual(config.Entrypoint, ['buildkitd'])) &&
      hasDefaultFlags(config.Cmd) &&
      host.Memory === memory &&
      host.MemorySwap === memory &&
      host.CpuPeriod === CPU_PERIOD &&
      host.CpuQuota === Math.round(this.#limits.cpus * CPU_PERIOD) &&
      isEmpty(host.Binds) &&
      isEmpty(host.CapAdd) &&
      isEmpty(host.Devices) &&
      isEmpty(host.VolumesFrom) &&
      DEFAULT_NETWORK_MODES.has(host.NetworkMode as string) &&
      (host.PidMode ?? '') === '' &&
      DEFAULT_IPC_MODES.has((host.IpcMode ?? '') as string) &&
      (host.UTSMode ?? '') === '' &&
      typeof mount === 'object' &&
      mount !== null &&
      mount.Type === 'volume' &&
      mount.Name === `${this.containerName}_state` &&
      mount.Destination === BUILDKIT_STATE_DIR
    );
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
   * once the process has ended; throws the abort reason if the signal aborted. The time limit is the
   * deadline's, shared by every command of a build: no command gets one of its own.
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
      options.signal.throwIfAborted();
      if (report.includes('spawn_failed')) {
        throw new BuildError('build_failed', 'The Docker CLI could not be started.');
      }
      if (report.includes('runner_failed')) throw new Error('The Docker CLI runner failed.');
      return { exitCode, stdout: Buffer.concat(captured).toString() };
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

/** True while a runner holds the lock, that is while its command may still run. */
function isLocked(lockFile: string): boolean {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(lockFile, { timeout: 0 });
  } catch {
    return false;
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
