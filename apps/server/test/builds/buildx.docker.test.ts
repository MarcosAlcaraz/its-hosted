import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Docker from 'dockerode';
import { afterAll, describe, expect, it } from 'vitest';
import type { Builder } from '../../src/builds/builder.js';
import { BUILDKIT_IMAGE, BuildxBuilder, pinnedImage } from '../../src/builds/buildx.js';
import { BuildService } from '../../src/builds/service.js';
import { generateInstanceId, LABELS } from '../../src/engine/labels.js';
import { Store } from '../../src/store/store.js';
import { fakeClock, fakeSystem, tempDir } from '../helpers.js';
import { addSource } from './fakes.js';

// Runs only under `pnpm test:docker`, on a disposable engine (see test/docker/guard.ts). The first
// build starts BuildKit and pulls its image, so it gets more time than the default.
const BUILD_TIMEOUT_MS = 300_000;
const MIB = 1024 * 1024;
const LIMITS = { cpus: 1, memoryMiB: 1024, timeoutMs: BUILD_TIMEOUT_MS, cacheMaxBytes: 1024 ** 3 };
const docker = new Docker();
const instanceId = generateInstanceId();
/** Kept until the end of the file: `tempDir` would lose the record of the container after one test. */
const sharedDir = mkdtempSync(join(tmpdir(), 'its-hosted-test-'));
const stateDir = join(sharedDir, 'state');
const builder = new BuildxBuilder({
  instanceId,
  limits: LIMITS,
  runDir: join(sharedDir, 'runs'),
  stateDir,
});
/** The time limit of a build that is meant to pass it. */
const STEP_TIMEOUT_MS = 60_000;
/** The argument of the `sleep` that the timed-out build runs, to find its process. */
const STEP_MARK = 'sleep 4242';
/** The instance ids of the other installations, one for each test that makes one. */
const others: string[] = [];
const signal = new AbortController().signal;

/** A builder of another installation, with its own state folder. */
function otherBuilder(): BuildxBuilder {
  const other = generateInstanceId();
  others.push(other);
  return new BuildxBuilder({
    instanceId: other,
    limits: LIMITS,
    runDir: join(tempDir(), 'runs'),
    stateDir: join(tempDir(), 'state'),
  });
}

/**
 * Creates, without starting it, a container like the BuildKit container `owner` would create:
 * same name, labels, BuildKit image, limits and mounts. Only its id was never recorded by `owner`.
 */
function squat(owner: BuildxBuilder): string {
  const created = spawnSync('docker', owner.createArgs(BUILDKIT_IMAGE), { encoding: 'utf8' });
  expect(created.status).toBe(0);
  return created.stdout.trim();
}

/** The immutable id of the local image `reference`. */
function imageIdOf(reference: string): string {
  const inspected = spawnSync('docker', ['image', 'inspect', '--format', '{{.Id}}', reference], {
    encoding: 'utf8',
  });
  expect(inspected.status).toBe(0);
  return inspected.stdout.trim();
}

/** True when the container was never started since it was created. */
async function neverStarted(id: string): Promise<void> {
  const { State } = await docker.getContainer(id).inspect();
  expect(State.Running).toBe(false);
  expect(State.StartedAt).toBe('0001-01-01T00:00:00Z');
}

afterAll(async () => {
  rmSync(sharedDir, { recursive: true, force: true });
  const images = await docker.listImages({
    filters: { label: [`${LABELS.instance}=${instanceId}`] },
  });
  for (const image of images) await docker.getImage(image.Id).remove({ force: true });
  // The BuildKit containers of every installation of this file, with their state volumes.
  for (const id of [instanceId, ...others]) {
    const containers = await docker.listContainers({
      all: true,
      filters: { label: [`${LABELS.instance}=${id}`] },
    });
    for (const container of containers) {
      await docker
        .getContainer(container.Id)
        .remove({ force: true, v: true })
        .catch(() => {});
    }
  }
});

/** A queue on `used` for one source whose services `web` and `api` have these Dockerfiles. */
async function queueFor(used: Builder, release: string, web: string, api: string) {
  const store = Store.open(':memory:');
  const dir = tempDir();
  const source = addSource(store, dir);
  writeFileSync(join(source.path, 'web', 'Dockerfile'), web);
  writeFileSync(join(source.path, 'api', 'Dockerfile'), api);
  const service = new BuildService({
    store,
    clock: fakeClock(),
    system: fakeSystem,
    builder: used,
    instanceId,
    sourcesDir: dir,
    settings: { concurrency: 1, minFreeDiskBytes: 0 },
  });
  const manifest = await service.readManifest(source.id);
  const enqueue = (name: string) =>
    service.enqueue({ manifest, service: name, release, sourceId: source.id, createdBy: null });
  const close = async (): Promise<void> => {
    await service.stop();
    store.close();
  };
  return { service, enqueue, close };
}

/**
 * The processes of the builder's BuildKit container, build steps included, as `ps` lists them.
 * Only a listing that shows BuildKit itself proves anything about the steps it runs.
 */
function buildkitProcesses(): string {
  const listed = spawnSync('docker', ['container', 'exec', builder.containerName, 'ps'], {
    encoding: 'utf8',
  });
  if (listed.status !== 0 || !listed.stdout.includes('buildkitd')) {
    throw new Error('The processes of the BuildKit container could not be listed.');
  }
  return listed.stdout;
}

async function until(check: () => boolean, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Gave up waiting: ${what}.`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

describe('docker buildx', () => {
  it(
    'builds a small image with its labels and reports the failing step of a broken one',
    async () => {
      const foreignTag = `its-hosted-${instanceId}/shop_web:r1`;
      expect(spawnSync('docker', ['pull', '--quiet', 'busybox:1.36']).status).toBe(0);
      expect(spawnSync('docker', ['tag', 'busybox:1.36', foreignTag]).status).toBe(0);
      const foreignId = imageIdOf(foreignTag);

      const store = Store.open(':memory:');
      const dir = tempDir();
      const source = addSource(store, dir);
      writeFileSync(
        join(source.path, 'web', 'Dockerfile'),
        'FROM busybox:1.37\nRUN echo built > /built.txt\n',
      );
      writeFileSync(
        join(source.path, 'api', 'Dockerfile'),
        'FROM busybox:1.37\nRUN echo "compile error" && exit 2\n',
      );
      const service = new BuildService({
        store,
        clock: fakeClock(),
        system: fakeSystem,
        builder,
        instanceId,
        sourcesDir: dir,
        settings: { concurrency: 1, minFreeDiskBytes: 0 },
      });
      const manifest = await service.readManifest(source.id);
      const request = { manifest, release: 'r1', sourceId: source.id, createdBy: null };
      const web = service.enqueue({ ...request, service: 'web' });
      const api = service.enqueue({ ...request, service: 'api' });
      service.start();

      const built = await service.wait(web.id, signal);
      expect(built.status).toBe('succeeded');
      expect(built.imageId).toMatch(/^sha256:[0-9a-f]{64}$/);
      const image = await docker.getImage(built.image).inspect();
      // One of the two digests the builder reports is the id Docker gives the image, whatever its image store.
      expect([built.imageId, store.builds.get(web.id)?.imageDigest]).toContain(image.Id);
      expect(image.RepoTags).toEqual([built.image]);
      expect(built.image).toMatch(
        new RegExp(`^its-hosted-${instanceId}/shop_web:r1-[0-9a-f]{32}$`),
      );
      // Not even an image under the name of the release loses its tag.
      expect(imageIdOf(foreignTag)).toBe(foreignId);
      expect(image.Config.Labels).toMatchObject({
        [LABELS.instance]: instanceId,
        [LABELS.app]: 'shop',
        [LABELS.release]: 'r1',
        [LABELS.service]: 'web',
      });

      // The limits and labels are those Docker applies to the BuildKit container.
      const buildkit = await docker.getContainer(builder.containerName).inspect();
      expect(buildkit.HostConfig).toMatchObject({
        Memory: 1024 * MIB,
        MemorySwap: 1024 * MIB,
        CpuPeriod: 100_000,
        CpuQuota: 100_000,
      });
      expect(buildkit.Config.Labels).toMatchObject({
        [LABELS.instance]: instanceId,
        [LABELS.builder]: builder.name,
      });
      const [id, digest = '', imageId, entrypoint = '', ...rest] = readFileSync(
        builder.recordFile,
        'utf8',
      )
        .trim()
        .split('\n');
      expect(id).toBe(buildkit.Id);
      expect(buildkit.Config.Image).toBe(pinnedImage(digest));
      expect(imageId).toBe(buildkit.Image);
      expect(JSON.parse(entrypoint)).toEqual(buildkit.Config.Entrypoint);
      expect(rest).toEqual([]);

      const failed = await service.wait(api.id, signal);
      expect(failed.error?.code).toBe('build_failed');
      expect(failed.failure?.service).toBe('api');
      expect(failed.failure?.step).toContain('RUN echo "compile error" && exit 2');
      expect(failed.failure?.lines.join('\n')).toContain('compile error');
      expect(service.log(api.id)?.text).toContain('compile error');

      await service.stop();
      store.close();
    },
    BUILD_TIMEOUT_MS * 2,
  );

  it(
    'never starts or prunes a container like its own that it did not create',
    async () => {
      const foreign = otherBuilder();
      // Same name, labels and configuration as the server would create: only the id is unknown.
      const id = squat(foreign);

      await expect(foreign.prepare({ signal, onOutput: () => {} })).rejects.toMatchObject({
        code: 'builder_conflict',
      });
      await foreign.prune(signal);
      await neverStarted(id);
    },
    BUILD_TIMEOUT_MS,
  );

  it(
    'runs BuildKit from the digest the registry reported, never from another local image with its tag',
    async () => {
      // An image that is not BuildKit, with its entrypoint, given the BuildKit tag locally.
      const dir = tempDir();
      writeFileSync(
        join(dir, 'Dockerfile'),
        'FROM busybox:1.37\nENTRYPOINT ["/usr/bin/buildkitd-entrypoint"]\n',
      );
      const built = spawnSync('docker', ['build', '--quiet', '--tag', BUILDKIT_IMAGE, dir], {
        encoding: 'utf8',
      });
      expect(built.status).toBe(0);
      const substitute = imageIdOf(BUILDKIT_IMAGE);
      try {
        const pinned = otherBuilder();
        await pinned.prepare({ signal, onOutput: () => {} });

        const [, digest = ''] = readFileSync(pinned.recordFile, 'utf8').trim().split('\n');
        const container = await docker.getContainer(pinned.containerName).inspect();
        expect(container.Image).not.toBe(substitute);
        expect(container.Image).toBe(imageIdOf(pinnedImage(digest)));
        expect(container.Config.Image).toBe(pinnedImage(digest));
        expect(container.State.Running).toBe(true);
      } finally {
        await docker
          .getImage(substitute)
          .remove({ force: true })
          .catch(() => {});
      }
    },
    BUILD_TIMEOUT_MS,
  );

  it(
    'never builds on a container put in place of the one it checked',
    async () => {
      const replaced = otherBuilder();
      await replaced.prepare({ signal, onOutput: () => {} });
      const checked = await docker.getContainer(replaced.containerName).inspect();
      // Between the check and the build, someone replaces the container with an exact copy.
      await docker.getContainer(checked.Id).remove({ force: true, v: true });
      const replacement = squat(replaced);
      expect(replacement).not.toBe(checked.Id);

      const dir = tempDir();
      writeFileSync(join(dir, 'Dockerfile'), 'FROM busybox:1.37\nRUN echo replaced\n');
      const job = {
        context: dir,
        dockerfile: join(dir, 'Dockerfile'),
        image: `its-hosted-${instanceId}/replaced_web:r1`,
        labels: { [LABELS.instance]: instanceId },
      };
      await expect(replaced.build(job, { signal, onOutput: () => {} })).rejects.toMatchObject({
        code: 'build_failed',
      });
      await neverStarted(replacement);
      await expect(docker.getImage(job.image).inspect()).rejects.toMatchObject({
        statusCode: 404,
      });
      // The next check finds the recorded container gone and the name taken by another.
      await expect(replaced.prepare({ signal, onOutput: () => {} })).rejects.toMatchObject({
        code: 'builder_conflict',
      });
      await neverStarted(replacement);
    },
    BUILD_TIMEOUT_MS,
  );

  it(
    'stops the work of a build that passed its time limit before the next queued build starts',
    async () => {
      // The same limits name the same builder: started here, so the deadline covers only the build.
      await builder.prepare({ signal, onOutput: () => {} });
      // The same limits and state folder: the same container, recorded by `builder`.
      const timed = new BuildxBuilder({
        instanceId,
        limits: { ...LIMITS, timeoutMs: STEP_TIMEOUT_MS },
        runDir: join(tempDir(), 'runs'),
        stateDir,
      });
      let prepares = 0;
      let atNextBuild: string | undefined;
      let listingFailed: unknown;
      const watching: Builder = {
        startDeadline: (outer) => timed.startDeadline(outer),
        prepare: async (options) => {
          prepares += 1;
          // The first thing the second build does with the builder.
          if (prepares === 2) {
            try {
              atNextBuild = buildkitProcesses();
            } catch (error) {
              listingFailed = error;
            }
          }
          await timed.prepare(options);
        },
        build: (job, options) => timed.build(job, options),
        prune: (limit) => timed.prune(limit),
        recover: (limit) => timed.recover(limit),
      };
      const queue = await queueFor(
        watching,
        'r2',
        `FROM busybox:1.37\nRUN ${STEP_MARK}\n`,
        'FROM busybox:1.37\nRUN echo next\n',
      );
      const slow = queue.enqueue('web');
      const next = queue.enqueue('api');
      await queue.service.start();

      // The step runs in BuildKit before the limit passes, so its process can be seen there.
      await until(
        () => buildkitProcesses().includes(STEP_MARK),
        STEP_TIMEOUT_MS,
        'the step of the slow build',
      );
      const timedOut = await queue.service.wait(slow.id, signal);
      expect(timedOut.error?.code).toBe('build_timeout');
      expect((await queue.service.wait(next.id, signal)).status).toBe('succeeded');
      expect(listingFailed).toBeUndefined();
      // The listing shows BuildKit, so the missing step is evidence that it ended.
      expect(atNextBuild).toContain('buildkitd');
      expect(atNextBuild).not.toContain(STEP_MARK);
      await queue.close();
    },
    BUILD_TIMEOUT_MS,
  );

  it(
    'refuses Dockerfiles that ask for the network.host and security.insecure entitlements',
    async () => {
      const queue = await queueFor(
        builder,
        'r3',
        'FROM busybox:1.37\nRUN --network=host echo host network\n',
        '# syntax=docker/dockerfile:1-labs\nFROM busybox:1.37\nRUN --security=insecure echo insecure\n',
      );
      const host = queue.enqueue('web');
      const insecure = queue.enqueue('api');
      await queue.service.start();

      const cases = [
        [host.id, /network\.host[^\n]*not allowed/],
        [insecure.id, /security\.insecure[^\n]*not allowed/],
      ] as const;
      for (const [id, refusal] of cases) {
        const failed = await queue.service.wait(id, signal);
        expect(failed.error?.code).toBe('build_failed');
        expect(queue.service.log(id)?.text).toMatch(refusal);
        await expect(docker.getImage(failed.image).inspect()).rejects.toMatchObject({
          statusCode: 404,
        });
      }
      await queue.close();
    },
    BUILD_TIMEOUT_MS,
  );
});
