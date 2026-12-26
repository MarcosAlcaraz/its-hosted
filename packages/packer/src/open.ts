import { constants, type BigIntStats } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { fileSystemError, onPath } from './errors.js';

/**
 * `O_NOFOLLOW` refuses a symbolic link at the last part of the path. `O_NONBLOCK` makes opening a
 * pipe return at once instead of waiting for a writer, so a pipe is refused by the checks on the
 * open file rather than hanging. It changes nothing for a regular file. Where the platform has no
 * such flags (Windows), there are no pipes to open either.
 */
export const OPEN_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0) |
  (constants.O_NOCTTY ?? 0);

/** Opening a link with `O_NOFOLLOW`, a path that is gone, or a socket. */
const NOT_OPENED = new Set(['ELOOP', 'ENOENT', 'ENXIO']);

export function isNotOpened(error: unknown): boolean {
  return NOT_OPENED.has(String((error as NodeJS.ErrnoException).code));
}

/** Which file a name pointed to. Compared as bigints, so large inode numbers stay exact. */
export interface FileIdentity {
  dev: bigint;
  ino: bigint;
}

/** Opens a file for reading without following a link or waiting on a pipe. */
export function openNoFollow(path: string): Promise<FileHandle> {
  return open(path, OPEN_FLAGS);
}

/**
 * The file that `opening` opens, or `undefined` when its path is a link, is gone, or is a socket. Anything opened must
 * still be checked with `regularStats` before it is read. Any other failure is a `PackError` that shows only `shown`,
 * the path relative to the project folder.
 */
export async function whenOpened(
  opening: Promise<FileHandle>,
  shown: string,
): Promise<FileHandle | undefined> {
  try {
    return await opening;
  } catch (error) {
    if (isNotOpened(error)) return undefined;
    throw fileSystemError(shown, error);
  }
}

/**
 * The stats of the open file when it is a regular file with exactly one name, else `undefined`.
 * A second name could be a hard link that gives a secret an ordinary name.
 */
export async function regularStats(
  handle: FileHandle,
  shown: string,
): Promise<BigIntStats | undefined> {
  const stats = await onPath(shown, () => handle.stat({ bigint: true }));
  return stats.isFile() && stats.nlink === 1n ? stats : undefined;
}

/**
 * Whether `stats` describe the file `expected` identified. A platform or file system that reports
 * no inode numbers (zero) cannot tell files apart, and the other checks are all that is left.
 */
export function sameFile(expected: FileIdentity, stats: BigIntStats): boolean {
  if (expected.ino === 0n) return true;
  return stats.dev === expected.dev && stats.ino === expected.ino;
}
