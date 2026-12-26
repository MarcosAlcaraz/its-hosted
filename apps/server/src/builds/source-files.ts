import { constants } from 'node:fs';
import { copyFile, mkdir, open, readdir, utimes, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';

/** What `open` reports for a path that is missing, is a link, or goes through a file or a link. */
const NOT_THERE = new Set(['ENOENT', 'ENOTDIR', 'ELOOP', 'ENXIO', 'ENAMETOOLONG']);

/** A path of a source is missing, a link, or neither a folder nor a regular file as expected. */
export class NotPlainError extends Error {
  override readonly name = 'NotPlainError';

  constructor() {
    super('The source has something that is not the expected regular file or folder.');
  }
}

/**
 * The open file or folder itself, whatever its path leads to by now. Node has no `openat`, so this
 * uses what Linux offers for it. A name under it is looked up in that folder and nowhere else.
 */
const at = (handle: FileHandle): string => `/proc/self/fd/${handle.fd}`;

/** Opens `path` without following a link in its last part. `O_NONBLOCK`: a pipe never blocks it. */
async function openPlain(path: string): Promise<FileHandle> {
  try {
    return await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (NOT_THERE.has((error as NodeJS.ErrnoException).code ?? '')) throw new NotPlainError();
    throw error;
  }
}

async function expectKind(handle: FileHandle, kind: 'folder' | 'file'): Promise<FileHandle> {
  try {
    const stats = await handle.stat();
    if (kind === 'folder' ? !stats.isDirectory() : !stats.isFile()) throw new NotPlainError();
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/** Opens a folder that is not a link itself. */
export async function openFolder(path: string): Promise<FileHandle> {
  return expectKind(await openPlain(path), 'folder');
}

/**
 * Opens a file or folder under the open folder `from`, one part of `path` at a time, so no part is
 * a link. `path` is relative and without `..`.
 */
export async function openUnder(
  from: FileHandle,
  path: string,
  kind: 'folder' | 'file',
): Promise<FileHandle> {
  const parts = path.split('/').filter((part) => part !== '' && part !== '.');
  if (parts.includes('..')) throw new NotPlainError();
  let current = await expectKind(await open(at(from), constants.O_RDONLY), 'folder');
  for (const [index, part] of parts.entries()) {
    const parent = current;
    try {
      current = await openPlain(`${at(parent)}/${part}`);
    } finally {
      await parent.close();
    }
    current = await expectKind(current, index === parts.length - 1 ? kind : 'folder');
  }
  if (parts.length === 0 && kind === 'file') {
    await current.close();
    throw new NotPlainError();
  }
  return current;
}

/**
 * Copies what is in the open folder `from` into the empty folder `to`. Accepts only folders and
 * regular files, as uploads create, and reads each from what it opened: nothing swapped for a link
 * during the copy is followed.
 */
export async function copyFolder(from: FileHandle, to: string, signal: AbortSignal): Promise<void> {
  for (const name of await readdir(at(from))) {
    signal.throwIfAborted();
    const target = join(to, name);
    const entry = await openPlain(`${at(from)}/${name}`);
    try {
      const stats = await entry.stat();
      if (stats.isDirectory()) {
        await mkdir(target, { mode: 0o755 });
        await copyFolder(entry, target, signal);
      } else if (stats.isFile()) {
        await copyFile(at(entry), target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
        await utimes(target, stats.atime, stats.mtime);
      } else {
        throw new NotPlainError();
      }
    } finally {
      await entry.close();
    }
  }
}
