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
  /** The builder `buildx ls` lists under the expected name before any create. */
  builder?: unknown;
  /** The `HostConfig` of its BuildKit container. */
  hostConfig?: unknown;
}

/**
 * A `docker` binary that records each call (arguments and the names of its environment variables)
 * and acts as told. It is a Node script, run by the same Node as the tests. `buildx create` stores
 * the builder it was asked for, which `buildx ls` and `container inspect` then report.
 */
function fakeDocker(behaviour: Behaviour = {}) {
  const dir = tempDir();
  const calls = join(dir, 'calls.jsonl');
  const state = join(dir, 'state.json');
  const binary = join(dir, 'docker');
  writeFileSync(
    state,
    JSON.stringify({
      builder: behaviour.builder ?? null,
      hostConfig: behaviour.hostConfig ?? null,
    }),
  );
  const script = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, env: Object.keys(process.env).sort(), pid: process.pid }) + '\\n');
const behaviour = ${JSON.stringify({ build: behaviour.build })};
const stored = JSON.parse(fs.readFileSync(${JSON.stringify(state)}, 'utf8'));
const save = () => fs.writeFileSync(${JSON.stringify(state)}, JSON.stringify(stored));
const [group, command] = args;
if (group === 'context' && command === 'inspect') {
  process.stdout.write(${JSON.stringify(ENDPOINT)} + '\\n');
  process.exit(0);
}
if (group === 'container' && command === 'inspect') {
  if (stored.hostConfig === null) process.exit(1);
  process.stdout.write(JSON.stringify(stored.hostConfig) + '\\n');
  process.exit(0);
}
if (group !== 'buildx') process.exit(64);
if (command === 'ls') {
  const others = [
    { Name: 'default', Driver: 'docker', Nodes: [{ Name: 'default', Endpoint: 'default' }] },
    { Name: 'someone-else', Driver: 'docker-container', Nodes: [] },
  ];
  for (const builder of [...others, stored.builder]) {
    if (builder !== null) process.stdout.write(JSON.stringify(builder) + '\\n');
  }
  process.stdout.write('WARNING: not JSON\\n');
  process.exit(0);
}
if (command === 'create') {
  if (stored.builder !== null) process.exit(1);
  const name = args[args.indexOf('--name') + 1];
  const opts = {};
  args.forEach((arg, index) => {
    if (arg !== '--driver-opt') return;
    const [key, value] = args[index + 1].split('=');
    opts[key] = value;
  });
  stored.builder = {
    Name: name,
    Driver: args[args.indexOf('--driver') + 1],
    Nodes: [{ Name: name + '0', Endpoint: args.at(-1), DriverOpts: opts, Status: 'running' }],
  };
  stored.hostConfig = {
    Memory: parseInt(opts.memory) * ${MIB},
    MemorySwap: parseInt(opts['memory-swap']) * ${MIB},
    CpuPeriod: Number(opts['cpu-period']),
    CpuQuota: Number(opts['cpu-quota']),
    Privileged: true,
  };
  save();
  process.stdout.write(name + '\\n');
  process.exit(0);
}
if (command === 'inspect') process.exit(0);
if (command === 'build') {
  process.stderr.write('#1 [internal] load build definition from Dockerfile\\n');
  if (behaviour.build === 'hang') {
    process.stderr.write('started\\n');
    setInterval(() => {}, 1000);
  } else if (behaviour.build === 'fail') {
    process.stderr.write('#5 ERROR: process did not complete successfully: exit code: 2\\n');
    process.exit(1);
  } else {
    fs.writeFileSync(args[args.indexOf('--iidfile') + 1], ${JSON.stringify(IMAGE_ID)} + '\\n');
  }
}
`;
  writeFileSync(binary, script);
  chmodSync(binary, 0o755);
  const recorded = (): { args: string[]; env: string[]; pid: number }[] =>
    existsSync(calls)
      ? readFileSync(calls, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as { args: string[]; env: string[]; pid: number })
      : [];
  return { binary, recorded };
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

// Each test only waits for its own processes, so they run at the same time.
describe.concurrent('BuildxBuilder', () => {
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
    const { builder, recorded } = setup();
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
    expect(call?.env.filter((name) => !name.startsWith('LC_') && name !== 'PWD')).toEqual([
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
    const docker = fakeDocker({ build: 'hang' });
    // The fake ignores SIGTERM, like a stuck process.
    writeFileSync(
      docker.binary,
      readFileSync(docker.binary, 'utf8').replace(
        "const fs = require('node:fs');",
        "const fs = require('node:fs'); process.on('SIGTERM', () => {});",
      ),
    );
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
    const docker = fakeDocker({ build: 'hang' });
    // The CLI ignores SIGTERM, so it lives until its runner kills it after the grace time.
    writeFileSync(
      docker.binary,
      readFileSync(docker.binary, 'utf8').replace(
        "const fs = require('node:fs');",
        "const fs = require('node:fs'); process.on('SIGTERM', () => {});",
      ),
    );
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
