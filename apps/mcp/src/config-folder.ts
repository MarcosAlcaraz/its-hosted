import { lstat, readlink } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { BoundFolder } from '@its-hosted/packer';

const WRITABLE_BY_OTHERS = 0o022;
const STICKY = 0o1000;
/** The limit of Linux too. */
const MAX_LINKS = 40;

/** Why a folder cannot hold what decides where a token goes. */
export class UnsafeFolderError extends Error {
  constructor(
    readonly problem: 'owner' | 'writable' | 'links',
    readonly path: string,
  ) {
    super('The configuration folder is not safe.');
  }
}

/**
 * Opens the configuration folder after checking that no other user can put another one, or other files, in its place.
 * Whoever can write to a folder can replace what is in it, whoever owns that. So each folder on the way from `/`, and
 * each link, must belong to this user or to the system, and only its owner may write to it. In a folder with the sticky
 * bit, such as `/tmp`, others cannot touch what is not theirs, so it can be on the way but not be the last one.
 *
 * As nobody else can change a folder that passed, the walk by path cannot be led elsewhere. Errors of the system are
 * thrown as they are.
 */
export async function openConfigFolder(dir: string, uid: number): Promise<BoundFolder> {
  // Whoever owns `/` can replace anything. It is not user 0 where that one has no name, as in a user namespace.
  const system = (await lstat(sep)).uid;
  const isTrusted = (owner: number): boolean => owner === uid || owner === 0 || owner === system;
  const parts = (path: string): string[] => path.split(sep).filter(Boolean);

  const pending = parts(resolve(dir));
  let at: string = sep;
  let links = 0;
  for (let name = pending.shift(); name !== undefined; name = pending.shift()) {
    if (name === '.') continue;
    if (name === '..') {
      // From the target of a link. `at` has no links, so this is the folder above, and it was checked.
      at = dirname(at);
      continue;
    }
    const next = join(at, name);
    const stats = await lstat(next);
    if (!isTrusted(stats.uid)) throw new UnsafeFolderError('owner', next);
    if (stats.isSymbolicLink()) {
      if (++links > MAX_LINKS) throw new UnsafeFolderError('links', next);
      const target = await readlink(next);
      if (target.startsWith(sep)) at = sep;
      pending.unshift(...parts(target));
      continue;
    }
    if ((stats.mode & WRITABLE_BY_OTHERS) !== 0 && (stats.mode & STICKY) === 0) {
      throw new UnsafeFolderError('writable', next);
    }
    at = next;
  }

  const last = await lstat(at, { bigint: true });
  if (Number(last.uid) !== uid) throw new UnsafeFolderError('owner', at);
  if ((Number(last.mode) & WRITABLE_BY_OTHERS) !== 0) throw new UnsafeFolderError('writable', at);
  const folder = await BoundFolder.open(at);
  if (folder.identity.dev !== last.dev || folder.identity.ino !== last.ino) {
    await folder.close();
    throw new UnsafeFolderError('owner', at);
  }
  return folder;
}
