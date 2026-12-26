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

interface Behaviour {
  /** What `buildx build` does. */
  build?: 'succeed' | 'fail' | 'hang';
  /** Whether `buildx build` ignores `SIGTERM`, like a stuck process. */
  ignoreSigterm?: boolean;
  /** The builder `buildx ls` lists under the expected name before any create. */
  builder?: unknown;
  /** The `HostConfig` of its BuildKit container. */
  hostConfig?: unknown;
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
 * `buildx ls` and `container inspect` then report.
 */
function fakeDocker(behaviour: Behaviour = {}) {
  const dir = tempDir();
  const calls = join(dir, 'calls');
  const envFile = join(dir, 'env.json');
  const builderFile = join(dir, 'builder.json');
  const hostFile = join(dir, 'host.json');
  const binary = join(dir, 'docker');
  const buildScript = join(dir, 'build.js');
  if (behaviour.builder !== undefined) {
    writeFileSync(builderFile, `${JSON.stringify(behaviour.builder)}\n`);
  }
  if (behaviour.hostConfig !== undefined) {
    writeFileSync(hostFile, `${JSON.stringify(behaviour.hostConfig)}\n`);
  }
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
'container inspect')
  [ -f ${q(hostFile)} ] || exit 1
  cat ${q(hostFile)}
  exit 0 ;;
'buildx ls')
  printf '%s\\n' ${others.join(' ')}
  if [ -f ${q(builderFile)} ]; then cat ${q(builderFile)}; fi
  printf 'WARNING: not JSON\\n'
  exit 0 ;;
'buildx create')
  [ -f ${q(builderFile)} ] && exit 1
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
    --bootstrap) ;;
    *) endpoint=$1 ;;
    esac
    shift
  done
  printf '{"Name":"%s","Driver":"%s","Nodes":[{"Name":"%s0","Endpoint":"%s","DriverOpts":{"memory":"%s","memory-swap":"%s","cpu-period":"%s","cpu-quota":"%s"},"Status":"running"}]}\\n' \\
    "$name" "$driver" "$name" "$endpoint" "$memory" "$swap" "$period" "$quota" > ${q(builderFile)}
  printf '{"Memory":%s,"MemorySwap":%s,"CpuPeriod":%s,"CpuQuota":%s,"Privileged":true}\\n' \\
    "$((\${memory%m} * ${MIB}))" "$((\${swap%m} * ${MIB}))" "$period" "$quota" > ${q(hostFile)}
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
  return { binary, recorded, buildEnv };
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
      ['buildx', 'inspect', '--bootstrap', builder.name],
      [
        'container',
        'inspect',
        '--format',
        '{{json .HostConfig}}',
        `buildx_buildkit_${builder.name}0`,
      ],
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
        '--bootstrap',
        ENDPOINT,
      ],
      ['buildx', 'ls', '--format', 'json'],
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
  const limits = {
    Memory: 2048 * MIB,
    MemorySwap: 2048 * MIB,
    CpuPeriod: 100_000,
    CpuQuota: 200_000,
  };
  const builderNamed = (name: string, change: Partial<typeof ours> = {}, nodes = 1) => {
    const { Driver, ...node } = { ...ours, ...change };
    return {
      Name: name,
      Driver,
      Nodes: Array.from({ length: nodes }, (_, index) => ({ Name: `${name}${index}`, ...node })),
    };
  };
  const NAME = new BuildxBuilder({ instanceId: INSTANCE_ID, limits: LIMITS, runDir: '/runs' }).name;

  it.each([
    [
      'other limits',
      builderNamed(NAME, { DriverOpts: { ...ours.DriverOpts, memory: '8192m' } }),
      limits,
    ],
    ['another endpoint', builderNamed(NAME, { Endpoint: 'tcp://10.0.0.9:2376' }), limits],
    ['another driver', builderNamed(NAME, { Driver: 'remote' }), limits],
    ['two nodes', builderNamed(NAME, {}, 2), limits],
    ['a container with other limits', builderNamed(NAME), { ...limits, Memory: 0, MemorySwap: 0 }],
  ])('refuses a builder with its name and %s, and leaves it alone', async (_, existing, host) => {
    const { builder, recorded } = setup({ builder: existing, hostConfig: host });
    await expect(builder.prepare(options())).rejects.toMatchObject({ code: 'builder_conflict' });
    const commands = recorded().map((call) => call.args.slice(0, 2).join(' '));
    expect(commands).not.toContain('buildx create');
    expect(commands).not.toContain('buildx rm');
  });

  it('refuses to prune a builder with its name and another configuration', async () => {
    const { builder, recorded } = setup({ builder: builderNamed(NAME), hostConfig: {} });
    await expect(builder.prune(new AbortController().signal)).rejects.toMatchObject({
      code: 'builder_conflict',
    });
    expect(recorded().map((call) => call.args[1])).not.toContain('prune');
  });

  it('accepts a builder that another server of this installation created', async () => {
    const { builder, recorded } = setup({ builder: builderNamed(NAME), hostConfig: limits });
    await builder.prepare(options());
    expect(recorded().map((call) => call.args[1])).not.toContain('create');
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

  it('stops a build that passes the time limit and fails it with build_timeout', async () => {
    const { builder, recorded, fire, pending } = setup({ build: 'hang' });
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    const result = builder.build(
      JOB,
      options((chunk) => chunk.toString().includes('started') && started()),
    );
    await running;
    expect([...pending].map((timer) => timer.ms)).toEqual([TIMEOUT_MS]);

    fire(TIMEOUT_MS);
    await expect(result).rejects.toMatchObject({
      code: 'build_timeout',
      message: 'The build passed its time limit of 900 seconds.',
    });
    expect(alive(recorded()[0]?.pid ?? 0)).toBe(false);
    // The kill that follows SIGTERM was cancelled once the process ended.
    expect(pending.size).toBe(0);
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
    const { builder, recorded } = setup({ builder: builderNamed(NAME), hostConfig: limits });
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
