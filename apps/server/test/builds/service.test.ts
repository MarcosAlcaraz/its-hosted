import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { BuildError } from '../../src/builds/builder.js';
import {
  BuildQueueFailedError,
  BuildService,
  BuildsStoppingError,
  type BuildSettings,
} from '../../src/builds/service.js';
import { LABELS } from '../../src/engine/labels.js';
import { SOURCE_TTL_MS, SourceService } from '../../src/sources/service.js';
import { Store } from '../../src/store/store.js';
import type { SystemInfo } from '../../src/system.js';
import { fakeClock, tempDir } from '../helpers.js';
import { addSource, FakeBuilder, IMAGE_ID, INSTANCE_ID } from './fakes.js';

const GIB = 1024 * 1024 * 1024;

interface Shared {
  store: Store;
  dir: string;
  source: ReturnType<typeof addSource>;
  copies?: string;
}

/** A service on a fresh store, or on the store and sources of an earlier one (a restart). */
function setup(settings: Partial<BuildSettings> = {}, shared?: Shared) {
  const store = shared?.store ?? Store.open(':memory:');
  const dir = shared?.dir ?? tempDir();
  const copies = shared?.copies ?? tempDir();
  const clock = fakeClock();
  const builder = new FakeBuilder();
  let freeBytes = (): number => 50 * GIB;
  const system: SystemInfo = {
    memory: () => ({ freeBytes: GIB, totalBytes: 4 * GIB }),
    disk: () => ({ freeBytes: freeBytes(), totalBytes: 100 * GIB }),
  };
  const errors: unknown[] = [];
  const service = new BuildService({
    store,
    clock,
    system,
    builder,
    instanceId: INSTANCE_ID,
    sourcesDir: dir,
    copiesDir: copies,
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
  const setFreeDisk = (bytes: number | (() => number)) => {
    freeBytes = typeof bytes === 'number' ? () => bytes : bytes;
  };
  return { dir, copies, store, clock, builder, service, source, enqueue, setFreeDisk, errors };
}

function signal(): AbortSignal {
  return new AbortController().signal;
}

/**
 * A store in a file, with a second connection that can make its writes fail the way a full disk or
 * a broken file would: the transaction that stores a build result then rolls back.
 */
function fileStore(): Shared & { db: DatabaseSync } {
  const dir = tempDir();
  const file = join(dir, 'its-hosted.db');
  const store = Store.open(file);
  return { store, dir, source: addSource(store, dir), db: new DatabaseSync(file) };
}

/** The folder of the private copies of this installation. */
const copiesOf = (dir: string): string => join(dir, `its-hosted-${INSTANCE_ID}`);

/** The tag of a build of a service of `shop`: it ends with the random part of the build's id. */
function tagOf(service: string, release: string): RegExp {
  return new RegExp(`^its-hosted-${INSTANCE_ID}/shop_${service}:${release}-[0-9a-f]{32}$`);
}

describe('BuildService queue', () => {
  it('keeps the second build queued until the first finishes, with concurrency 1', async () => {
    const { service, builder, enqueue, errors } = setup();
    service.start();
    const web = enqueue('web');
    const api = enqueue('api');
    expect(web.status).toBe('queued');

    const first = await builder.next();
    expect(service.get(web.id)?.status).toBe('running');
    expect(service.get(api.id)?.status).toBe('queued');
    expect(first.job).toEqual({
      context: expect.any(String) as string,
      dockerfile: join(first.job.context, 'Dockerfile'),
      image: expect.stringMatching(tagOf('web', 'r1')) as string,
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
    await after.service.start();
    expect(after.service.get(running.id)).toMatchObject({
      status: 'failed',
      error: { code: 'interrupted' },
      failure: { service: 'web', step: null, lines: [], untrusted: true },
    });
    expect((await resumed).job.image).toMatch(tagOf('api', 'r1'));
    expect(after.service.get(queued.id)?.status).toBe('running');
    expect(after.errors).toEqual([]);
  });

  it('starts nothing until the builder has ended what the previous process left running', async () => {
    const before = setup();
    const left = before.enqueue('web');
    const queued = before.enqueue('api');
    before.store.builds.markRunning(left.id, new Date().toISOString());

    const after = setup({}, before);
    let recovered!: () => void;
    after.builder.recovery = new Promise((resolve) => (recovered = resolve));
    const started = after.service.start();
    await Promise.resolve();
    await Promise.resolve();
    expect(after.builder.recovers).toBe(1);
    // The leftover still holds its place in the queue, so nothing else starts beside it.
    expect(after.service.get(left.id)?.status).toBe('running');
    expect(after.service.get(queued.id)?.status).toBe('queued');
    expect(after.builder.started).toHaveLength(0);

    recovered();
    await started;
    expect(after.service.get(left.id)?.error?.code).toBe('interrupted');
    expect((await after.builder.next()).job.image).toMatch(tagOf('api', 'r1'));
  });

  it('settles a wait that began during the recovery once the leftover build is interrupted', async () => {
    const before = setup();
    const left = before.enqueue('web');
    before.store.builds.markRunning(left.id, new Date().toISOString());

    const after = setup({}, before);
    let recovered!: () => void;
    after.builder.recovery = new Promise((resolve) => (recovered = resolve));
    const started = after.service.start();
    const waiting = after.service.wait(left.id, signal());

    recovered();
    await started;
    await expect(waiting).resolves.toMatchObject({
      id: left.id,
      status: 'failed',
      error: { code: 'interrupted' },
    });
  });

  it('keeps the source of a queued build past the retention time and builds it after a restart', async () => {
    const before = setup();
    const queued = before.enqueue('web');
    const sources = new SourceService({
      store: before.store,
      clock: before.clock,
      dir: before.dir,
      limits: { maxUploadBytes: 1024, maxExtractedBytes: 1024, maxFiles: 1 },
    });
    // The server was down for two days.
    before.clock.advance(2 * SOURCE_TTL_MS);
    await sources.start();
    await sources.stop();
    expect(before.store.sources.get(before.source.id)).toBeDefined();

    const after = setup({}, before);
    await after.service.start();
    const pending = await after.builder.next();
    pending.succeed();
    expect((await after.service.wait(queued.id, signal())).status).toBe('succeeded');

    // Once no build needs it, the source expires as usual.
    before.clock.advance(2 * SOURCE_TTL_MS);
    expect(await sources.sweep()).toBe(1);
    expect(before.store.sources.get(before.source.id)).toBeUndefined();
  });

  it('ends a build cancelled while its cache is pruned as cancelled', async () => {
    const { service, builder, enqueue, store } = setup();
    let pruning!: () => void;
    const pruned = new Promise<void>((resolve) => (pruning = resolve));
    let finishPrune!: () => void;
    // A prune that does not stop when aborted, the worst case.
    builder.onPrune = () => {
      pruning();
      return new Promise((resolve) => (finishPrune = resolve));
    };
    service.start();
    const build = enqueue('web');
    (await builder.next()).succeed();
    await pruned;

    expect(service.cancel(build.id)?.status).toBe('running');
    await Promise.resolve();
    finishPrune();
    const ended = await service.wait(build.id, signal());
    expect(ended.status).toBe('cancelled');
    expect(ended.imageId).toBeUndefined();
    expect(store.builds.get(build.id)?.status).toBe('cancelled');
  });

  it('keeps client tokens out of the log and the failure summary, even when split', async () => {
    const { service, builder, enqueue, store } = setup();
    service.start();
    const build = enqueue('web');
    const pending = await builder.next();
    const token = `ih_${'t0Ken-_'.repeat(6)}q`;
    pending.options.onOutput(
      Buffer.from(`#5 [web 2/2] RUN ./build\n#5 0.1 using ${token.slice(0, 9)}`),
    );
    // While the build runs, the log shows nothing of a possible token.
    expect(service.log(build.id)?.text).not.toContain('ih_');
    pending.options.onOutput(Buffer.from(`${token.slice(9)}\n#5 ERROR: exit code: 1\n`));
    pending.fail(new BuildError('build_failed', 'The build failed.'));

    const failed = await service.wait(build.id, signal());
    const texts = [
      JSON.stringify(failed),
      JSON.stringify(service.log(build.id)),
      JSON.stringify(store.builds.get(build.id)),
      JSON.stringify(store.builds.log(build.id)),
    ];
    for (const text of texts) expect(text).not.toContain(token.slice(0, 12));
    expect(failed.failure?.lines).toContain('#5 0.1 using [redacted]');
    expect(service.log(build.id)?.text).toContain('#5 0.1 using [redacted]\n');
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
      failure: { service: 'web', step: null, lines: [], untrusted: true },
    });
    expect(builder.started).toHaveLength(0);
  });

  it('refuses a source folder replaced by a link to a folder outside the uploads', async () => {
    const { service, builder, enqueue, source, store } = setup();
    const build = enqueue('web');
    // A complete source outside the uploads folder, put in place of the uploaded one.
    const elsewhere = addSource(store, tempDir());
    rmSync(source.path, { recursive: true });
    symlinkSync(elsewhere.path, source.path, 'dir');

    await expect(service.readManifest(source.id)).rejects.toMatchObject({ code: 'not_found' });
    service.start();
    expect(await service.wait(build.id, signal())).toMatchObject({
      status: 'failed',
      error: { code: 'not_found' },
    });
    expect(builder.prepares).toBe(0);
    expect(builder.started).toHaveLength(0);
  });

  it('builds from the uploads folder even when its own path goes through a link', async () => {
    const { service, builder, enqueue, dir, source } = setup();
    const moved = join(tempDir(), 'uploads');
    renameSync(dir, moved);
    symlinkSync(moved, dir, 'dir');

    expect((await service.readManifest(source.id)).name).toBe('shop');
    service.start();
    enqueue('web');
    const { job } = await builder.next();
    expect(readFileSync(job.dockerfile, 'utf8')).toBe(
      readFileSync(join(moved, source.id, 'web', 'Dockerfile'), 'utf8'),
    );
  });

  it('builds from a private copy of what it checked, whatever is put in its place later', async () => {
    const { service, builder, enqueue, source, copies } = setup();
    const web = join(source.path, 'web');
    mkdirSync(join(web, 'src'));
    writeFileSync(join(web, 'src', 'run.sh'), 'checked', { mode: 0o755 });
    const elsewhere = tempDir();
    writeFileSync(join(elsewhere, 'Dockerfile'), 'FROM elsewhere\n');
    // After the check and before the build, the context becomes a link to another folder.
    builder.onPrepare = () => {
      renameSync(web, join(source.path, 'moved'));
      symlinkSync(elsewhere, web, 'dir');
    };
    service.start();
    const build = enqueue('web');
    const { job, succeed } = await builder.next();

    expect(dirname(job.context)).toBe(copiesOf(copies));
    expect(statSync(job.context).mode & 0o777).toBe(0o700);
    expect(readFileSync(job.dockerfile, 'utf8')).not.toContain('elsewhere');
    const script = join(job.context, 'src', 'run.sh');
    expect(readFileSync(script, 'utf8')).toBe('checked');
    expect(statSync(script).mode & 0o777).toBe(0o755);

    succeed();
    await service.wait(build.id, signal());
    expect(readdirSync(copiesOf(copies))).toEqual([]);
  });

  it('refuses a source where a link was put after the check, and removes the copy', async () => {
    const { service, builder, enqueue, source, copies } = setup();
    builder.onPrepare = () => symlinkSync('/etc', join(source.path, 'web', 'src'), 'dir');
    service.start();
    const build = enqueue('web');
    expect(await service.wait(build.id, signal())).toMatchObject({
      status: 'failed',
      error: { code: 'invalid_manifest' },
    });
    expect(builder.started).toHaveLength(0);
    expect(readdirSync(copiesOf(copies))).toEqual([]);
  });

  it('removes at the start the copies its previous process left, and nothing else', async () => {
    const { service, copies } = setup();
    const own = copiesOf(copies);
    mkdirSync(own, { mode: 0o700 });
    mkdirSync(join(own, 'context-abc123'));
    // Not made by the server, however similar the names are.
    const others = [`${own}-context-abc123`, join(copies, 'context-abc123')];
    for (const dir of others) mkdirSync(dir);
    await service.start();
    expect(readdirSync(own)).toEqual([]);
    expect(others.every((dir) => existsSync(dir))).toBe(true);
  });

  it('neither uses nor cleans a folder of copies that others can enter', async () => {
    const { service, builder, enqueue, copies } = setup();
    const own = copiesOf(copies);
    mkdirSync(join(own, 'context-abc123'), { recursive: true });
    chmodSync(own, 0o755);
    await service.start();
    const build = enqueue('web');
    expect(await service.wait(build.id, signal())).toMatchObject({
      status: 'failed',
      error: { code: 'builder_conflict' },
    });
    expect(builder.started).toHaveLength(0);
    expect(readdirSync(own)).toEqual(['context-abc123']);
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
    expect(failed.failure).toEqual({ service: 'web', step: null, lines: [], untrusted: true });
    expect(builder.prunes).toBe(1);
    // Preparing could create the builder and pull its image: it never starts on a full disk.
    expect(builder.prepares).toBe(0);
    expect(builder.started).toHaveLength(0);

    builder.onPrune = () => setFreeDisk(6 * GIB);
    setFreeDisk(4 * GIB);
    enqueue('web', 'r2');
    await builder.next();
    expect(builder.calls.map((call) => call.name)).toEqual(['prune', 'prune', 'prepare', 'build']);
  });

  it('refuses to build when preparing the builder took the disk under the minimum', async () => {
    const { service, builder, enqueue, setFreeDisk } = setup();
    // Pulling the BuildKit image and creating its state volume used the space that was left.
    builder.onPrepare = () => setFreeDisk(4 * GIB);
    service.start();
    const build = enqueue('web');
    const failed = await service.wait(build.id, signal());
    expect(failed.error?.code).toBe('low_disk');
    expect(builder.calls.map((call) => call.name)).toEqual(['prepare', 'prune']);
    expect(builder.started).toHaveLength(0);
  });

  it('refuses to build when the copy of the source took the disk under the minimum', async () => {
    const { service, builder, enqueue, setFreeDisk, copies } = setup();
    // The copies are on the same disk as the data: one takes what was left above the minimum.
    const copied = () => existsSync(copiesOf(copies)) && readdirSync(copiesOf(copies)).length > 0;
    setFreeDisk(() => (copied() ? 4 : 6) * GIB);
    service.start();
    const build = enqueue('web');
    expect(await service.wait(build.id, signal())).toMatchObject({
      status: 'failed',
      error: { code: 'low_disk' },
    });
    expect(builder.started).toHaveLength(0);
    expect(copied()).toBe(false);
  });

  it('shares one deadline between the disk check, the preparation, the build and the prune', async () => {
    const { service, builder, enqueue, setFreeDisk } = setup();
    setFreeDisk(4 * GIB);
    builder.onPrune = () => setFreeDisk(6 * GIB);
    service.start();
    const build = enqueue('web');
    (await builder.next()).succeed();
    await service.wait(build.id, signal());

    expect(builder.deadlines).toHaveLength(1);
    const [deadline] = builder.deadlines;
    expect(builder.calls.map((call) => call.name)).toEqual(['prune', 'prepare', 'build', 'prune']);
    for (const call of builder.calls) expect(call.signal).toBe(deadline?.controller.signal);
    expect(deadline?.cleared).toBe(true);
  });

  it('fails with build_timeout when the time limit passes while preparing, and runs the next build', async () => {
    const { service, builder, enqueue, errors } = setup();
    let preparing!: () => void;
    const prepared = new Promise<void>((resolve) => (preparing = resolve));
    builder.onPrepare = (limit) =>
      new Promise((_, reject) => {
        limit.addEventListener('abort', () => reject(limit.reason), { once: true });
        preparing();
      });
    service.start();
    const late = enqueue('web');
    const next = enqueue('api');
    await prepared;

    builder.onPrepare = () => {};
    builder.expire();
    expect(await service.wait(late.id, signal())).toMatchObject({
      status: 'failed',
      error: { code: 'build_timeout' },
    });
    // Nothing was built, so there is no cache to prune.
    expect(builder.started).toHaveLength(0);
    expect(builder.prunes).toBe(0);
    expect(builder.deadlines[0]?.cleared).toBe(true);
    expect((await builder.next()).job.image).toMatch(tagOf('api', 'r1'));
    expect(service.get(next.id)?.status).toBe('running');
    expect(errors).toEqual([]);
  });

  it('fails with build_timeout when the time limit passes while the result is collected', async () => {
    const { service, builder, enqueue, errors } = setup();
    // The image was built, but the limit passed before its id was read: the build still resolves.
    builder.build = async () => {
      builder.expire();
      return { imageId: IMAGE_ID };
    };
    service.start();
    const late = enqueue('web');

    expect(await service.wait(late.id, signal())).toMatchObject({
      status: 'failed',
      error: { code: 'build_timeout' },
    });
    expect(service.get(late.id)?.imageId).toBeUndefined();
    // No time is left for the prune.
    expect(builder.prunes).toBe(0);
    expect(errors).toEqual([]);
  });

  it('stores the result without its log when the log cannot be stored, and goes on', async () => {
    const shared = fileStore();
    shared.db.exec(`CREATE TRIGGER no_large_logs BEFORE INSERT ON build_logs
                    WHEN length(NEW.text) > 100 BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    const { service, builder, enqueue, errors } = setup({}, shared);
    service.start();
    const build = enqueue('web');
    const next = enqueue('api');
    const pending = await builder.next();
    pending.options.onOutput(Buffer.from(`#5 [web 2/2] RUN ./build\n${'x'.repeat(200)}\n`));
    pending.fail(new BuildError('build_failed', 'The build failed.'));

    const failed = await service.wait(build.id, signal());
    expect(failed).toMatchObject({ status: 'failed', error: { code: 'build_failed' } });
    expect(failed.failure).toEqual({ service: 'web', step: null, lines: [], untrusted: true });
    expect(service.log(build.id)?.text).toBe(
      '[its-hosted: the log of this build could not be stored]\n',
    );
    expect(errors).toHaveLength(1);
    await builder.next();
    expect(service.get(next.id)?.status).toBe('running');
  });

  it('stops the queue and settles every waiter when no result can be stored', async () => {
    const shared = fileStore();
    shared.db.exec(`CREATE TRIGGER no_results BEFORE UPDATE OF status ON builds
                    WHEN NEW.status <> 'running' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    const { service, builder, enqueue, errors } = setup({}, shared);
    service.start();
    const build = enqueue('web');
    const queued = enqueue('api');
    const pending = await builder.next();
    const waiting = [service.wait(build.id, signal()), service.wait(queued.id, signal())];
    pending.succeed();

    for (const wait of waiting) await expect(wait).rejects.toBeInstanceOf(BuildQueueFailedError);
    await expect(service.wait(queued.id, signal())).rejects.toBeInstanceOf(BuildQueueFailedError);
    expect(() => enqueue('web', 'r2')).toThrow(BuildQueueFailedError);
    expect(builder.started).toHaveLength(1);
    expect(errors.at(-1)).toBeInstanceOf(BuildQueueFailedError);
    await service.stop();

    // The next server fails the build it could not store and runs the queue again.
    shared.db.exec('DROP TRIGGER no_results');
    const after = setup({}, shared);
    await after.service.start();
    expect(after.service.get(build.id)?.error?.code).toBe('interrupted');
    expect((await after.builder.next()).job.image).toMatch(tagOf('api', 'r1'));
  });

  it('stops the queue and settles every waiter when a build cannot start running', async () => {
    const shared = fileStore();
    shared.db.exec(`CREATE TRIGGER no_start BEFORE UPDATE OF status ON builds
                    WHEN NEW.status = 'running' BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    const { service, builder, enqueue, errors } = setup({}, shared);
    const build = enqueue('web');
    const waiting = service.wait(build.id, signal());
    await service.start();

    await expect(waiting).rejects.toBeInstanceOf(BuildQueueFailedError);
    await expect(service.wait(build.id, signal())).rejects.toBeInstanceOf(BuildQueueFailedError);
    expect(service.get(build.id)?.status).toBe('queued');
    expect(() => enqueue('api')).toThrow(BuildQueueFailedError);
    expect(builder.started).toHaveLength(0);
    expect(errors.at(-1)).toBeInstanceOf(BuildQueueFailedError);
    await service.stop();

    // The next server runs the build that stayed queued.
    shared.db.exec('DROP TRIGGER no_start');
    const after = setup({}, shared);
    await after.service.start();
    expect((await after.builder.next()).job.image).toMatch(tagOf('web', 'r1'));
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
