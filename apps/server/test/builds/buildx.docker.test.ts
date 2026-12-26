import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Docker from 'dockerode';
import { afterAll, describe, expect, it } from 'vitest';
import { BuildxBuilder } from '../../src/builds/buildx.js';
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
const builder = new BuildxBuilder({ instanceId, limits: LIMITS, runDir: join(tempDir(), 'runs') });
/** A builder of another installation, whose name someone took first with other limits. */
const taken = new BuildxBuilder({
  instanceId: generateInstanceId(),
  limits: LIMITS,
  runDir: join(tempDir(), 'runs'),
});

afterAll(async () => {
  const images = await docker.listImages({
    filters: { label: [`${LABELS.instance}=${instanceId}`] },
  });
  for (const image of images) await docker.getImage(image.Id).remove({ force: true });
  for (const name of [builder.name, taken.name]) {
    spawnSync('docker', ['buildx', 'rm', '--force', name], { stdio: 'ignore' });
  }
});

describe('docker buildx', () => {
  it(
    'builds a small image with its labels and reports the failing step of a broken one',
    async () => {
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
        sourcePath: (id) => join(dir, id),
        settings: { concurrency: 1, minFreeDiskBytes: 0 },
      });
      const manifest = await service.readManifest(source.id);
      const request = { manifest, release: 'r1', sourceId: source.id, createdBy: null };
      const web = service.enqueue({ ...request, service: 'web' });
      const api = service.enqueue({ ...request, service: 'api' });
      service.start();
      const signal = new AbortController().signal;

      const built = await service.wait(web.id, signal);
      expect(built.status).toBe('succeeded');
      expect(built.imageId).toMatch(/^sha256:[0-9a-f]{64}$/);
      const image = await docker.getImage(built.image).inspect();
      expect(image.RepoTags).toContain(`its-hosted-${instanceId}/shop_web:r1`);
      expect(image.Config.Labels).toMatchObject({
        [LABELS.instance]: instanceId,
        [LABELS.app]: 'shop',
        [LABELS.release]: 'r1',
        [LABELS.service]: 'web',
      });

      // The limits are those Docker applies to the BuildKit container, not only what was asked.
      const buildkit = await docker.getContainer(builder.containerName).inspect();
      expect(buildkit.HostConfig).toMatchObject({
        Memory: 1024 * MIB,
        MemorySwap: 1024 * MIB,
        CpuPeriod: 100_000,
        CpuQuota: 100_000,
      });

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

  it('refuses a builder that has its name but other limits, and leaves it alone', async () => {
    const created = spawnSync(
      'docker',
      [
        'buildx',
        'create',
        '--name',
        taken.name,
        '--driver',
        'docker-container',
        '--driver-opt',
        'memory=512m',
      ],
      { stdio: 'ignore' },
    );
    expect(created.status).toBe(0);
    const options = { signal: new AbortController().signal, onOutput: () => {} };

    await expect(taken.prepare(options)).rejects.toMatchObject({ code: 'builder_conflict' });
    await expect(taken.prune(options.signal)).rejects.toMatchObject({ code: 'builder_conflict' });
    const listed = spawnSync('docker', ['buildx', 'ls', '--format', 'json'], { encoding: 'utf8' });
    const kept = listed.stdout
      .split('\n')
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line) as { Name: string; Nodes: { DriverOpts?: object }[] })
      .find((entry) => entry.Name === taken.name);
    expect(kept?.Nodes[0]?.DriverOpts).toEqual({ memory: '512m' });
  });
});
