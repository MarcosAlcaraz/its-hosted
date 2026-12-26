import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { Header, Pax } from 'tar';
import { PackError } from './errors.js';
import type { Selection, SelectedFile } from './select.js';

/** Every entry gets this time, so equal content gives an equal archive. */
export const ARCHIVE_MTIME = new Date('1980-01-01T00:00:00.000Z');

const BLOCK = 512;
const READ_CHUNK = 1024 * 1024;

export interface ArchiveResult {
  /** `sha256:<hex>` of the compressed archive. */
  digest: string;
  /** Size of the compressed archive. */
  bytes: number;
}

/** The header blocks of a file: a PAX header first when the path does not fit. */
function headerBlocks(file: SelectedFile): Uint8Array[] {
  const fields = {
    path: file.path,
    mode: file.executable ? 0o755 : 0o644,
    uid: 0,
    gid: 0,
    uname: '',
    gname: '',
    size: file.size,
    mtime: ARCHIVE_MTIME,
    type: 'File' as const,
  };
  const block = new Uint8Array(BLOCK);
  const header = new Header(fields);
  const blocks: Uint8Array[] = [];
  if (header.encode(block)) {
    blocks.push(new Pax({ path: file.path, size: file.size, mtime: ARCHIVE_MTIME }).encode());
  }
  blocks.push(block);
  return blocks;
}

function changed(file: SelectedFile): PackError {
  return new PackError('changed', 'A file changed while it was packed. Pack again.', [file.path]);
}

/**
 * `O_NONBLOCK` makes opening a pipe return at once instead of waiting for a writer, so a file
 * replaced by one is refused by the check below rather than hanging. It changes nothing for a
 * regular file. Where the platform has no such flag (Windows), there are no pipes to open either.
 */
const OPEN_FLAGS =
  constants.O_RDONLY |
  constants.O_NOFOLLOW |
  (constants.O_NONBLOCK ?? 0) |
  (constants.O_NOCTTY ?? 0);

/** Reads one file without following a link, and checks it is the file that was selected. */
async function* fileBlocks(root: string, file: SelectedFile): AsyncGenerator<Uint8Array> {
  let handle;
  try {
    handle = await open(join(root, file.path), OPEN_FLAGS);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ELOOP' || code === 'ENOENT' || code === 'ENXIO') throw changed(file);
    throw error;
  }
  try {
    const stats = await handle.stat();
    // Checked on the open file: still a regular file of the selected size, with no other name
    // that a hard link to a secret could have added since the selection.
    if (!stats.isFile() || stats.nlink !== 1 || stats.size !== file.size) throw changed(file);
    yield* headerBlocks(file);
    let remaining = file.size;
    while (remaining > 0) {
      const buffer = Buffer.alloc(Math.min(READ_CHUNK, remaining));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) throw changed(file);
      remaining -= bytesRead;
      yield buffer.subarray(0, bytesRead);
    }
    const padding = (BLOCK - (file.size % BLOCK)) % BLOCK;
    if (padding > 0) yield new Uint8Array(padding);
  } finally {
    await handle.close();
  }
}

async function* tarBlocks(selection: Selection): AsyncGenerator<Uint8Array> {
  for (const file of selection.files) yield* fileBlocks(selection.root, file);
  // The end of an archive: two empty blocks.
  yield new Uint8Array(BLOCK * 2);
}

/**
 * Writes the selected files as a gzip-compressed tar to `output`, in path order, with fixed
 * owners, times and modes. Packing the same content twice gives the same digest.
 */
export async function writeArchive(selection: Selection, output: Writable): Promise<ArchiveResult> {
  const hash = createHash('sha256');
  let bytes = 0;
  const measure = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      hash.update(chunk);
      bytes += chunk.length;
      callback(null, chunk);
    },
  });
  await pipeline(Readable.from(tarBlocks(selection)), createGzip({ level: 9 }), measure, output);
  return { digest: `sha256:${hash.digest('hex')}`, bytes };
}
