import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { rename } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { SourceUploadedSchema, type ErrorBody } from '@its-hosted/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { SourceLimits } from '../../src/config.js';
import { MAX_PATH_BYTES } from '../../src/sources/extract.js';
import { SourceService } from '../../src/sources/service.js';
import { tempDir, testServer } from '../helpers.js';
import { archiveOf, tarOf, type TestEntry } from './archive.js';

const LIMITS: SourceLimits = {
  maxUploadBytes: 256 * 1024,
  maxExtractedBytes: 1024 * 1024,
  maxFiles: 10,
};

function setup(limits: SourceLimits = LIMITS, sourceRename?: typeof rename) {
  const dir = tempDir();
  const server = testServer([], {
    sources: { dir, limits, ...(sourceRename && { rename: sourceRename }) },
  });
  const deploy = server.bearer('laptop', 'deploy');
  const upload = (payload: Buffer, headers: Record<string, string> = {}) =>
    server.app.inject({
      method: 'POST',
      url: '/v1/sources',
      payload,
      headers: { authorization: deploy, 'content-type': 'application/gzip', ...headers },
    });
  /** Everything under the sources folder, staging included. */
  const contents = (): string[] =>
    readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((name) => name !== '.staging');
  return { ...server, dir, deploy, upload, contents };
}

function errorOf(body: string): ErrorBody['error'] {
  return (JSON.parse(body) as ErrorBody).error;
}

describe('POST /v1/sources', () => {
  it('extracts a valid archive and records the new source', async () => {
    // The root entry, 3 files, `web/` and the 30 folders of the deep path.
    const { upload, dir, store } = setup({ ...LIMITS, maxFiles: 35 });
    const payload = archiveOf([
      { path: './', type: 'Directory' },
      { path: './its-hosted.yaml', body: 'name: demo\n' },
      { path: 'web/', type: 'Directory' },
      { path: 'web/run.sh', body: '#!/bin/sh\n', mode: 0o755 },
      { path: `${'deep/'.repeat(30)}file.txt`, body: 'deep' },
    ]);

    const response = await upload(payload);

    expect(response.statusCode).toBe(201);
    const { source } = SourceUploadedSchema.parse(response.json());
    expect(source).toEqual({
      id: expect.stringMatching(/^src_/),
      digest: `sha256:${createHash('sha256').update(payload).digest('hex')}`,
      fileCount: 3,
      sizeBytes: 11 + 10 + 4,
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    const folder = join(dir, source.id);
    expect(readFileSync(join(folder, 'its-hosted.yaml'), 'utf8')).toBe('name: demo\n');
    expect(statSync(join(folder, 'web/run.sh')).mode & 0o111).not.toBe(0);
    expect(readFileSync(join(folder, `${'deep/'.repeat(30)}file.txt`), 'utf8')).toBe('deep');
    expect(store.sources.get(source.id)).toMatchObject({ createdBy: 'laptop', fileCount: 3 });
    expect(store.audit.list().at(-1)).toMatchObject({
      action: 'source.upload',
      target: source.id,
      outcome: 'succeeded',
      status: 201,
      input: null,
    });
  });

  it('answers 503 and stores nothing when the server stops while the folder is moved', async () => {
    let moving!: () => void;
    const moveStarted = new Promise<void>((resolve) => {
      moving = resolve;
    });
    let release!: () => void;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { app, upload, contents, store } = setup(LIMITS, async (from, to) => {
      moving();
      await released;
      await rename(from, to);
    });
    let stopCalled!: () => void;
    const stopping = new Promise<void>((resolve) => {
      stopCalled = resolve;
    });
    const stop = SourceService.prototype.stop;
    const spy = vi.spyOn(SourceService.prototype, 'stop').mockImplementation(function (
      this: SourceService,
    ) {
      // `stop` marks the service as stopping before its first await.
      const stopped = stop.call(this);
      stopCalled();
      return stopped;
    });
    try {
      await app.ready();
      const answering = upload(archiveOf([{ path: 'a.txt', body: 'x' }]));
      await moveStarted;

      const closing = app.close();
      await stopping;
      release();
      const response = await answering;
      await closing;

      expect(response.statusCode).toBe(503);
      expect(errorOf(response.body).code).toBe('interrupted');
      expect(store.sources.ids()).toEqual([]);
      expect(contents()).toEqual([]);
      expect(store.audit.list().at(-1)).toMatchObject({
        action: 'source.upload',
        outcome: 'failed',
        status: 503,
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('refuses parent traversal and writes nothing outside the staging folder', async () => {
    const { upload, dir, contents, store } = setup();
    const response = await upload(
      archiveOf([
        { path: 'ok.txt', body: 'fine' },
        { path: '../../etc/cron.d/x', body: '* * * * * root evil' },
      ]),
    );

    expect(response.statusCode).toBe(400);
    const error = errorOf(response.body);
    expect(error.code).toBe('invalid_archive');
    expect(error.message).not.toContain('cron');
    expect(existsSync(join(dir, 'etc'))).toBe(false);
    expect(existsSync(join(dir, '..', 'etc', 'cron.d', 'x'))).toBe(false);
    expect(contents()).toEqual([]);
    expect(store.sources.ids()).toEqual([]);
    expect(store.audit.list().at(-1)).toMatchObject({
      action: 'source.upload',
      target: 'sources',
      outcome: 'failed',
      status: 400,
    });
  });

  it.each<[string, TestEntry[]]>([
    ['an absolute path', [{ path: '/etc/passwd', body: 'x' }]],
    ['a traversal inside a path', [{ path: 'a/../../b', body: 'x' }]],
    ['a symbolic link', [{ path: 'link', type: 'SymbolicLink', linkpath: '/etc/passwd' }]],
    [
      'a hard link',
      [
        { path: 'a', body: 'x' },
        { path: 'b', type: 'Link', linkpath: 'a' },
      ],
    ],
    ['a device', [{ path: 'tty', type: 'CharacterDevice' }]],
    ['a pipe', [{ path: 'fifo', type: 'FIFO' }]],
    [
      'a repeated file',
      [
        { path: 'a', body: 'x' },
        { path: 'a', body: 'y' },
      ],
    ],
    [
      'a repeated path in another spelling',
      [
        { path: 'a/b', body: 'x' },
        { path: 'a/./b', body: 'y' },
      ],
    ],
    [
      'a repeated folder',
      [
        { path: 'a/', type: 'Directory' },
        { path: 'a', type: 'Directory' },
      ],
    ],
    [
      'a file inside a file',
      [
        { path: 'a', body: 'x' },
        { path: 'a/b', body: 'y' },
      ],
    ],
    [
      'a folder over a file',
      [
        { path: 'a', body: 'x' },
        { path: 'a/', type: 'Directory' },
      ],
    ],
    [
      'a repeated root folder',
      [
        { path: './', type: 'Directory' },
        { path: './', type: 'Directory' },
        { path: 'a', body: 'x' },
      ],
    ],
    [
      'the root folder in other spellings',
      [
        { path: '.', type: 'Directory' },
        { path: './/./', type: 'Directory' },
        { path: 'a', body: 'x' },
      ],
    ],
    ['no files', [{ path: 'empty/', type: 'Directory' }]],
  ])('refuses %s with invalid_archive and leaves no files', async (_name, entries) => {
    const { upload, contents, store } = setup();
    const response = await upload(archiveOf(entries));
    expect({ status: response.statusCode, code: errorOf(response.body).code }).toEqual({
      status: 400,
      code: 'invalid_archive',
    });
    expect(contents()).toEqual([]);
    expect(store.sources.ids()).toEqual([]);
  });

  it('refuses input that is not a complete gzip-compressed tar', async () => {
    const { upload, contents } = setup();
    const valid = archiveOf([{ path: 'a.txt', body: 'x'.repeat(2000) }]);
    for (const payload of [Buffer.from('not gzip at all'), valid.subarray(0, valid.length - 10)]) {
      const response = await upload(payload);
      expect(response.statusCode).toBe(400);
      expect(errorOf(response.body).code).toBe('invalid_archive');
    }
    expect(contents()).toEqual([]);
  });

  it('refuses a tar that is cut short or has sizes that are not valid, inside a complete gzip', async () => {
    const { upload, contents, store } = setup();
    const tar = tarOf([
      { path: 'a.txt', body: 'x'.repeat(2000) },
      { path: 'b.txt', body: 'y' },
    ]);
    /** The archive with the size field of its second entry replaced and its checksum made valid. */
    const withSize = (field: Buffer): Buffer => {
      const copy = Buffer.from(tar);
      const header = copy.subarray(512 + 2048, 512 + 2048 + 512);
      field.copy(header, 124);
      header.fill(' ', 148, 156);
      const sum = header.reduce((total, byte) => total + byte, 0);
      header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
      return copy;
    };
    // The change itself is sound: the same size written again is accepted.
    expect((await upload(gzipSync(withSize(Buffer.from('00000000001\0'))))).statusCode).toBe(201);
    const [kept] = store.sources.ids();
    const before = contents();

    for (const [name, payload] of Object.entries({
      'cut inside a body': tar.subarray(0, 512 + 1000),
      'cut inside a header': tar.subarray(0, 512 + 2048 + 100),
      'no end blocks': tar.subarray(0, 512 + 2048),
      'negative size': withSize(Buffer.alloc(12, 0xff)),
      'huge size': withSize(Buffer.from([0x80, ...Array<number>(11).fill(0xff)])),
      'size that is not octal': withSize(Buffer.from('-0000000001\0')),
    })) {
      const response = await upload(gzipSync(payload));
      expect(response.statusCode, name).toBe(400);
      expect({ name, status: response.statusCode, code: errorOf(response.body).code }).toEqual({
        name,
        status: 400,
        code: 'invalid_archive',
      });
    }
    expect(contents()).toEqual(before);
    expect(store.sources.ids()).toEqual([kept]);
  });

  it('stops a decompression bomb, removes the partial folder and answers source_too_large', async () => {
    const { upload, contents, store } = setup();
    // 64 MiB of zeros compress to about 64 KiB, under the upload limit.
    const payload = archiveOf([
      { path: 'a.txt', body: 'first' },
      { path: 'zeros.bin', size: 64 * 1024 * 1024 },
    ]);
    expect(payload.length).toBeLessThan(LIMITS.maxUploadBytes);

    const response = await upload(payload);

    expect(response.statusCode).toBe(413);
    expect(errorOf(response.body).code).toBe('source_too_large');
    expect(contents()).toEqual([]);
    expect(store.sources.ids()).toEqual([]);
  });

  it('applies the file count and upload size limits', async () => {
    const { upload, contents } = setup({ ...LIMITS, maxFiles: 3 });
    const many = Array.from({ length: 4 }, (_, index) => ({ path: `f${index}`, body: 'x' }));
    const tooMany = await upload(archiveOf(many));
    expect(tooMany.statusCode).toBe(413);
    expect(errorOf(tooMany.body).code).toBe('source_too_large');

    const tooBig = await upload(Buffer.alloc(LIMITS.maxUploadBytes + 1));
    expect(tooBig.statusCode).toBe(413);
    expect(errorOf(tooBig.body).code).toBe('source_too_large');
    expect(contents()).toEqual([]);
  });

  it('counts the folders a path needs, named or not, against the file limit', async () => {
    const { upload, contents, store } = setup({ ...LIMITS, maxFiles: 5 });
    // Four folders and one file; naming a folder that already exists adds nothing.
    const fits = await upload(
      archiveOf([
        { path: 'a/b/c/d/f.txt', body: 'x' },
        { path: 'a/b/', type: 'Directory' },
      ]),
    );
    expect(fits.statusCode).toBe(201);
    const [kept] = store.sources.ids();

    const deep = await upload(
      archiveOf([
        { path: 'first.txt', body: 'x' },
        { path: `${'d/'.repeat(200)}f.txt`, body: 'x' },
      ]),
    );
    expect(deep.statusCode).toBe(413);
    expect(errorOf(deep.body).code).toBe('source_too_large');
    // Only the accepted source is left: the refused one created nothing that stayed.
    expect(store.sources.ids()).toEqual([kept]);
    expect(contents().filter((name) => !name.startsWith(`${kept}`))).toEqual([]);
  });

  it('refuses overlong and overdeep paths before building their folders', async () => {
    const { upload, contents, store } = setup({ ...LIMITS, maxFiles: 5 });
    // A PAX path of 30 000 short parts: refused on its length, before it is split.
    const long = await upload(archiveOf([{ path: `${'a/'.repeat(30_000)}f.txt`, body: 'x' }]));
    expect(long.statusCode).toBe(400);
    const error = errorOf(long.body);
    expect(error).toMatchObject({ code: 'invalid_archive' });
    expect(error.message).toContain(`${MAX_PATH_BYTES} bytes`);
    expect(error.message).not.toContain('a/a/');

    // Short enough, but 2 000 folders deep: refused on the file budget before any folder is made.
    const deep = await upload(archiveOf([{ path: `${'a/'.repeat(2_000)}f.txt`, body: 'x' }]));
    expect(deep.statusCode).toBe(413);
    expect(errorOf(deep.body).code).toBe('source_too_large');

    expect(contents()).toEqual([]);
    expect(store.sources.ids()).toEqual([]);
  });

  it('needs the deploy scope and the gzip media type', async () => {
    const { app, bearer, upload, contents } = setup();
    const payload = archiveOf([{ path: 'a', body: 'x' }]);
    const denied = await app.inject({
      method: 'POST',
      url: '/v1/sources',
      payload,
      headers: { authorization: bearer('reader', 'read'), 'content-type': 'application/gzip' },
    });
    expect(denied.statusCode).toBe(403);
    const json = await upload(Buffer.from('{}'), { 'content-type': 'application/json' });
    expect(json.statusCode).toBe(415);
    expect(errorOf(json.body).code).toBe('unsupported_media_type');
    expect(contents()).toEqual([]);
  });
});

interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
  error: ErrorBody['error'];
}

/**
 * Sends `first` as the first chunk of a chunked upload over a real connection and never sends the
 * rest. Resolves with the answer, which must arrive on the open connection.
 */
function partialUpload(port: number, authorization: string, first: Buffer): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const client = httpRequest({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/v1/sources',
      headers: { authorization, 'content-type': 'application/gzip' },
    });
    client.on('error', reject);
    client.on('response', (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        // Errors from writing the unsent rest after the answer do not matter.
        client.off('error', reject);
        client.on('error', () => {});
        client.destroy();
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          error: errorOf(Buffer.concat(chunks).toString('utf8')),
        });
      });
    });
    client.flushHeaders();
    client.write(first);
  });
}

describe('POST /v1/sources over a real connection', () => {
  async function listening() {
    const server = setup();
    let reached!: () => void;
    const handled = new Promise<void>((resolve) => {
      reached = resolve;
    });
    server.app.addHook('preHandler', async () => {
      reached();
    });
    await server.app.listen({ host: '127.0.0.1', port: 0 });
    const { port } = server.app.server.address() as AddressInfo;
    return { ...server, port, handled };
  }

  it('answers a refused upload before the body ends and then closes the connection', async () => {
    const { port, deploy, contents, store } = await listening();
    const answer = await partialUpload(
      port,
      deploy,
      Buffer.from('not gzip at all, and more is coming'),
    );

    expect(answer.status).toBe(400);
    expect(answer.error.code).toBe('invalid_archive');
    expect(answer.headers.connection).toBe('close');
    expect(contents()).toEqual([]);
    expect(store.audit.list().at(-1)).toMatchObject({ outcome: 'failed', status: 400 });
  });

  it('answers 503 interrupted when the server stops during an upload', async () => {
    const { app, port, deploy, handled, contents } = await listening();
    const archive = archiveOf([{ path: 'a.txt', body: randomBytes(64 * 1024).toString('hex') }]);
    const answering = partialUpload(port, deploy, archive.subarray(0, 1024));
    await handled;

    const closing = app.close();
    const answer = await answering;
    await closing;

    expect(answer.status).toBe(503);
    expect(answer.error.code).toBe('interrupted');
    expect(answer.headers.connection).toBe('close');
    expect(contents()).toEqual([]);
  });
});
