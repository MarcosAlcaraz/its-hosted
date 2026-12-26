import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { SourceUploadedSchema, type ErrorBody } from '@its-hosted/contracts';
import { describe, expect, it } from 'vitest';
import type { SourceLimits } from '../../src/config.js';
import { tempDir, testServer } from '../helpers.js';
import { archiveOf, type TestEntry } from './archive.js';

const LIMITS: SourceLimits = {
  maxUploadBytes: 256 * 1024,
  maxExtractedBytes: 1024 * 1024,
  maxFiles: 10,
};

function setup(limits: SourceLimits = LIMITS) {
  const dir = tempDir();
  const server = testServer([], { sources: { dir, limits } });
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
  return { ...server, dir, upload, contents };
}

function errorOf(body: string): ErrorBody['error'] {
  return (JSON.parse(body) as ErrorBody).error;
}

describe('POST /v1/sources', () => {
  it('extracts a valid archive and records the new source', async () => {
    const { upload, dir, store } = setup();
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
