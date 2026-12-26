import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { BuildError, type BuildJob, type BuildOptions, type Builder } from './builder.js';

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
  /** Longest time one command (a build, creating the builder, a prune) may take. */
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
  timedOut: boolean;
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
  DriverOpts?: unknown;
  Files?: unknown;
}

/** The limits Docker applies to a container, from `docker container inspect`. */
interface HostConfig {
  Memory?: unknown;
  MemorySwap?: unknown;
  CpuPeriod?: unknown;
  CpuQuota?: unknown;
}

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
 * the builder is checked: its stored driver, node, endpoint and options, and the limits Docker
 * applies to its BuildKit container, must be exactly those this server creates. Otherwise it is
 * refused with `builder_conflict` and left alone.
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

  /** Arguments that create and start the builder on `endpoint`. */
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
      '--bootstrap',
      endpoint,
    ];
  }

  /** Arguments that start the builder's BuildKit container from its stored configuration. */
  bootstrapArgs(): string[] {
    return ['buildx', 'inspect', '--bootstrap', this.name];
  }

  /** Arguments that print the limits Docker applies to the BuildKit container. */
  containerArgs(): string[] {
    return ['container', 'inspect', '--format', '{{json .HostConfig}}', this.containerName];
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

  async prepare(options: BuildOptions): Promise<void> {
    await this.#check(options, true);
  }

  async build(job: BuildJob, options: BuildOptions): Promise<{ imageId: string }> {
    const dir = await mkdtemp(join(tmpdir(), 'its-hosted-build-'));
    try {
      const iidFile = join(dir, 'iid');
      const run = await this.#run(this.buildArgs(job, iidFile), options);
      if (run.timedOut) {
        const seconds = Math.round(this.#limits.timeoutMs / 1000);
        throw new BuildError(
          'build_timeout',
          `The build passed its time limit of ${seconds} seconds.`,
        );
      }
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

  /** Prunes only a builder that passes the same check as before a build. Without one, it has nothing to do. */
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
   * Checks the builder, creating it first when `create` is set. Returns false when it does not
   * exist and was not created. Throws `builder_conflict` when it differs from what this server
   * creates. A builder can still be replaced after this check by someone with Docker access: buildx
   * has no immutable id to build on.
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
      // Its exit code is not trusted: with more than one build at a time, another build may have
      // created it meanwhile. What counts is that the builder is now listed.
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
    const booted = await this.#run(this.bootstrapArgs(), quiet);
    if (booted.exitCode !== 0) {
      throw new BuildError('build_failed', 'The builder could not be started.');
    }
    // Once the builder has started, a missing container means it runs somewhere else.
    const container = await this.#run(this.containerArgs(), quiet);
    if (container.exitCode !== 0 || !this.#hasLimits(container.stdout)) throw conflict(this.name);
    return true;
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
      isDeepStrictEqual(node.DriverOpts, this.driverOpts()) &&
      noFiles
    );
  }

  #hasLimits(text: string): boolean {
    let host: HostConfig;
    try {
      host = JSON.parse(text) as HostConfig;
    } catch {
      return false;
    }
    if (typeof host !== 'object' || host === null) return false;
    const memory = this.#limits.memoryMiB * MIB;
    return (
      host.Memory === memory &&
      host.MemorySwap === memory &&
      host.CpuPeriod === CPU_PERIOD &&
      host.CpuQuota === Math.round(this.#limits.cpus * CPU_PERIOD)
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
   * starts is stopped with it, and so it is stopped if this server dies. On abort or timeout the
   * group gets `SIGTERM`, then `SIGKILL` after a grace time. Resolves only once the process has
   * ended; throws the abort reason if the signal aborted.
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
    let timedOut = false;
    let cancelKill: (() => void) | undefined;
    const stop = (): void => {
      signalGroup(child, 'SIGTERM');
      cancelKill ??= this.#timers.setTimeout(() => signalGroup(child, 'SIGKILL'), KILL_GRACE_MS);
    };
    const cancelTimeout = this.#timers.setTimeout(() => {
      timedOut = true;
      stop();
    }, this.#limits.timeoutMs);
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
      return { exitCode, timedOut, stdout: Buffer.concat(captured).toString() };
    } catch (error) {
      if (options.signal.aborted) throw options.signal.reason;
      throw error;
    } finally {
      options.signal.removeEventListener('abort', stop);
      cancelTimeout();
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
