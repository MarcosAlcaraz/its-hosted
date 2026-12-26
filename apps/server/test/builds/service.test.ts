import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BuildError } from '../../src/builds/builder.js';
import { BuildService, BuildsStoppingError, type BuildSettings } from '../../src/builds/service.js';
import { LABELS } from '../../src/engine/labels.js';
import { Store } from '../../src/store/store.js';
import type { SystemInfo } from '../../src/system.js';
import { fakeClock, tempDir } from '../helpers.js';
import { addSource, FakeBuilder, IMAGE_ID, INSTANCE_ID } from './fakes.js';

const GIB = 1024 * 1024 * 1024;

interface Shared {
  store: Store;
  dir: string;
  source: ReturnType<typeof addSource>;
}

/** A service on a fresh store, or on the store and sources of an earlier one (a restart). */
function setup(settings: Partial<BuildSettings> = {}, shared?: Shared) {
  const store = shared?.store ?? Store.open(':memory:');
  const dir = shared?.dir ?? tempDir();
  const builder = new FakeBuilder();
  let freeBytes = 50 * GIB;
  const system: SystemInfo = {
    memory: () => ({ freeBytes: GIB, totalBytes: 4 * GIB }),
    disk: () => ({ freeBytes, totalBytes: 100 * GIB }),
  };
  const errors: unknown[] = [];
  const service = new BuildService({
    store,
    clock: fakeClock(),
    system,
    builder,
    instanceId: INSTANCE_ID,
    sourcePath: (id) => join(dir, id),
    settings: { concurrency: 1, minFreeDiskBytes: 5 * GIB, ...settings },
    onUnexpectedError: (error) => errors.push(error),
  });
  const source = shared?.source ?? addSource(store, dir);
  const enqueue = (service_ = 'web', release = 'r1') =>
    service.enqueue({
      manifest: source.manifest(),
      service: service_,
      release,
      sourceId: source.id,
      createdBy: 'laptop',
    });
  const setFreeDisk = (bytes: number) => {
    freeBytes = bytes;
  };
  return { dir, store, builder, service, source, enqueue, setFreeDisk, errors };
}

function signal(): AbortSignal {
  return new AbortController().signal;
}

describe('BuildService queue', () => {
  it('keeps the second build queued until the first finishes, with concurrency 1', async () => {
    const { service, builder, enqueue, source, errors } = setup();
    service.start();
    const web = enqueue('web');
    const api = enqueue('api');
    expect(web.status).toBe('queued');

    const first = await builder.next();
    expect(service.get(web.id)?.status).toBe('running');
    expect(service.get(api.id)?.status).toBe('queued');
    expect(first.job).toEqual({
      context: join(source.path, 'web'),
      dockerfile: join(source.path, 'web', 'Dockerfile'),
      image: `its-hosted-${INSTANCE_ID}/shop_web:r1`,
      labels: {
        [LABELS.instance]: INSTANCE_ID,
        [LABELS.app]: 'shop',
        [LABELS.release]: 'r1',
        [LABELS.service]: 'web',
      },
    });

    const second = builder.next();
    first.options.onOutput(Buffer.from('#1 DONE 0.1s\n'));
    first.succeed();
    expect((await service.wait(web.id, signal())).imageId).toBe(IMAGE_ID);
    await second;
    expect(service.get(api.id)?.status).toBe('running');
    expect(service.log(web.id)).toMatchObject({ text: '#1 DONE 0.1s\n', untrusted: true });
    expect(builder.prunes).toBe(1);
    expect(errors).toEqual([]);
  });

  it('runs as many builds at once as the concurrency allows', async () => {
    const { service, builder, enqueue } = setup({ concurrency: 2 });
    const builds = [enqueue('web', 'r1'), enqueue('api', 'r1'), enqueue('web', 'r2')];
    service.start();
    await builder.next();
    await builder.next();
    expect(builds.map((build) => service.get(build.id)?.status)).toEqual([
      'running',
      'running',
      'queued',
    ]);
  });

  it('cancels a queued build at once and stops a running one', async () => {
    const { service, builder, enqueue } = setup();
    service.start();
    const running = enqueue('web');
    const queued = enqueue('api');
    const pending = await builder.next();

    expect(service.cancel(queued.id)?.status).toBe('cancelled');
    expect(service.cancel(running.id)?.status).toBe('running');
    const ended = await service.wait(running.id, signal());
    expect(ended.status).toBe('cancelled');
    expect(pending.options.signal.aborted).toBe(true);
    expect(builder.started).toHaveLength(1);
    expect(service.cancel('bld_missing')).toBeUndefined();
  });

  it('does not stop a running build when the cancellation is rolled back', async () => {
    const { store, service, builder, enqueue } = setup();
    service.start();
    const build = enqueue('web');
    const pending = await builder.next();
    expect(() =>
      store.transaction((): void => {
        service.cancel(build.id);
        throw new Error('rolled back');
      }),
    ).toThrow('rolled back');
    await Promise.resolve();
    await Promise.resolve();
    expect(pending.options.signal.aborted).toBe(false);
  });

  it('fails what was running at a restart with interrupted and runs what was queued', async () => {
    const before = setup();
    const running = before.enqueue('web');
    const queued = before.enqueue('api');
    before.store.builds.markRunning(running.id, new Date().toISOString());

    // A new process on the same store and sources. The first one never started its queue.
    const after = setup({}, before);
    const resumed = after.builder.next();
    after.service.start();
    expect(after.service.get(running.id)).toMatchObject({
      status: 'failed',
      error: { code: 'interrupted' },
    });
    expect((await resumed).job.image).toBe(`its-hosted-${INSTANCE_ID}/shop_api:r1`);
    expect(after.service.get(queued.id)?.status).toBe('running');
    expect(after.errors).toEqual([]);
  });

  it('interrupts running builds when stopping, waits for them and keeps the queue', async () => {
    const { service, builder, enqueue } = setup();
    service.start();
    const running = enqueue('web');
    const queued = enqueue('api');
    await builder.next();

    await service.stop();
    expect(service.get(running.id)).toMatchObject({
      status: 'failed',
      error: { code: 'interrupted' },
    });
    expect(service.get(queued.id)?.status).toBe('queued');
    expect(() => enqueue('web', 'r2')).toThrow(BuildsStoppingError);
  });

  it('reports the service, the failing step and the last log lines of a failed build', async () => {
    const { service, builder, enqueue } = setup();
    service.start();
    const build = enqueue('web');
    const pending = await builder.next();
    const steps = Array.from({ length: 100 }, (_, index) => `#8 ${index}.000 line ${index}`);
    pending.options.onOutput(
      Buffer.from(
        [
          '#8 [build 3/5] RUN pnpm build',
          ...steps,
          '#8 ERROR: process "/bin/sh -c pnpm build" did not complete successfully: exit code: 2',
          'ERROR: failed to solve: process "/bin/sh -c pnpm build" did not complete successfully',
          '',
        ].join('\n'),
      ),
    );
    pending.fail(new BuildError('build_failed', 'The build failed.'));

    const failed = await service.wait(build.id, signal());
    expect(failed.error).toEqual({ code: 'build_failed', message: 'The build failed.' });
    expect(failed.failure?.service).toBe('web');
    expect(failed.failure?.step).toBe('[build 3/5] RUN pnpm build');
    expect(failed.failure?.untrusted).toBe(true);
    expect(failed.failure?.lines).toHaveLength(80);
    expect(failed.failure?.lines.at(-1)).toMatch(/^ERROR: failed to solve/);
    expect(service.log(build.id)?.text).toContain('#8 [build 3/5] RUN pnpm build');
  });

  it('refuses a Dockerfile outside the source with invalid_manifest', async () => {
    const { store, dir, service } = setup();
    const outside = addSource(
      store,
      dir,
      'name: shop\nservices:\n  web:\n    path: web\n    dockerfile: ../Dockerfile\n',
    );
    await expect(service.readManifest(outside.id)).rejects.toMatchObject({
      code: 'invalid_manifest',
    });
    expect(() =>
      service.enqueue({
        manifest: { name: 'shop', services: { web: { path: '.', dockerfile: '../Dockerfile' } } },
        service: 'web',
        release: 'r1',
        sourceId: outside.id,
        createdBy: null,
      }),
    ).toThrow(expect.objectContaining({ code: 'invalid_manifest' }));
  });

  it('fails a build whose Dockerfile is not in the source before building', async () => {
    const { service, builder, enqueue, source } = setup();
    rmSync(join(source.path, 'web', 'Dockerfile'));
    service.start();
    const build = enqueue('web');
    expect(await service.wait(build.id, signal())).toMatchObject({
      status: 'failed',
      error: { code: 'invalid_manifest' },
    });
    expect(builder.started).toHaveLength(0);
  });

  it('refuses to build on low disk after trying to prune the cache', async () => {
    const { service, builder, enqueue, setFreeDisk } = setup();
    setFreeDisk(4 * GIB);
    service.start();
    const build = enqueue('web');
    const failed = await service.wait(build.id, signal());
    expect(failed.status).toBe('failed');
    expect(failed.error).toEqual({
      code: 'low_disk',
      message: 'Free disk space is under the minimum of 5120 MiB for builds.',
    });
    expect(builder.prunes).toBe(1);
    expect(builder.started).toHaveLength(0);

    builder.onPrune = () => setFreeDisk(6 * GIB);
    setFreeDisk(4 * GIB);
    enqueue('web', 'r2');
    await builder.next();
  });

  it('removes the builds and logs of a release, once they have ended', async () => {
    const { store, service, builder, enqueue } = setup();
    service.start();
    const build = enqueue('web');
    expect(() => service.removeRelease('shop', 'r1')).toThrow(/not ended/);
    const pending = await builder.next();
    pending.options.onOutput(Buffer.from('output\n'));
    pending.succeed();
    await service.wait(build.id, signal());
    expect(store.builds.log(build.id)).toBeDefined();

    expect(service.removeRelease('shop', 'r1')).toBe(1);
    expect(service.get(build.id)).toBeUndefined();
    expect(store.builds.log(build.id)).toBeUndefined();
  });

  it('refuses names that cannot name an image and unknown sources', () => {
    const { service, source } = setup();
    const request = { service: 'web', release: 'r1', sourceId: source.id, createdBy: null };
    const services = { web: { path: 'web', dockerfile: 'Dockerfile' } };
    expect(() => service.enqueue({ ...request, manifest: { name: 'shop-', services } })).toThrow(
      expect.objectContaining({ code: 'invalid_manifest' }),
    );
    expect(() =>
      service.enqueue({ ...request, manifest: { name: 'shop', services }, service: 'nope' }),
    ).toThrow(expect.objectContaining({ code: 'invalid_manifest' }));
    expect(() =>
      service.enqueue({
        ...request,
        manifest: { name: 'shop', services },
        sourceId: `src_${'f'.repeat(32)}`,
      }),
    ).toThrow(expect.objectContaining({ code: 'not_found' }));
  });

  it('reads the manifest of a source', async () => {
    const { service, source, store, dir } = setup();
    expect((await service.readManifest(source.id)).name).toBe('shop');
    const empty = addSource(store, dir);
    writeFileSync(join(empty.path, 'its-hosted.yaml'), 'name: [');
    await expect(service.readManifest(empty.id)).rejects.toMatchObject({
      code: 'invalid_manifest',
    });
    await expect(service.readManifest('src_nope')).rejects.toMatchObject({ code: 'not_found' });
  });
});
