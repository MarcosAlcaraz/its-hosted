import {
  constants,
  lstatSync,
  readdirSync,
  statSync,
  type BigIntStats,
  type Dirent,
} from 'node:fs';
import { lstat, open, readdir, stat, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { changed } from './errors.js';
import { isNotOpened, OPEN_FLAGS, sameFile, type FileIdentity } from './open.js';

const FOLDER_FLAGS = OPEN_FLAGS | (constants.O_DIRECTORY ?? 0);

export interface BindOptions {
  /** Whether to reach open folders through `/proc`. By default, where it works. For tests. */
  throughProc?: boolean;
}

/**
 * A folder that stays the same one while it is open, whatever happens to its path. What is in it is reached from the
 * folder itself, one name at a time and without following links. So a folder on the way that is moved or replaced by a
 * link, even for a moment, cannot lead anywhere else.
 *
 * Node has no `openat`. On Linux the path of a descriptor in `/proc` does the same. Elsewhere the working directory
 * does: it is a folder and not a path, so it is entered, compared and left again in one step that nothing else in this
 * process can come between. What is opened by its path there is only used if that folder has the same file under the
 * name, and a name is only missing if that folder does not have it. For the same reason it needs the main thread of the
 * process.
 *
 * Failures of the system are thrown as they are, and quote paths.
 */
export class BoundFolder {
  /** Where the folder was when it was opened. */
  readonly path: string;
  readonly identity: FileIdentity;
  readonly #handle: FileHandle;
  /** A path that leads to the open folder and no other. */
  readonly #base: string | undefined;

  private constructor(
    path: string,
    identity: FileIdentity,
    handle: FileHandle,
    base: string | undefined,
  ) {
    this.path = path;
    this.identity = identity;
    this.#handle = handle;
    this.#base = base;
  }

  /** Opens the folder at `path`, unless that is a link. Links before the last part are followed. */
  static async open(path: string, options: BindOptions = {}): Promise<BoundFolder> {
    const handle = await open(path, FOLDER_FLAGS);
    try {
      const identity = await handle.stat({ bigint: true });
      let base: string | undefined;
      if (options.throughProc ?? process.platform === 'linux') {
        base = descriptorPath(handle);
        const found = await stat(base, { bigint: true }).catch(() => undefined);
        // There may be no /proc, as in some containers.
        if (found === undefined || !sameFile(identity, found)) base = undefined;
      }
      return new BoundFolder(path, { dev: identity.dev, ino: identity.ino }, handle, base);
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  /** Opens a folder in this one. Fails when the name is a link or anything else. */
  async enter(name: string): Promise<BoundFolder> {
    const handle = await this.#open(name, FOLDER_FLAGS);
    try {
      const { dev, ino } = await handle.stat({ bigint: true });
      const base = this.#base === undefined ? undefined : descriptorPath(handle);
      return new BoundFolder(join(this.path, name), { dev, ino }, handle, base);
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  /**
   * Opens a file in this folder for reading. Fails when it is a link, and does not wait on a pipe. It can still be
   * something else than a regular file.
   */
  open(name: string): Promise<FileHandle> {
    return this.#open(name, OPEN_FLAGS);
  }

  /** What is in the folder. */
  async list(): Promise<Dirent[]> {
    if (this.#base !== undefined) return readdir(this.#base, { withFileTypes: true });
    return this.#inside(() => readdirSync('.', { withFileTypes: true }));
  }

  /** The stats of a name in this folder, or of the link itself. */
  async lstat(name: string): Promise<BigIntStats> {
    checkName(name);
    if (this.#base !== undefined) return lstat(`${this.#base}/${name}`, { bigint: true });
    return this.#inside(() => lstatSync(name, { bigint: true }));
  }

  close(): Promise<void> {
    return this.#handle.close();
  }

  async #open(name: string, flags: number): Promise<FileHandle> {
    checkName(name);
    if (this.#base !== undefined) return open(`${this.#base}/${name}`, flags);
    let handle: FileHandle;
    try {
      handle = await open(join(this.path, name), flags);
    } catch (error) {
      // It may be about another folder that was at the path for a moment. When the name is missing here, this says so.
      const found = await this.lstat(name);
      throw canFail(error, found, flags) ? error : changed();
    }
    try {
      // The open file keeps its inode number, so no other one can have it now.
      const opened = await handle.stat({ bigint: true });
      if (!sameFile(await this.lstat(name), opened)) throw changed();
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  /**
   * Runs `action` with this folder as the working directory. Only a failure of `action` can say that something is
   * missing: when the folder itself is not at its path, nothing is known about what is in it.
   */
  #inside<T>(action: () => T): T {
    const before = reach(() => process.cwd());
    reach(() => process.chdir(this.path));
    try {
      const here = reach(() => statSync('.', { bigint: true }));
      if (!sameFile(this.identity, here)) throw changed();
      return action();
    } finally {
      reach(() => process.chdir(before));
    }
  }
}

function isMissing(error: unknown): boolean {
  return isNotOpened(error) || (error as NodeJS.ErrnoException).code === 'ENOTDIR';
}

/** Runs a step on the way to a folder. One that is not there has changed, because it was open. */
function reach<T>(step: () => T): T {
  try {
    return step();
  } catch (error) {
    throw isMissing(error) ? changed() : error;
  }
}

/** Whether opening `found` with `flags` can end with `error`. A file or folder that is there is not missing or a link. */
function canFail(error: unknown, found: BigIntStats, flags: number): boolean {
  if (!isMissing(error)) return true;
  if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
  return !found.isDirectory() && !(found.isFile() && flags === OPEN_FLAGS);
}

function descriptorPath(handle: FileHandle): string {
  return `/proc/self/fd/${handle.fd}`;
}

/** Names come from listings and fixed text. Anything that is not one name would lead out of the folder. */
function checkName(name: string): void {
  if (name === '' || name === '.' || name === '..' || name.includes('/')) {
    throw new Error('Not the name of a file.');
  }
}
