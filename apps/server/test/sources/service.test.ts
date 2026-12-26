import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { SourceLimits } from '../../src/config.js';
import { extractArchive, SourceError, writeAll } from '../../src/sources/extract.js';
import {
  SOURCE_TTL_MS,
  SourceService,
  SourcesStoppingError,
  type ReceivedSource,
} from '../../src/sources/service.js';
import { Store } from '../../src/store/store.js';
import { fakeClock, tempDir } from '../helpers.js';
import { archiveOf } from './archive.js';

const LIMITS: SourceLimits = {
  maxUploadBytes: 64 * 1024,
  maxExtractedBytes: 1024 * 1024,
  maxFiles: 10,
};
const HOUR = 60 * 60 * 1000;

function setup(move?: typeof rename) {
  const dir = tempDir();
  const store = Store.open(':memory:');
  const clock = fakeClock();
  const service = new SourceService({
    store,
    clock,
    dir,
    limits: LIMITS,
    ...(move && { rename: move }),
  });
  const add = async (): Promise<string> => {
    const received: ReceivedSource = await service.receive(
      Readable.from([archiveOf([{ path: 'a.txt', body: 'x' }])]),
    );
    store.transaction(() => service.commit(received, null));
    return received.id;
  };
  return { dir, store, clock, service, add };
}

describe('SourceService', () => {
  it('removes sources unused for 24 hours, by the injected clock', async () => {
    const { store, clock, service, add } = setup();
    const kept = await add();
    clock.advance(1 * HOUR);
    const used = await add();

    clock.advance(SOURCE_TTL_MS - 2 * HOUR);
    expect(await service.sweep()).toBe(0);
    store.sources.markUsed(used, clock.now().toISOString());

    clock.advance(1 * HOUR);
    expect(await service.sweep()).toBe(1);
    expect(store.sources.get(kept)).toBeUndefined();
    expect(existsSync(service.pathOf(kept))).toBe(false);
    expect(existsSync(service.pathOf(used))).toBe(true);

    clock.advance(SOURCE_TTL_MS);
    expect(await service.sweep()).toBe(1);
    expect(store.sources.ids()).toEqual([]);
    expect(existsSync(service.pathOf(used))).toBe(false);
  });

  it('clears what an interrupted process left when it starts', async () => {
    const { dir, store, service, add } = setup();
    const id = await add();
    const gone = await add();
    mkdirSync(join(dir, '.staging', 'src_half'), { recursive: true });
    writeFileSync(join(dir, '.staging', 'src_half', 'part'), 'x');
    const orphan = `src_${'0'.repeat(32)}`;
    mkdirSync(join(dir, orphan));
    writeFileSync(join(dir, orphan, 'a.txt'), 'x');
    rmSync(service.pathOf(gone), { recursive: true });

    await service.start();
    await service.stop();

    expect(readdirSync(dir)).toEqual([id]);
    expect(store.sources.ids()).toEqual([id]);
  });

  it('leaves entries it did not make alone when it starts', async () => {
    const { dir, service, add } = setup();
    const id = await add();
    mkdirSync(join(dir, 'backup'));
    writeFileSync(join(dir, 'backup', 'keep.txt'), 'x');
    writeFileSync(join(dir, 'notes.txt'), 'x');
    // Named like a source id, but a file: the service only ever makes folders.
    writeFileSync(join(dir, `src_${'1'.repeat(32)}`), 'x');
    mkdirSync(join(dir, 'src_orphan'));

    await service.start();
    await service.stop();

    expect(readdirSync(dir).sort()).toEqual(
      ['backup', 'notes.txt', id, `src_${'1'.repeat(32)}`, 'src_orphan'].sort(),
    );
    expect(existsSync(join(dir, 'backup', 'keep.txt'))).toBe(true);
  });

  it('cuts a running upload short when it stops and removes its staging folder', async () => {
    const { dir, service } = setup();
    const input = new PassThrough();
    const archive = archiveOf([{ path: 'a.txt', body: 'x'.repeat(10_000) }]);
    input.write(archive.subarray(0, 20));
    const receiving = service.receive(input);
    await new Promise((resolve) => setImmediate(resolve));

    await service.stop();

    await expect(receiving).rejects.toBeInstanceOf(SourcesStoppingError);
    expect(readdirSync(join(dir, '.staging'))).toEqual([]);
    await expect(service.receive(Readable.from([archive]))).rejects.toBeInstanceOf(
      SourcesStoppingError,
    );
  });

  it('fails an upload and removes its folder when stopping begins while it is moved', async () => {
    let moving!: () => void;
    const moveStarted = new Promise<void>((resolve) => {
      moving = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { dir, service } = setup(async (from, to) => {
      moving();
      await released;
      await rename(from, to);
    });
    const receiving = service.receive(Readable.from([archiveOf([{ path: 'a.txt', body: 'x' }])]));
    await moveStarted;

    const stopping = service.stop();
    release();

    await expect(receiving).rejects.toBeInstanceOf(SourcesStoppingError);
    await stopping;
    expect(readdirSync(dir).sort()).toEqual(['.staging']);
    expect(readdirSync(join(dir, '.staging'))).toEqual([]);
  });

  it('fails an upload whose client disconnected before extraction started', async () => {
    const { dir, service } = setup();
    const input = new PassThrough();
    input.write(archiveOf([{ path: 'a.txt', body: 'x'.repeat(10_000) }]).subarray(0, 20));
    input.destroy();
    // `close` is emitted before the service has made its staging folder.
    await new Promise((resolve) => input.once('close', resolve));

    await expect(service.receive(input)).rejects.toMatchObject({
      code: 'invalid_archive',
      message: 'The upload ended early.',
    });
    expect(readdirSync(join(dir, '.staging'))).toEqual([]);
    await service.stop();
  });

  it('counts the compressed bytes of a stream without a declared length', async () => {
    const dir = tempDir();
    // Random text barely compresses, so the archive is larger than the upload limit.
    const archive = archiveOf([{ path: 'a.txt', body: randomBytes(100_000).toString('base64') }]);
    expect(archive.length).toBeGreaterThan(LIMITS.maxUploadBytes);
    const chunks = Array.from({ length: Math.ceil(archive.length / 4096) }, (_, index) =>
      archive.subarray(index * 4096, (index + 1) * 4096),
    );
    const input = Readable.from(chunks);
    const error = await extractArchive(input, dir, LIMITS, new AbortController().signal).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(SourceError);
    expect(error).toMatchObject({ code: 'source_too_large' });
  });
});

describe('writeAll', () => {
  it('writes the rest after a short write and fails when a write makes no progress', async () => {
    const received: Buffer[] = [];
    const short = {
      write: async (data: Uint8Array, offset: number, length: number) => {
        const taken = Math.min(3, length);
        received.push(Buffer.from(data.subarray(offset, offset + taken)));
        return { bytesWritten: taken };
      },
    };
    await writeAll(short, Buffer.from('hello, world'));
    expect(Buffer.concat(received).toString('utf8')).toBe('hello, world');

    const stuck = { write: async () => ({ bytesWritten: 0 }) };
    await expect(writeAll(stuck, Buffer.from('x'))).rejects.toThrow('could not be written');
  });
});
