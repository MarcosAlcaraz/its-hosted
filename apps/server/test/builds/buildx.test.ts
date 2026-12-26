import { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { BuildJob } from '../../src/builds/builder.js';
import {
  BUILDKIT_IMAGE,
  BuildxBuilder,
  pinnedImage,
  KILL_GRACE_MS,
  RUNNER,
  systemTimers,
  type Timers,
} from '../../src/builds/buildx.js';
import { BuildService } from '../../src/builds/service.js';
import { DEFAULT_RESTORE_TIMEOUT_MS } from '../../src/gateway/gateway.js';
import { STOP_TIMEOUT_MS } from '../../src/start.js';
import { Store } from '../../src/store/store.js';
import { fakeClock, fakeSystem, tempDir } from '../helpers.js';
import { addSource, IMAGE_ID, INSTANCE_ID } from './fakes.js';

const TIMEOUT_MS = 900_000;
const LIMITS = { cpus: 2, memoryMiB: 2048, timeoutMs: TIMEOUT_MS, cacheMaxBytes: 10 * 1024 ** 3 };

const MIB = 1024 * 1024;
const NAME = new BuildxBuilder({
  instanceId: INSTANCE_ID,
  limits: LIMITS,
  runDir: '/runs',
  stateDir: '/state',
}).name;
const CONTAINER_ID = 'c'.repeat(64);
/** The buildx builder that points at the BuildKit container. */
const BUILDER = `${NAME}-${CONTAINER_ID.slice(0, 12)}`;
const ENDPOINT = `docker-container://${CONTAINER_ID}`;
/** The digest the registry reports for the BuildKit tag, and the id of that image. */
const DIGEST = `sha256:${'d'.repeat(64)}`;
const PINNED = pinnedImage(DIGEST);
const BUILDKIT_ID = `sha256:${'b'.repeat(64)}`;
/** The entrypoint of that image, as in the image buildx uses by default. */
const ENTRYPOINT = ['/usr/bin/buildkitd-entrypoint'];
/** What the server records once it created its BuildKit container. */
const RECORD = `${CONTAINER_ID}\n${DIGEST}\n${BUILDKIT_ID}\n${JSON.stringify(ENTRYPOINT)}\n`;

/** The BuildKit container the server creates, as `docker container inspect` shows it. */
function containerOf(running: boolean, change: Record<string, unknown> = {}) {
  const { HostConfig: host = {}, Config: config = {}, ...rest } = change;
  return {
    Id: CONTAINER_ID,
    Name: `/${NAME}-buildkit`,
    Image: BUILDKIT_ID,
    State: { Running: running },
    Config: {
      Image: PINNED,
      Entrypoint: ENTRYPOINT,
      Cmd: null,
      Labels: { 'its-hosted.instance': INSTANCE_ID, 'its-hosted.builder': NAME },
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
    Mounts: [{ Type: 'volume', Name: 'f'.repeat(64), Destination: '/var/lib/buildkit' }],
    ...rest,
  };
}

interface Behaviour {
  /** What `buildx build` does. `pipe` leaves a pipe where the image id should be. */
  build?: 'succeed' | 'fail' | 'hang' | 'pipe';
  /** Whether `buildx build` ignores `SIGTERM`, like a stuck process. */
  ignoreSigterm?: boolean;
  /** Whether `container create` hangs, like a slow start of the engine. */
  createHangs?: boolean;
  /** What `image pull` prints: by default the digest of the BuildKit image. */
  pull?: 'succeed' | 'fail' | 'no digest';
  /** Whether the server recorded the id of the container before it starts. */
  record?: boolean;
  /** The builder `buildx ls` lists before any create. */
  builder?: unknown;
  /** The container named like the BuildKit container, as `docker container inspect` describes it. */
  container?: unknown;
}

const IMAGE_DIGEST = `sha256:${'d'.repeat(64)}`;

/** Quotes a value for a POSIX shell script. */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * A `docker` binary that records each call (its process id and arguments) and acts as told.
 * Each Docker call already starts a Node runner, so the fake is a POSIX shell script, which
 * starts at once: only `buildx build` runs Node, to record the names of its environment variables
 * and to be stopped like a real build. `container create` creates the stopped BuildKit container
 * unless one has its name, as Docker does; `container start` starts it, whatever its configuration.
 * `buildx create` stores the builder it was asked for, which `buildx ls` then reports.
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
  const created = shellQuote(JSON.stringify(containerOf(false)));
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
'image pull')
  ${
    behaviour.pull === 'fail'
      ? 'exit 1'
      : behaviour.pull === 'no digest'
        ? "printf 'Status: Image is up to date\\n'; exit 0"
        : `printf '%s\\n' 'buildx-stable-1: Pulling from moby/buildkit' 'Digest: ${DIGEST}' 'Status: Image is up to date for ${BUILDKIT_IMAGE}'; exit 0`
  } ;;
'image inspect')
  [ "$5" = ${q(PINNED)} ] || exit 1
  printf '%s\\n' ${q(`${BUILDKIT_ID} ${JSON.stringify(ENTRYPOINT)}`)}
  exit 0 ;;
'container ls')
  if [ -f ${q(containerFile)} ]; then printf '%s\\n' ${CONTAINER_ID}; fi
  exit 0 ;;
'container create')
  ${behaviour.createHangs === true ? "printf 'started\\n' >&2; exec sleep 1000" : ''}
  [ -f ${q(containerFile)} ] && exit 125
  printf '%s\\n' ${created} > ${q(containerFile)}
  printf '%s\\n' ${CONTAINER_ID}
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
    *) endpoint=$1 ;;
    esac
    shift
  done
  printf '{"Name":"%s","Driver":"%s","Nodes":[{"Name":"%s0","Endpoint":"%s","Status":"running"}]}\\n' \\
    "$name" "$driver" "$name" "$endpoint" > ${q(builderFile)}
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
fs.writeFileSync(
  ${JSON.stringify(envFile)},
  JSON.stringify({ names: Object.keys(process.env).sort(), buildx: process.env.BUILDX_CONFIG }),
);
process.stderr.write('#1 [internal] load build definition from Dockerfile\\n');
const behaviour = ${JSON.stringify(behaviour.build ?? 'succeed')};
if (behaviour === 'hang') {
  process.stderr.write('started\\n');
  setInterval(() => {}, 1000);
} else if (behaviour === 'fail') {
  process.stderr.write('#5 ERROR: process did not complete successfully: exit code: 2\\n');
  process.exit(1);
} else if (behaviour === 'pipe') {
  require('node:child_process').execFileSync('mkfifo', [args[args.indexOf('--iidfile') + 1]]);
} else {
  fs.writeFileSync(args[args.indexOf('--iidfile') + 1], ${JSON.stringify(IMAGE_ID)} + '\\n');
  const metadata = { 'containerimage.digest': ${JSON.stringify(IMAGE_DIGEST)} };
  fs.writeFileSync(args[args.indexOf('--metadata-file') + 1], JSON.stringify(metadata));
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
  /** The names of the variables in the environment of the last build, and its `BUILDX_CONFIG`. */
  const buildEnv = (): { names: string[]; buildx: string } =>
    JSON.parse(readFileSync(envFile, 'utf8')) as { names: string[]; buildx: string };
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

function setup(behaviour: Behaviour = {}) {
  const docker = fakeDocker(behaviour);
  const clock = manualTimers();
  const runDir = join(tempDir(), 'runs');
  const stateDir = join(tempDir(), 'state');
  const builder = new BuildxBuilder({
    instanceId: INSTANCE_ID,
    limits: LIMITS,
    runDir,
    stateDir,
    binary: docker.binary,
    timers: clock.timers,
    env: {
      PATH: process.env.PATH,
      HOME: '/home/server',
      BUILDX_CONFIG: '/home/server/.docker/buildx',
      ITS_HOSTED_SECRET_VALUE: 'hidden',
    },
  });
  if (behaviour.record === true) {
    mkdirSync(stateDir);
    writeFileSync(builder.recordFile, RECORD);
  }
  return { builder, runDir, stateDir, ...docker, ...clock };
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

const ls = (filter: string) => [
  'container',
  'ls',
  '--all',
  '--no-trunc',
  '--filter',
  filter,
  '--format',
  '{{.ID}}',
];
const inspect = ['container', 'inspect', '--format', '{{json .}}', CONTAINER_ID];
const listBuilders = ['buildx', 'ls', '--format', 'json'];

/** The buildx builder the server stores for its container, or one changed by someone. */
function remoteBuilder(
  change: { Driver?: string; Endpoint?: string; Flags?: string[] } = {},
  nodes = 1,
) {
  const { Driver = 'remote', ...node } = { Endpoint: ENDPOINT, ...change };
  return {
    Name: BUILDER,
    Driver,
    Nodes: Array.from({ length: nodes }, (_, index) => ({ Name: `${BUILDER}${index}`, ...node })),
  };
}

/** A builder whose container the server recorded and that is ready to build. */
const ready = { record: true, container: containerOf(true), builder: remoteBuilder() };

// Each test only waits for its own processes, so they run at the same time. Every Docker call
// starts a real Node runner, so how long a test takes depends on the load of the machine, not on
// a clock: with the whole suite running, the default limit of 5 seconds is too close.
describe.concurrent('BuildxBuilder', { timeout: 20_000 }, () => {
  it('creates its labelled BuildKit container, records its id and checks it by that id before each use', async () => {
    const { builder, recorded, stateDir } = setup();
    await builder.prepare(options());
    await builder.prepare(options());

    expect(builder.name).toMatch(new RegExp(`^its-hosted-${INSTANCE_ID}-[0-9a-f]{8}$`));
    expect(recorded().map((call) => call.args)).toEqual([
      // Nothing is recorded: no container may have its name yet.
      ls(`name=^/?${NAME}-buildkit$`),
      // The registry reports the digest of the tag; only that digest is used from then on.
      ['image', 'pull', BUILDKIT_IMAGE],
      ['image', 'inspect', '--format', '{{.Id}} {{json .Config.Entrypoint}}', PINNED],
      [
        'container',
        'create',
        '--name',
        `${NAME}-buildkit`,
        '--label',
        `its-hosted.instance=${INSTANCE_ID}`,
        '--label',
        `its-hosted.builder=${NAME}`,
        '--privileged',
        '--memory',
        '2048m',
        '--memory-swap',
        '2048m',
        '--cpu-period',
        '100000',
        '--cpu-quota',
        '200000',
        '--mount',
        `type=volume,target=/var/lib/buildkit,volume-label=its-hosted.instance=${INSTANCE_ID}`,
        PINNED,
      ],
      inspect,
      ['container', 'start', CONTAINER_ID],
      ['container', 'exec', CONTAINER_ID, 'buildctl', 'debug', 'workers'],
      inspect,
      listBuilders,
      // buildx reaches BuildKit with `docker exec` on this id, never on a name.
      ['buildx', 'create', '--name', BUILDER, '--driver', 'remote', ENDPOINT],
      listBuilders,
      // The second build checks the recorded container again, by its id.
      ls(`id=${CONTAINER_ID}`),
      inspect,
      listBuilders,
    ]);
    expect(readFileSync(builder.recordFile, 'utf8')).toBe(RECORD);
    expect(statSync(stateDir).mode & 0o777).toBe(0o700);
    expect(statSync(builder.recordFile).mode & 0o777).toBe(0o600);
  });

  it('runs one check at a time, so two builds at once create one container', async () => {
    const { builder, recorded } = setup();
    await Promise.all([builder.prepare(options()), builder.prepare(options())]);
    const creates = recorded().filter(
      (call) => call.args[0] === 'container' && call.args[1] === 'create',
    );
    expect(creates).toHaveLength(1);
  });

  it('never starts or prunes a container with its name that it did not record, even with its labels and configuration', async () => {
    const { builder, recorded, readContainer } = setup({ container: containerOf(false) });
    await expect(builder.prepare(options())).rejects.toMatchObject({ code: 'builder_conflict' });
    expect(recorded().map((call) => call.args)).toEqual([ls(`name=^/?${NAME}-buildkit$`)]);
    // Without a recorded container there is nothing to prune: Docker is not even asked.
    await builder.prune(new AbortController().signal);
    expect(recorded()).toHaveLength(1);
    expect(readContainer()).toMatchObject({ State: { Running: false } });
    expect(existsSync(builder.recordFile)).toBe(false);
  });

  it.each([
    ['another endpoint', remoteBuilder({ Endpoint: 'docker-container://someone-else' })],
    ['another driver', remoteBuilder({ Driver: 'docker-container' })],
    ['two nodes', remoteBuilder({}, 2)],
    [
      'other buildkitd flags',
      remoteBuilder({ Flags: ['--allow-insecure-entitlement=security.insecure'] }),
    ],
  ])('refuses a stored builder with %s, and leaves it alone', async (_, existing) => {
    const { builder, recorded } = setup({ ...ready, builder: existing });
    await expect(builder.prepare(options())).rejects.toMatchObject({ code: 'builder_conflict' });
    await expect(builder.build(JOB, options())).rejects.toMatchObject({ code: 'build_failed' });
    const commands = recorded().map((call) => call.args.slice(0, 2).join(' '));
    expect(commands).not.toContain('buildx create');
    expect(commands).not.toContain('buildx rm');
    expect(commands).not.toContain('buildx build');
  });

  it.each([
    ['other limits', { HostConfig: { Memory: 0, MemorySwap: 0 } }],
    ['another image reference', { Config: { Image: BUILDKIT_IMAGE } }],
    // Another local image given the BuildKit tag, with its entrypoint: only its id differs.
    ['another image under the same reference', { Image: `sha256:${'e'.repeat(64)}` }],
    ['another command', { Config: { Cmd: ['--allow-insecure-entitlement=security.insecure'] } }],
    ['no labels', { Config: { Labels: null } }],
    [
      'the labels of another installation',
      { Config: { Labels: { 'its-hosted.instance': 'f'.repeat(16), 'its-hosted.builder': NAME } } },
    ],
    ['a bind mount', { HostConfig: { Binds: ['/:/host'] } }],
    ['the host network', { HostConfig: { NetworkMode: 'host' } }],
    ['the host PID namespace', { HostConfig: { PidMode: 'host' } }],
    ['an added capability', { HostConfig: { CapAdd: ['SYS_ADMIN'] } }],
    ['another state folder', { Mounts: [{ Type: 'volume', Name: 'x', Destination: '/data' }] }],
    ['another name', { Name: '/someone-else' }],
    ['another id', { Id: 'd'.repeat(64) }],
  ])('refuses a stopped recorded container with %s and never starts it', async (_, change) => {
    const { builder, recorded, readContainer } = setup({
      record: true,
      container: containerOf(false, change),
    });
    await expect(builder.prepare(options())).rejects.toMatchObject({ code: 'builder_conflict' });
    await expect(builder.prune(new AbortController().signal)).rejects.toMatchObject({
      code: 'builder_conflict',
    });
    const commands = recorded().map((call) => call.args.slice(0, 2).join(' '));
    expect(commands).not.toContain('container start');
    expect(commands).not.toContain('buildx create');
    expect(commands).not.toContain('buildx prune');
    expect(readContainer()).toMatchObject({ State: { Running: false } });
  });

  it('refuses a running recorded container with the limits but another configuration', async () => {
    const { builder } = setup({
      ...ready,
      container: containerOf(true, { Config: { Image: 'evil:latest' } }),
    });
    await expect(builder.prepare(options())).rejects.toMatchObject({ code: 'builder_conflict' });
  });

  it('starts a stopped container of its own by its id, once BuildKit answers', async () => {
    const { builder, recorded, readContainer } = setup({
      ...ready,
      container: containerOf(false),
    });
    await builder.prepare(options());
    expect(recorded().map((call) => call.args)).toEqual([
      ls(`id=${CONTAINER_ID}`),
      inspect,
      ['container', 'start', CONTAINER_ID],
      ['container', 'exec', CONTAINER_ID, 'buildctl', 'debug', 'workers'],
      inspect,
      listBuilders,
    ]);
    expect(readContainer()).toMatchObject({ State: { Running: true } });
  });

  it('creates and records a new container once the recorded one was removed', async () => {
    const { builder, recorded } = setup({ record: true });
    await builder.prepare(options());
    const calls = recorded().map((call) => call.args.slice(0, 2).join(' '));
    expect(calls.slice(0, 5)).toEqual([
      'container ls',
      'container ls',
      'image pull',
      'image inspect',
      'container create',
    ]);
    expect(readFileSync(builder.recordFile, 'utf8')).toBe(RECORD);
  });

  it.each([
    ['fails', 'fail'],
    ['reports no digest', 'no digest'],
  ] as const)('creates nothing when the pull of the BuildKit image %s', async (_, pull) => {
    const { builder, recorded } = setup({ pull });
    await expect(builder.prepare(options())).rejects.toMatchObject({
      code: 'build_failed',
      message: 'The BuildKit image could not be pulled.',
    });
    const commands = recorded().map((call) => call.args.slice(0, 2).join(' '));
    expect(commands).not.toContain('container create');
    expect(existsSync(builder.recordFile)).toBe(false);
  });

  it('refuses a record without the digest and id of the BuildKit image', async () => {
    const { builder, recorded } = setup({ container: containerOf(false) });
    mkdirSync(dirname(builder.recordFile), { recursive: true });
    writeFileSync(builder.recordFile, `${CONTAINER_ID}\n`);
    await expect(builder.prepare(options())).rejects.toMatchObject({ code: 'build_failed' });
    expect(recorded()).toEqual([]);
  });

  it('builds on the checked container with the exact arguments, no entitlements and only the allowed environment', async () => {
    const { builder, recorded, buildEnv, stateDir } = setup(ready);
    await builder.prepare(options());
    const output: Buffer[] = [];
    const result = await builder.build(
      JOB,
      options((chunk) => output.push(chunk)),
    );

    expect(result).toEqual({ imageId: IMAGE_ID, imageDigest: IMAGE_DIGEST });
    const call = recorded().at(-1);
    const iidFile = call?.args[call.args.indexOf('--iidfile') + 1] ?? '';
    expect(call?.args).toEqual([
      'buildx',
      'build',
      '--builder',
      BUILDER,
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
      '--metadata-file',
      join(dirname(iidFile), 'metadata.json'),
      JOB.context,
    ]);
    expect(existsSync(iidFile)).toBe(false);
    // The fake's shell adds its own variables, which do not come from the server.
    const shellSet = new Set(['PWD', 'OLDPWD', 'SHLVL', '_']);
    const { names, buildx } = buildEnv();
    expect(names.filter((name) => !name.startsWith('LC_') && !shellSet.has(name))).toEqual([
      'BUILDX_CONFIG',
      'HOME',
      'PATH',
    ]);
    // The builder is stored where only the server reads it, never in the environment's folder.
    expect(buildx).toBe(join(stateDir, 'buildx'));
    expect(Buffer.concat(output).toString()).toContain('load build definition');
  });

  it('refuses to build before its container passed a check', async () => {
    const { builder, recorded } = setup(ready);
    await expect(builder.build(JOB, options())).rejects.toMatchObject({
      code: 'build_failed',
      message: 'The builder was not prepared.',
    });
    expect(recorded()).toEqual([]);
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

  it('fails with build_timeout when the deadline passes while the container is created', async () => {
    const { builder, recorded, fire, pending } = setup({ createHangs: true });
    const deadline = builder.startDeadline(new AbortController().signal);
    const result = builder.prepare({ signal: deadline.signal, onOutput: () => {} });
    // The output of a creation is not shown: wait until the fake has recorded the call.
    while (!recorded().some((call) => call.args[1] === 'create')) {
      await new Promise((resolve) => setImmediate(resolve));
    }

    fire(TIMEOUT_MS);
    await expect(result).rejects.toMatchObject({ code: 'build_timeout' });
    const create = recorded().at(-1);
    expect(create?.args.slice(0, 2)).toEqual(['container', 'create']);
    expect(alive(create?.pid ?? 0)).toBe(false);
    expect(pending.size).toBe(0);
    expect(existsSync(builder.recordFile)).toBe(false);
  });

  it('fails with build_timeout when the deadline passes while an unusable image id is read', async () => {
    const { builder, recorded, fire } = setup({ ...ready, build: 'pipe' });
    const deadline = builder.startDeadline(new AbortController().signal);
    const limited = { signal: deadline.signal, onOutput: () => {} };
    await builder.prepare(limited);
    const result = builder.build(JOB, limited);
    result.catch(() => {});
    const iidFile = (): string => {
      const args = recorded().find((call) => call.args[1] === 'build')?.args ?? [];
      return args[args.indexOf('--iidfile') + 1] ?? '';
    };
    while (!existsSync(iidFile())) await new Promise((resolve) => setImmediate(resolve));

    // Opens once the builder reads the pipe, so the deadline passes during that read.
    const pipe = await open(iidFile(), 'w');
    fire(TIMEOUT_MS);
    await pipe.writeFile('not an image id');
    await pipe.close();

    await expect(result).rejects.toMatchObject({ code: 'build_timeout' });
    deadline.clear();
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
        stateDir: '/state',
      });
    expect(() => make(2 ** 31 - 1)).not.toThrow();
    expect(() => make(2 ** 31)).toThrow(TypeError);
  });

  it('kills a build that ignores SIGTERM after the grace time, when aborted', async () => {
    const { builder, recorded, fire } = setup({ ...ready, build: 'hang', ignoreSigterm: true });
    await builder.prepare(options());
    let started!: () => void;
    const running = new Promise<void>((resolve) => (started = resolve));
    const run = options((chunk) => chunk.toString().includes('started') && started());
    const result = builder.build(JOB, run);
    await running;

    const reason = new Error('stopping');
    run.controller.abort(reason);
    fire(KILL_GRACE_MS);
    await expect(result).rejects.toBe(reason);
    expect(alive(recorded().at(-1)?.pid ?? 0)).toBe(false);
  });

  it('ends a build that ignores SIGTERM and stores it before the server has to stop', async () => {
    // Builds stop first and the gateway next: both have to fit before the process exits.
    expect(KILL_GRACE_MS + DEFAULT_RESTORE_TIMEOUT_MS).toBeLessThan(STOP_TIMEOUT_MS);

    const { builder, recorded, fire, pending } = setup({
      ...ready,
      build: 'hang',
      ignoreSigterm: true,
    });
    const store = Store.open(':memory:');
    const dir = tempDir();
    const source = addSource(store, dir);
    const service = new BuildService({
      store,
      clock: fakeClock(),
      system: fakeSystem,
      builder,
      instanceId: INSTANCE_ID,
      sourcesDir: dir,
      copiesDir: tempDir(),
      settings: { concurrency: 1, minFreeDiskBytes: 0 },
    });
    await service.start();
    const { id } = service.enqueue({
      manifest: source.manifest(),
      service: 'web',
      release: 'r1',
      sourceId: source.id,
      createdBy: null,
    });
    await vi.waitFor(() => expect(service.log(id)?.text).toContain('started'), 15_000);

    const stopped = service.stop();
    await vi.waitFor(() => expect([...pending].map((timer) => timer.ms)).toContain(KILL_GRACE_MS));
    fire(KILL_GRACE_MS);
    await stopped;
    expect(alive(recorded().at(-1)?.pid ?? 0)).toBe(false);
    expect(store.builds.get(id)).toMatchObject({ status: 'failed', errorCode: 'interrupted' });
    store.close();
  });

  it('fails a build that exits with an error with build_failed', async () => {
    const { builder } = setup({ ...ready, build: 'fail' });
    await builder.prepare(options());
    await expect(builder.build(JOB, options())).rejects.toMatchObject({ code: 'build_failed' });
  });

  it('prunes the build cache of its own container down to the limit, after checking it', async () => {
    const { builder, recorded } = setup(ready);
    await builder.prune(new AbortController().signal);
    expect(recorded().map((call) => call.args)).toEqual([
      ls(`id=${CONTAINER_ID}`),
      inspect,
      listBuilders,
      [
        'buildx',
        'prune',
        '--builder',
        BUILDER,
        '--force',
        '--max-used-space',
        String(10 * 1024 ** 3),
      ],
    ]);
  });

  it('does not create the removed container again to prune, so pulls nothing', async () => {
    const { builder, recorded } = setup({ record: true });
    await builder.prune(new AbortController().signal);
    expect(recorded().map((call) => call.args)).toEqual([ls(`id=${CONTAINER_ID}`)]);
  });

  it('reports a Docker CLI that cannot be started', async () => {
    const builder = new BuildxBuilder({
      instanceId: INSTANCE_ID,
      limits: LIMITS,
      runDir: join(tempDir(), 'runs'),
      stateDir: join(tempDir(), 'state'),
      binary: join(tempDir(), 'missing'),
    });
    await expect(builder.prepare(options())).rejects.toMatchObject({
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

  it('fails the start rather than take a lock it cannot open as released', async () => {
    const { builder, runDir } = setup();
    mkdirSync(runDir);
    // A lock that exists but SQLite cannot open, as when the server runs out of file descriptors.
    const lock = `${'d'.repeat(32)}.lock`;
    symlinkSync(join(tempDir(), 'missing', 'lock'), join(runDir, lock));
    await expect(builder.recover(new AbortController().signal)).rejects.toThrow();
    expect(readdirSync(runDir)).toEqual([lock]);
  });

  it('holds the lock until what the CLI left behind has ended, even if it ignores SIGTERM', async () => {
    const dir = tempDir();
    const runDir = join(dir, 'runs');
    mkdirSync(runDir);
    const leftFile = join(dir, 'left');
    const cli = join(dir, 'docker');
    // Ends at SIGTERM, unlike the process it started, which holds none of its pipes.
    writeFileSync(
      cli,
      `#!/bin/sh
(trap '' TERM; exec sleep 1000) </dev/null >/dev/null 2>&1 3>&- &
echo $! > ${shellQuote(leftFile)}
trap 'exit 0' TERM
echo started
while :; do sleep 0.05; done
`,
    );
    chmodSync(cli, 0o755);
    const lockFile = join(runDir, `${'c'.repeat(32)}.lock`);
    // The grace time never passes, as when the server stops the call and dies before it kills it.
    const runner = spawn(
      process.execPath,
      ['-e', RUNNER, lockFile, String(process.pid), '1000000', cli],
      { detached: true, stdio: ['pipe', 'pipe', 'inherit', 'pipe'] },
    );
    await once(runner.stdout as NodeJS.ReadableStream, 'data');
    const left = Number(readFileSync(leftFile, 'utf8'));
    expect(alive(left)).toBe(true);

    process.kill(-(runner.pid ?? 0), 'SIGTERM');
    await new BuildxBuilder({
      instanceId: INSTANCE_ID,
      limits: LIMITS,
      runDir,
      stateDir: join(dir, 'state'),
      timers: systemTimers,
    }).recover(new AbortController().signal);
    // Killed with the runner; the system may take a moment to collect it.
    await vi.waitFor(() => expect(alive(left)).toBe(false));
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
      stateDir: join(tempDir(), 'state'),
      binary: docker.binary,
      timers: systemTimers,
    });
    await builder.recover(new AbortController().signal);
    expect(alive(cli)).toBe(false);
    expect(readdirSync(runDir)).toEqual([]);
  });
});
