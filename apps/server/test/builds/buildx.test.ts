import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BuildJob } from '../../src/builds/builder.js';
import {
  BUILDKIT_IMAGE,
  BuildxBuilder,
  KILL_GRACE_MS,
  RUNNER,
  systemTimers,
  type Timers,
} from '../../src/builds/buildx.js';
import { tempDir } from '../helpers.js';
import { IMAGE_ID, INSTANCE_ID } from './fakes.js';

const TIMEOUT_MS = 900_000;
const LIMITS = { cpus: 2, memoryMiB: 2048, timeoutMs: TIMEOUT_MS, cacheMaxBytes: 10 * 1024 ** 3 };

const ENDPOINT = 'unix:///var/run/docker.sock';
const MIB = 1024 * 1024;
const NAME = new BuildxBuilder({ instanceId: INSTANCE_ID, limits: LIMITS, runDir: '/runs' }).name;
const CONTAINER_ID = 'c'.repeat(64);

/** The BuildKit container buildx creates for the builder, as `docker container inspect` shows it. */
function containerOf(running: boolean, change: Record<string, unknown> = {}) {
  const { HostConfig: host = {}, Config: config = {}, ...rest } = change;
  return {
    Id: CONTAINER_ID,
    Name: `/buildx_buildkit_${NAME}0`,
    State: { Running: running },
    Config: {
      Image: BUILDKIT_IMAGE,
      Entrypoint: ['buildkitd'],
      Cmd: ['--allow-insecure-entitlement=network.host'],
      ...(config as object),
    },
    HostConfig: {
      Memory: 2048 * MIB,
      MemorySwap: 2048 * MIB,
      CpuPeriod: 100_000,
      CpuQuota: 200_000,
      Privileged: true,
      Binds: null,
      CapAdd: null,
      Devices: [],
      VolumesFrom: null,
      NetworkMode: 'bridge',
      PidMode: '',
      IpcMode: 'private',
      UTSMode: '',
      ...(host as object),
    },
    Mounts: [
      { Type: 'volume', Name: `buildx_buildkit_${NAME}0_state`, Destination: '/var/lib/buildkit' },
    ],
    ...rest,
  };
}

interface Behaviour {
  /** What `buildx build` does. */
  build?: 'succeed' | 'fail' | 'hang';
  /** Whether `buildx build` ignores `SIGTERM`, like a stuck process. */
  ignoreSigterm?: boolean;
  /** Whether `buildx create` hangs, like a slow or stuck Docker CLI. */
  createHangs?: boolean;
  /** The builder `buildx ls` lists under the expected name before any create. */
  builder?: unknown;
  /** Its BuildKit container, as `docker container inspect` describes it. */
  container?: unknown;
}

/** Quotes a value for a POSIX shell script. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * A `docker` binary that records each call (its process id and arguments) and acts as told.
 * Each Docker call already starts a Node runner, so the fake is a POSIX shell script, which
 * starts at once: only `buildx build` runs Node, to record the names of its environment variables
 * and to be stopped like a real build. `buildx create` stores the builder it was asked for, which
 * `buildx ls` then reports, and creates its running BuildKit container only when given
 * `--bootstrap`, as buildx does. `buildx inspect --bootstrap` and
 * `container start` start the container, as Docker would, whatever its configuration.
 */
function fakeDocker(behaviour: Behaviour = {}) {
  const dir = tempDir();
  const calls = join(dir, 'calls');
  const envFile = join(dir, 'env.json');
  const builderFile = join(dir, 'builder.json');
  const containerFile = join(dir, 'container.json');
  const binary = join(dir, 'docker');
  const buildScript = join(dir, 'build.js');
  if (behaviour.builder !== undefined) {
    writeFileSync(builderFile, `${JSON.stringify(behaviour.builder)}\n`);
  }
  if (behaviour.container !== undefined) {
    writeFileSync(containerFile, `${JSON.stringify(behaviour.container)}\n`);
  }
  const created = shellQuote(JSON.stringify(containerOf(true)));
  const start = `sed -i 's/"Running":false/"Running":true/' ${shellQuote(containerFile)}`;
  const others = [
    { Name: 'default', Driver: 'docker', Nodes: [{ Name: 'default', Endpoint: 'default' }] },
    { Name: 'someone-else', Driver: 'docker-container', Nodes: [] },
  ].map((builder) => shellQuote(JSON.stringify(builder)));
  const q = (path: string): string => shellQuote(path);
  const script = `#!/bin/sh
line=$$
for arg in "$@"; do line="$line	$arg"; done
printf '%s\\n' "$line" >> ${q(calls)}
case "$1 $2" in
'context inspect')
  printf '%s\\n' ${shellQuote(ENDPOINT)}
  exit 0 ;;
'container ls')
  if [ -f ${q(containerFile)} ]; then printf '%s\\n' ${CONTAINER_ID}; fi
  exit 0 ;;
'container inspect')
  [ -f ${q(containerFile)} ] || exit 1
  cat ${q(containerFile)}
  exit 0 ;;
'container start')
  ${start}
  exit 0 ;;
'container exec')
  exit 0 ;;
'buildx inspect')
  if [ -f ${q(containerFile)} ]; then ${start}; else printf '%s\\n' ${created} > ${q(containerFile)}; fi
  exit 0 ;;
'buildx ls')
  printf '%s\\n' ${others.join(' ')}
  if [ -f ${q(builderFile)} ]; then cat ${q(builderFile)}; fi
  printf 'WARNING: not JSON\\n'
  exit 0 ;;
'buildx create')
  ${behaviour.createHangs === true ? "printf 'started\\n' >&2; exec sleep 1000" : ''}
  [ -f ${q(builderFile)} ] && exit 1
  bootstrap=
  shift 2
  while [ $# -gt 0 ]; do
    case "$1" in
    --name) name=$2; shift ;;
    --driver) driver=$2; shift ;;
    --driver-opt)
      case "$2" in
      memory=*) memory=\${2#memory=} ;;
      memory-swap=*) swap=\${2#memory-swap=} ;;
      cpu-period=*) period=\${2#cpu-period=} ;;
      cpu-quota=*) quota=\${2#cpu-quota=} ;;
      esac
      shift ;;
    --bootstrap) bootstrap=1 ;;
    *) endpoint=$1 ;;
    esac
    shift
  done
  printf '{"Name":"%s","Driver":"%s","Nodes":[{"Name":"%s0","Endpoint":"%s","DriverOpts":{"memory":"%s","memory-swap":"%s","cpu-period":"%s","cpu-quota":"%s"},"Status":"running"}]}\\n' \\
    "$name" "$driver" "$name" "$endpoint" "$memory" "$swap" "$period" "$quota" > ${q(builderFile)}
  if [ -n "$bootstrap" ]; then
    if [ -f ${q(containerFile)} ]; then ${start}; else printf '%s\\n' ${created} > ${q(containerFile)}; fi
  fi
  printf '%s\\n' "$name"
  exit 0 ;;
'buildx build')
  exec ${q(process.execPath)} ${q(buildScript)} "$@" ;;
buildx\\ *) exit 0 ;;
*) exit 64 ;;
esac
`;
  const build = `'use strict';
const fs = require('node:fs');
const args = process.argv.slice(2);
${behaviour.ignoreSigterm === true ? "process.on('SIGTERM', () => {});" : ''}
fs.writeFileSync(${JSON.stringify(envFile)}, JSON.stringify(Object.keys(process.env).sort()));
process.stderr.write('#1 [internal] load build definition from Dockerfile\\n');
const behaviour = ${JSON.stringify(behaviour.build ?? 'succeed')};
if (behaviour === 'hang') {
  process.stderr.write('started\\n');
  setInterval(() => {}, 1000);
} else if (behaviour === 'fail') {
  process.stderr.write('#5 ERROR: process did not complete successfully: exit code: 2\\n');
  process.exit(1);
} else {
  fs.writeFileSync(args[args.indexOf('--iidfile') + 1], ${JSON.stringify(IMAGE_ID)} + '\\n');
}
`;
  writeFileSync(buildScript, build);
  writeFileSync(binary, script);
  chmodSync(binary, 0o755);
  const recorded = (): { args: string[]; pid: number }[] =>
    existsSync(calls)
      ? readFileSync(calls, 'utf8')
          .trim()
          .split('\n')
          .map((line) => {
            const [pid = '0', ...args] = line.split('\t');
            return { args, pid: Number(pid) };
          })
      : [];
  /** The names of the variables in the environment of the last build. */
  const buildEnv = (): string[] => JSON.parse(readFileSync(envFile, 'utf8')) as string[];
  /** The BuildKit container as the fake engine now has it. */
  const readContainer = (): unknown => JSON.parse(readFileSync(containerFile, 'utf8')) as unknown;
  return { binary, recorded, buildEnv, readContainer };
}

/** Timers that only fire when the test says so. */
function manualTimers() {
  const pending = new Set<{ ms: number; callback: () => void }>();
  const timers: Timers = {
    setTimeout: (callback, ms) => {
      const timer = { ms, callback };
      pending.add(timer);
      return () => pending.delete(timer);
    },
  };
  const fire = (ms: number): void => {
    for (const timer of [...pending]) {
      if (timer.ms !== ms) continue;
      pending.delete(timer);
      timer.callback();
    }
  };
  return { timers, fire, pending };
}

function setup(behaviour?: Behaviour) {
  const docker = fakeDocker(behaviour);
  const clock = manualTimers();
  const runDir = join(tempDir(), 'runs');
  const builder = new BuildxBuilder({
    instanceId: INSTANCE_ID,
    limits: LIMITS,
    runDir,
    binary: docker.binary,
    timers: clock.timers,
    env: { PATH: process.env.PATH, HOME: '/home/server', ITS_HOSTED_SECRET_VALUE: 'hidden' },
  });
  return { builder, runDir, ...docker, ...clock };
}

const JOB: BuildJob = {
  context: '/data/sources/src_1/web',
  dockerfile: '/data/sources/src_1/web/Dockerfile',
  image: `its-hosted-${INSTANCE_ID}/shop_web:r1`,
  labels: { 'its-hosted.service': 'web', 'its-hosted.instance': INSTANCE_ID },
};

function options(onOutput: (chunk: Buffer) => void = () => {}) {
  const controller = new AbortController();
  return { controller, signal: controller.signal, onOutput };
}

/** True while the process runs. A process that ended but was not reaped yet does not count. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    // The state follows the name in parentheses: `Z` is a zombie.
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  } catch {
    return false;
  }
}

// Each test only waits for its own processes, so they run at the same time. Every Docker call
// starts a real Node runner, so how long a test takes depends on the load of the machine, not on
// a clock: with the whole suite running, the default limit of 5 seconds is too close.
describe.concurrent('BuildxBuilder', { timeout: 20_000 }, () => {
  it('creates the builder with its limits on the context endpoint and checks it before each use', async () => {
    const { builder, recorded } = setup();
    await builder.prepare(options());
    await builder.prepare(options());

    expect(builder.name).toMatch(new RegExp(`^its-hosted-${INSTANCE_ID}-[0-9a-f]{8}$`));
    const check = [
      ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'],
      ['buildx', 'ls', '--format', 'json'],
    ];
    const verify = [
      [
        'container',
        'ls',
        '--all',
        '--no-trunc',
        '--filter',
        `name=^/?buildx_buildkit_${builder.name}0$`,
        '--format',
        '{{.ID}}',
      ],
      ['container', 'inspect', '--format', '{{json .}}', CONTAINER_ID],
    ];
    expect(recorded().map((call) => call.args)).toEqual([
      ...check,
      [
        'buildx',
        'create',
        '--name',
        builder.name,
        '--driver',
        'docker-container',
        '--driver-opt',
        'memory=2048m',
        '--driver-opt',
        'memory-swap=2048m',
        '--driver-opt',
        'cpu-period=100000',
        '--driver-opt',
        'cpu-quota=200000',
        ENDPOINT,
      ],
      ['buildx', 'ls', '--format', 'json'],
      verify[0]!,
      // Only stored by create: buildx creates and starts its container by the builder's name.
      ['buildx', 'inspect', '--bootstrap', builder.name],
      ...verify,
      // The second build checks again: the builder may have been replaced meanwhile.
      ...check,
      ...verify,
    ]);
  });

  const ours = {
    Driver: 'docker-container',
    Endpoint: ENDPOINT,
    DriverOpts: {
      memory: '2048m',
      'memory-swap': '2048m',
      'cpu-period': '100000',
      'cpu-quota': '200000',
    },
  };
  const builderNamed = (
    name: string,
    change: Partial<typeof ours> & { Flags?: string[] } = {},
    nodes = 1,
  ) => {
    const { Driver, ...node } = { ...ours, ...change };
    return {
      Name: name,
      Driver,
      Nodes: Array.from({ length: nodes }, (_, index) => ({ Name: `${name}${index}`, ...node })),
    };
  };
  const stored = builderNamed(NAME);
  const running = containerOf(true);

  it.each([
    ['other limits', builderNamed(NAME, { DriverOpts: { ...ours.DriverOpts, memory: '8192m' } })],
    ['another endpoint', builderNamed(NAME, { Endpoint: 'tcp://10.0.0.9:2376' })],
    ['another driver', builderNamed(NAME, { Driver: 'remote' })],
    ['two nodes', builderNamed(NAME, {}, 2)],
    [
      'other buildkitd flags',
      builderNamed(NAME, { Flags: ['--allow-insecure-entitlement=security.insecure'] }),
    ],
  ])('refuses a builder with its name and %s, and leaves it alone', async (_, existing) => {
    const { builder, recorded } = setup({ builder: existing, container: running });
    await expect(builder.prepare(options())).rejects.toMatchObject({ code: 'builder_conflict' });
    const commands = recorded().map((call) => call.args.slice(0, 2).join(' '));
    expect(commands).not.toContain('buildx create');
    expect(commands).not.toContain('buildx rm');
    expect(commands).not.toContain('container ls');
  });

  it.each([
    ['other limits', { HostConfig: { Memory: 0, MemorySwap: 0 } }],
    ['another image', { Config: { Image: 'busybox:1.37' } }],
    ['another command', { Config: { Cmd: ['--allow-insecure-entitlement=security.insecure'] } }],
    ['a bind mount', { HostConfig: { Binds: ['/:/host'] } }],
    ['the host network', { HostConfig: { NetworkMode: 'host' } }],
    ['the host PID namespace', { HostConfig: { PidMode: 'host' } }],
    ['an added capability', { HostConfig: { CapAdd: ['SYS_ADMIN'] } }],
    [
      'another volume',
      { Mounts: [{ Type: 'volume', Name: 'x', Destination: '/var/lib/buildkit' }] },
    ],
    ['another name', { Name: '/someone-else' }],
  ])('refuses a stopped BuildKit container with %s and never starts it', async (_, change) => {
    const { builder, recorded, readContainer } = setup({
      builder: stored,
      container: containerOf(false, change),
    });
    await expect(builder.prepare(options())).rejects.toMatchObject({ code: 'builder_conflict' });
    await expect(builder.prune(new AbortController().signal)).rejects.toMatchObject({
      code: 'builder_conflict',
    });
    const commands = recorded().map((call) => call.args.slice(0, 2).join(' '));
    expect(commands).not.toContain('container start');
    expect(commands).not.toContain('buildx inspect');
    expect(commands).not.toContain('buildx prune');
    expect(readContainer()).toMatchObject({ State: { Running: false } });
  });

  it('creates a missing builder without starting a stopped container that took its name', async () => {
    const { builder, recorded, readContainer } = setup({
      container: containerOf(false, { Config: { Image: 'busybox:1.37' } }),
    });
    await expect(builder.prepare(options())).rejects.toMatchObject({ code: 'builder_conflict' });
    const calls = recorded().map((call) => call.args);
    const create = calls.find((args) => args[0] === 'buildx' && args[1] === 'create');
    expect(create).toBeDefined();
    expect(create).not.toContain('--bootstrap');
    const commands = calls.map((args) => args.slice(0, 2).join(' '));
    expect(commands).not.toContain('container start');
    expect(commands).not.toContain('buildx inspect');
    expect(readContainer()).toMatchObject({ State: { Running: false } });
  });

  it('refuses a running BuildKit container with the limits but another configuration', async () => {
    const { builder } = setup({
      builder: stored,
      container: containerOf(true, { Config: { Image: 'evil:latest' } }),
    });
    await expect(builder.prepare(options())).rejects.toMatchObject({ code: 'builder_conflict' });
  });

  it('starts a stopped container of its own builder by its id, once BuildKit answers', async () => {
    const { builder, recorded, readContainer } = setup({
      builder: stored,
      container: containerOf(false),
    });
    await builder.prepare(options());
    const calls = recorded().map((call) => call.args);
    expect(calls.slice(3)).toEqual([
      ['container', 'inspect', '--format', '{{json .}}', CONTAINER_ID],
      ['container', 'start', CONTAINER_ID],
      ['container', 'exec', CONTAINER_ID, 'buildctl', 'debug', 'workers'],
      ['container', 'inspect', '--format', '{{json .}}', CONTAINER_ID],
    ]);
    expect(readContainer()).toMatchObject({ State: { Running: true } });
  });

  it('lets buildx create the missing container of its own builder, then checks it', async () => {
    const { builder, recorded } = setup({ builder: stored });
    await builder.prepare(options());
    const calls = recorded().map((call) => call.args.slice(0, 2).join(' '));
    expect(calls).toEqual([
      'context inspect',
      'buildx ls',
      'container ls',
      'buildx inspect',
      'container ls',
      'container inspect',
    ]);
  });

  it('builds with the exact arguments, no entitlements and only the allowed environment', async () => {
    const { builder, recorded, buildEnv } = setup();
    const output: Buffer[] = [];
    const result = await builder.build(
      JOB,
      options((chunk) => output.push(chunk)),
    );

    expect(result).toEqual({ imageId: IMAGE_ID });
    const [call] = recorded();
    const iidFile = call?.args[call.args.indexOf('--iidfile') + 1] ?? '';
    expect(call?.args).toEqual([
      'buildx',
      'build',
      '--builder',
      builder.name,
      '--file',
      JOB.dockerfile,
      '--tag',
      JOB.image,
      '--label',
      `its-hosted.instance=${INSTANCE_ID}`,
      '--label',
      'its-hosted.service=web',
      '--load',
      '--progress',
      'plain',
      '--iidfile',
      iidFile,
      JOB.context,
    ]);
    expect(existsSync(iidFile)).toBe(false);
    // The fake's shell adds its own variables, which do not come from the server.
    const shellSet = new Set(['PWD', 'OLDPWD', 'SHLVL', '_']);
    expect(buildEnv().filter((name) => !name.startsWith('LC_') && !shellSet.has(name))).toEqual([
      'HOME',
      'PATH',
    ]);
    expect(Buffer.concat(output).toString()).toContain('load build definition');
  });

  it('gives all commands of a build one deadline, and stops the build when it passes', async () => {
    const { builder, recorded, fire, pending } = setup({ build: 'hang' });
    const deadline = builder.startDeadline(new AbortController().signal);
    // Several commands check and create the builder: none gets a time limit of its own.
    await builder.prepare({ signal: deadline.signal, onOutput: () => {} });
    expect([...pending].map((timer) => timer.ms)).toEqual([TIMEOUT_MS]);

    let started!: () => void;
    const building = new Promise<void>((resolve) => (started = resolve));
    const result = builder.build(JOB, {
      signal: deadline.signal,
      onOutput: (chunk) => chunk.toString().includes('started') && started(),
    });
    await building;
    expect([...pending].map((timer) => timer.ms)).toEqual([TIMEOUT_MS]);

    fire(TIMEOUT_MS);
    await expect(result).rejects.toMatchObject({
      code: 'build_timeout',
      message: 'The build passed its time limit of 900 seconds.',
    });
    expect(alive(recorded().at(-1)?.pid ?? 0)).toBe(false);
    // The kill that follows SIGTERM was cancelled once the process ended.
    expect(pending.size).toBe(0);
    // What comes after the deadline fails at once, with the same code.
    await expect(builder.prune(deadline.signal)).rejects.toMatchObject({ code: 'build_timeout' });
    deadline.clear();
  });

  it('fails with build_timeout when the deadline passes while the builder is created', async () => {
    const { builder, recorded, fire, pending } = setup({ createHangs: true });
    let started!: () => void;
    const creating = new Promise<void>((resolve) => (started = resolve));
    const deadline = builder.startDeadline(new AbortController().signal);
    const result = builder.prepare({
      signal: deadline.signal,
      onOutput: (chunk) => chunk.toString().includes('started') && started(),
    });
    await creating;

    fire(TIMEOUT_MS);
    await expect(result).rejects.toMatchObject({ code: 'build_timeout' });
    const create = recorded().at(-1);
    expect(create?.args.slice(0, 2)).toEqual(['buildx', 'create']);
    expect(alive(create?.pid ?? 0)).toBe(false);
    expect(pending.size).toBe(0);
  });

  it('stops counting when the deadline is cleared, and follows the signal it started with', () => {
    const { builder, pending } = setup();
    const outer = new AbortController();
    const deadline = builder.startDeadline(outer.signal);
    const reason = new Error('cancelled');
    outer.abort(reason);
    expect(deadline.signal.reason).toBe(reason);
    deadline.clear();
    expect(pending.size).toBe(0);
  });

  it('refuses a time limit longer than a Node timer can keep', () => {
    const make = (timeoutMs: number) =>
      new BuildxBuilder({
        instanceId: INSTANCE_ID,
        limits: { ...LIMITS, timeoutMs },
        runDir: '/runs',
      });
    expect(() => make(2 ** 31 - 1)).not.toThrow();
    expect(() => make(2 ** 31)).toThrow(TypeError);
  });

  it('kills a build that ignores SIGTERM after the grace time, when aborted', async () => {
    const docker = fakeDocker({ build: 'hang', ignoreSigterm: true });
    const clock = manualTimers();
    const builder = new BuildxBuilder({
      instanceId: INSTANCE_ID,
      limits: LIMITS,
      runDir: join(tempDir(), 'runs'),
      binary: docker.binary,
      timers: clock.timers,
    });
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    const run = options((chunk) => chunk.toString().includes('started') && started());
    const result = builder.build(JOB, run);
    await running;

    const reason = new Error('stopping');
    run.controller.abort(reason);
    clock.fire(KILL_GRACE_MS);
    await expect(result).rejects.toBe(reason);
    expect(alive(docker.recorded()[0]?.pid ?? 0)).toBe(false);
  });

  it('fails a build that exits with an error with build_failed', async () => {
    const { builder } = setup({ build: 'fail' });
    await expect(builder.build(JOB, options())).rejects.toMatchObject({ code: 'build_failed' });
  });

  it('prunes the build cache of its own builder down to the limit, after checking it', async () => {
    const { builder, recorded } = setup({ builder: stored, container: running });
    await builder.prune(new AbortController().signal);
    expect(recorded().at(-1)?.args).toEqual([
      'buildx',
      'prune',
      '--builder',
      builder.name,
      '--force',
      '--max-used-space',
      String(10 * 1024 ** 3),
    ]);
    expect(recorded().map((call) => call.args[1])).toContain('ls');
  });

  it('does not prune or create a builder that does not exist', async () => {
    const { builder, recorded } = setup();
    await builder.prune(new AbortController().signal);
    expect(recorded().map((call) => call.args[1])).toEqual(['inspect', 'ls']);
  });

  it('does not create the missing container of its builder to prune, so pulls nothing', async () => {
    const { builder, recorded } = setup({ builder: stored });
    await builder.prune(new AbortController().signal);
    const calls = recorded().map((call) => call.args.slice(0, 2).join(' '));
    expect(calls).toEqual(['context inspect', 'buildx ls', 'container ls']);
  });

  it('reports a Docker CLI that cannot be started', async () => {
    const builder = new BuildxBuilder({
      instanceId: INSTANCE_ID,
      limits: LIMITS,
      runDir: join(tempDir(), 'runs'),
      binary: join(tempDir(), 'missing'),
    });
    await expect(builder.build(JOB, options())).rejects.toMatchObject({
      code: 'build_failed',
      message: 'The Docker CLI could not be started.',
    });
  });

  it('removes the locks of commands that ended with an earlier server', async () => {
    const { builder, runDir } = setup();
    mkdirSync(runDir);
    writeFileSync(join(runDir, `${'a'.repeat(32)}.lock`), '');
    writeFileSync(join(runDir, 'unrelated'), '');
    await builder.recover(new AbortController().signal);
    expect(readdirSync(runDir)).toEqual(['unrelated']);
  });

  it('stops a command when the server dies, and the next server waits until it has ended', async () => {
    // The CLI ignores SIGTERM, so it lives until its runner kills it after the grace time.
    const docker = fakeDocker({ build: 'hang', ignoreSigterm: true });
    const runDir = join(tempDir(), 'runs');
    mkdirSync(runDir);
    const lockFile = join(runDir, `${'b'.repeat(32)}.lock`);
    // A server that runs a build the way BuildxBuilder does, with a short grace time.
    const serverScript = `
      const { spawn } = require('node:child_process');
      const [runner, lockFile, binary] = process.argv.slice(1);
      const child = spawn(
        process.execPath,
        ['-e', runner, lockFile, String(process.pid), '300', binary, 'buildx', 'build'],
        { detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] },
      );
      child.stderr.on('data', (chunk) => {
        if (chunk.toString().includes('started')) process.stdout.write('started');
      });
    `;
    const server = spawn(process.execPath, ['-e', serverScript, RUNNER, lockFile, docker.binary], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    await once(server.stdout, 'data');
    const cli = docker.recorded()[0]?.pid ?? 0;

    server.kill('SIGKILL');
    await once(server, 'exit');
    expect(alive(cli)).toBe(true);
    const builder = new BuildxBuilder({
      instanceId: INSTANCE_ID,
      limits: LIMITS,
      runDir,
      binary: docker.binary,
      timers: systemTimers,
    });
    await builder.recover(new AbortController().signal);
    expect(alive(cli)).toBe(false);
    expect(readdirSync(runDir)).toEqual([]);
  });
});
