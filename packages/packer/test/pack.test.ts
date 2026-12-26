import { execFileSync } from 'node:child_process';
import { linkSync, readFileSync, renameSync, rmSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { entries } from 'tar';
import { describe, expect, it, vi } from 'vitest';
import {
  ARCHIVE_MTIME,
  packFolder,
  selectFiles,
  writeArchive,
  type PackedArchive,
} from '../src/index.js';
import { tempDir, writeTree } from './helpers.js';

const LONG_PATH = `${'nested-folder/'.repeat(10)}file-with-a-long-name.txt`;

function project(): string {
  const root = tempDir();
  writeTree(root, {
    'its-hosted.yaml': 'name: demo\n',
    'web/index.html': '<h1>hi</h1>',
    'web/run.sh*': '#!/bin/sh\n',
    'big.bin': 'x'.repeat(5000),
    [LONG_PATH]: 'deep',
  });
  return root;
}

/** Packs and keeps a copy of the archive bytes. */
async function pack(root: string): Promise<{ digest: string; bytes: Buffer }> {
  const result = await packFolder(root, {
    upload: async (archive: PackedArchive) => readFileSync(archive.path),
  });
  if (result.preview) throw new Error('expected an archive');
  expect(result.archive.bytes).toBe(result.result.length);
  return { digest: result.archive.digest, bytes: result.result };
}

describe('packFolder', () => {
  it('gives the same digest when the same folder is packed twice', async () => {
    const root = project();
    const first = await pack(root);
    // Times and order on disk must not matter.
    utimesSync(join(root, 'big.bin'), new Date(), new Date());
    const second = await pack(root);
    expect(first.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(second.digest).toBe(first.digest);
    expect(second.bytes.equals(first.bytes)).toBe(true);

    writeTree(root, { 'web/index.html': '<h1>changed</h1>' });
    expect((await pack(root)).digest).not.toBe(first.digest);
  });

  it('writes regular files in path order with fixed times, owners and modes', async () => {
    const { bytes } = await pack(project());
    const found: { path: string; type: string; mode?: number; uid?: number; mtime?: Date }[] = [];
    for await (const entry of entries(bytes)) {
      found.push({
        path: entry.path,
        type: entry.type,
        ...(entry.mode === undefined ? {} : { mode: entry.mode }),
        ...(entry.uid === undefined ? {} : { uid: entry.uid }),
        ...(entry.mtime === undefined ? {} : { mtime: entry.mtime }),
      });
      if (entry.path === LONG_PATH) expect(await entry.text()).toBe('deep');
    }
    expect(found.map((entry) => entry.path)).toEqual([
      'big.bin',
      'its-hosted.yaml',
      LONG_PATH,
      'web/index.html',
      'web/run.sh',
    ]);
    for (const entry of found) {
      expect(entry).toMatchObject({ type: 'File', uid: 0, mtime: ARCHIVE_MTIME });
      expect(entry.mode).toBe(entry.path === 'web/run.sh' ? 0o755 : 0o644);
    }
  });

  it('returns the summary in preview mode and makes no request', async () => {
    const root = project();
    writeTree(root, { '.env': 'TOKEN=abc' });
    const upload = vi.fn(async () => 'sent');
    const result = await packFolder(root, { preview: true, upload });
    expect(upload).not.toHaveBeenCalled();
    expect(result).toEqual({
      preview: true,
      summary: {
        fileCount: 5,
        totalBytes: 5000 + 11 + 10 + 4 + 'name: demo\n'.length,
        largestFiles: [
          { path: 'big.bin', size: 5000 },
          { path: 'its-hosted.yaml', size: 11 },
          { path: 'web/index.html', size: 11 },
          { path: 'web/run.sh', size: 10 },
          { path: LONG_PATH, size: 4 },
        ],
        secretFilesKept: ['.env'],
      },
    });
  });

  it('removes the temporary archive after the upload, also when it fails', async () => {
    const root = project();
    let path = '';
    await expect(
      packFolder(root, {
        upload: async (archive) => {
          path = archive.path;
          throw new Error('network down');
        },
      }),
    ).rejects.toThrow('network down');
    expect(() => readFileSync(path)).toThrow();
  });
});

describe('writeArchive', () => {
  /** Selects the files, lets `replace` change the folder, then packs into memory. */
  async function packAfter(root: string, replace: () => void): Promise<Buffer> {
    const selection = await selectFiles(root);
    replace();
    const chunks: Buffer[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(chunk);
        callback();
      },
    });
    await writeArchive(selection, sink);
    return Buffer.concat(chunks);
  }

  it('refuses a file replaced by a hard link to a secret after selection', async () => {
    const root = tempDir();
    // The same size, so only the link count can tell them apart.
    writeTree(root, { '.env': 'SECRET=1\n', 'config.txt': 'harmless\n' });
    const packed = packAfter(root, () => {
      rmSync(join(root, 'config.txt'));
      linkSync(join(root, '.env'), join(root, 'config.txt'));
    });
    await expect(packed).rejects.toMatchObject({ code: 'changed', paths: ['config.txt'] });
  });

  it('refuses a selected file replaced by an excluded file of the same size', async () => {
    const root = tempDir();
    // Same size, one name each, both regular: only the file's identity tells them apart.
    writeTree(root, { '.env': 'SECRET=1\n', 'config.txt': 'harmless\n' });
    const packed = packAfter(root, () => {
      renameSync(join(root, '.env'), join(root, 'config.txt'));
    });
    await expect(packed).rejects.toMatchObject({ code: 'changed', paths: ['config.txt'] });
  });

  it.skipIf(process.platform === 'win32')(
    'refuses a file replaced by a pipe after selection instead of waiting for a writer',
    async () => {
      const root = tempDir();
      writeTree(root, { 'a.txt': 'a', 'b.txt': 'b' });
      const packed = packAfter(root, () => {
        rmSync(join(root, 'b.txt'));
        execFileSync('mkfifo', [join(root, 'b.txt')]);
      });
      await expect(packed).rejects.toMatchObject({ code: 'changed', paths: ['b.txt'] });
    },
  );
});
