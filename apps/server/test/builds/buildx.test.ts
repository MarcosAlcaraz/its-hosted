import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { BuildJob } from '../../src/builds/builder.js';
import { BuildxBuilder, KILL_GRACE_MS, type Timers } from '../../src/builds/buildx.js';
import { tempDir } from '../helpers.js';
import { IMAGE_ID, INSTANCE_ID } from './fakes.js';

const TIMEOUT_MS = 900_000;
const LIMITS = { cpus: 2, memoryMiB: 2048, timeoutMs: TIMEOUT_MS, cacheMaxBytes: 10 * 1024 ** 3 };

interface Behaviour {
  /** Exit code of `buildx inspect`. */
  inspect?: number;
  /** What `buildx build` does. */
  build?: 'succeed' | 'fail' | 'hang';
}

/**
 * A `docker` binary that records each call (arguments and the names of its environment variables)
 * and acts as told. It is a Node script, run by the same Node as the tests.
 */
function fakeDocker(behaviour: Behaviour = {}) {
  const dir = tempDir();
  const calls = join(dir, 'calls.jsonl');
  const binary = join(dir, 'docker');
  const script = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, env: Object.keys(process.env).sort(), pid: process.pid }) + '\\n');
const behaviour = ${JSON.stringify(behaviour)};
const [group, command] = args;
if (group !== 'buildx') process.exit(64);
if (command === 'inspect') process.exit(behaviour.inspect ?? 0);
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
  const builder = new BuildxBuilder({
    instanceId: INSTANCE_ID,
    limits: LIMITS,
    binary: docker.binary,
    timers: clock.timers,
    env: { PATH: process.env.PATH, HOME: '/home/server', ITS_HOSTED_SECRET_VALUE: 'hidden' },
  });
  return { builder, ...docker, ...clock };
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

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('BuildxBuilder', () => {
  it('creates the dedicated builder once, with its limits, when it does not exist', async () => {
    const { builder, recorded } = setup({ inspect: 1 });
    await builder.prepare(options());
    await builder.prepare(options());

    expect(builder.name).toMatch(new RegExp(`^its-hosted-${INSTANCE_ID}-[0-9a-f]{8}$`));
    expect(recorded().map((call) => call.args)).toEqual([
      ['buildx', 'inspect', builder.name],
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
      ],
    ]);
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

  it('prunes the build cache of its own builder down to the limit', async () => {
    const { builder, recorded } = setup();
    await builder.prune(new AbortController().signal);
    expect(recorded()[0]?.args).toEqual([
      'buildx',
      'prune',
      '--builder',
      builder.name,
      '--force',
      '--max-used-space',
      String(10 * 1024 ** 3),
    ]);
  });

  it('reports a Docker CLI that cannot be started', async () => {
    const builder = new BuildxBuilder({
      instanceId: INSTANCE_ID,
      limits: LIMITS,
      binary: join(tempDir(), 'missing'),
    });
    await expect(builder.build(JOB, options())).rejects.toMatchObject({
      code: 'build_failed',
      message: 'The Docker CLI could not be started.',
    });
  });
});
