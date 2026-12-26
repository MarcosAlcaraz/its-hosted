import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
/** Time a process gets to end after `SIGTERM`, before it is killed. */
export const KILL_GRACE_MS = 10_000;
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;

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
  /** The Docker CLI. Defaults to `docker` on the `PATH`; tests use a fake binary. */
  binary?: string;
  timers?: Timers;
  /** Where the allowed variables are read from. Defaults to the server's environment. */
  env?: NodeJS.ProcessEnv;
}

interface Run {
  exitCode: number | null;
  timedOut: boolean;
}

interface RunOptions {
  signal: AbortSignal;
  onOutput?: (chunk: Buffer) => void;
}

/**
 * Runs `docker buildx` with argument arrays, never through a shell, on a dedicated builder with the
 * `docker-container` driver and CPU and memory limits. No entitlement (`--allow`) is ever granted.
 *
 * The builder's name includes a digest of its limits: changing them creates a new builder rather
 * than removing one, and the old one is left for the admin to remove.
 */
export class BuildxBuilder implements Builder {
  readonly name: string;
  readonly #limits: BuilderLimits;
  readonly #binary: string;
  readonly #timers: Timers;
  readonly #env: NodeJS.ProcessEnv;
  #prepared = false;

  constructor(options: BuildxOptions) {
    this.#limits = options.limits;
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

  /** Arguments that check whether the builder exists. */
  inspectArgs(): string[] {
    return ['buildx', 'inspect', this.name];
  }

  /** Arguments that create and start the builder. */
  createArgs(): string[] {
    const memory = `${this.#limits.memoryMiB}m`;
    return [
      'buildx',
      'create',
      '--name',
      this.name,
      '--driver',
      'docker-container',
      '--driver-opt',
      `memory=${memory}`,
      '--driver-opt',
      `memory-swap=${memory}`,
      '--driver-opt',
      `cpu-period=${CPU_PERIOD}`,
      '--driver-opt',
      `cpu-quota=${Math.round(this.#limits.cpus * CPU_PERIOD)}`,
      '--bootstrap',
    ];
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
    if (this.#prepared) return;
    if ((await this.#run(this.inspectArgs(), options)).exitCode !== 0) {
      const created = await this.#run(this.createArgs(), options);
      // With more than one build at a time, another build may have created it meanwhile.
      if (created.exitCode !== 0 && (await this.#run(this.inspectArgs(), options)).exitCode !== 0) {
        throw new BuildError('build_failed', 'The builder could not be created.');
      }
    }
    this.#prepared = true;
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

  async prune(signal: AbortSignal): Promise<void> {
    const run = await this.#run(this.pruneArgs(), { signal });
    if (run.exitCode !== 0) throw new Error('The build cache could not be pruned.');
  }

  /**
   * Runs the CLI in its own process group, so the `docker-buildx` plugin it starts is stopped with
   * it. On abort or timeout the group gets `SIGTERM`, then `SIGKILL` after a grace time. Resolves
   * only once the process has ended; throws the abort reason if the signal aborted.
   */
  async #run(args: string[], options: RunOptions): Promise<Run> {
    options.signal.throwIfAborted();
    const child = spawn(this.#binary, args, {
      shell: false,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: this.#env,
    });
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
    const onOutput = options.onOutput ?? (() => {});
    child.stdout?.on('data', onOutput);
    child.stderr?.on('data', onOutput);
    try {
      const exitCode = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      options.signal.throwIfAborted();
      return { exitCode, timedOut };
    } catch (error) {
      if (options.signal.aborted) throw options.signal.reason;
      // Node names the call `spawn <binary>`.
      const syscall = (error as { syscall?: unknown }).syscall;
      if (typeof syscall === 'string' && syscall.startsWith('spawn')) {
        throw new BuildError('build_failed', 'The Docker CLI could not be started.');
      }
      throw error;
    } finally {
      options.signal.removeEventListener('abort', stop);
      cancelTimeout();
      cancelKill?.();
    }
  }
}

function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    // The group has already ended.
  }
}
