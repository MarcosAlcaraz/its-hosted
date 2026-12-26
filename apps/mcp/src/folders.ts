import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BoundFolder } from '@its-hosted/packer';
import { ClientError } from './errors.js';

export interface FolderRules {
  /**
   * The roots the client announced, as URIs, or `undefined` when it announced none. Then the working directory is the
   * only root.
   */
  roots: readonly string[] | undefined;
  cwd: string;
  /** Home folders of the user. */
  homes: readonly string[];
  /** The folder with the profiles and tokens. */
  configDir: string;
}

/** A folder that may be deployed. Close it after use. */
export interface AllowedFolder {
  /** Without links. */
  readonly path: string;
  /** What is in it is only read through this, so it is of the folder that was allowed. */
  readonly folder: BoundFolder;
  close(): Promise<void>;
}

/** Whether `path` is `folder` or inside it. Both are paths without links. */
function isWithin(path: string, folder: string): boolean {
  return path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);
}

const resolved = (path: string): Promise<string | undefined> =>
  realpath(path).catch(() => undefined);

async function resolveAll(paths: readonly string[]): Promise<string[]> {
  const found = await Promise.all(paths.map(resolved));
  return found.filter((path) => path !== undefined);
}

/** Whether `path`, which has no links, still leads to the folder that was opened there. */
async function leadsTo(path: string, { identity }: BoundFolder): Promise<boolean> {
  const now = await resolved(path);
  const stats = await stat(path, { bigint: true }).catch(() => undefined);
  return now === path && stats?.dev === identity.dev && stats.ino === identity.ino;
}

/** A folder the client opened: where it was then, without links, and the folder itself. */
interface Root {
  path: string;
  folder: BoundFolder;
}

/**
 * The folders the client has opened, as they were when this client first heard of them. They stay open until the end,
 * so another folder that takes the place of one is recognised, whenever that happens, and is not a root.
 */
export class ProjectRoots {
  readonly #known = new Map<string, Promise<Root | undefined>>();
  #closed = false;

  /** Records which folder a path leads to now. Only the first time counts, also when there is none. */
  add(path: string): Promise<Root | undefined> {
    if (this.#closed) return Promise.resolve(undefined);
    const key = resolve(path);
    let root = this.#known.get(key);
    if (root === undefined) {
      root = openRoot(key);
      this.#known.set(key, root);
    }
    return root;
  }

  /** Records the folders that the client announced, given as URIs. Those of other computers do not count. */
  async addAnnounced(uris: readonly string[]): Promise<void> {
    await Promise.all(announcedPaths(uris).map((path) => this.add(path)));
  }

  /** The root that was recorded for a path. `replaced` when that leads to another folder by now. */
  async find(path: string): Promise<{ root?: Root; replaced: boolean }> {
    const root = await this.add(path);
    const now = await resolved(path);
    if (root === undefined) return { replaced: now !== undefined };
    const isSame = now === root.path && (await leadsTo(root.path, root.folder));
    return isSame ? { root, replaced: false } : { replaced: true };
  }

  async close(): Promise<void> {
    this.#closed = true;
    const roots = await Promise.all(this.#known.values());
    await Promise.all(roots.map((root) => root?.folder.close()));
  }
}

async function openRoot(announced: string): Promise<Root | undefined> {
  const path = await resolved(announced);
  const folder = path && (await BoundFolder.open(path).catch(() => undefined));
  if (!path || !folder) return undefined;
  if (await leadsTo(path, folder)) return { path, folder };
  await folder.close();
  return undefined;
}

function announcedPaths(uris: readonly string[]): string[] {
  return uris.map(rootPath).filter((path) => path !== undefined);
}

function rootPath(uri: string): string | undefined {
  try {
    return fileURLToPath(uri);
  } catch {
    // Not a folder of this computer.
    return undefined;
  }
}

function refused(message: string, hint: string): ClientError {
  return new ClientError('folder', `${message} Nothing was read.`, hint);
}

/**
 * Decides whether `folder` may be deployed, before any file in it is read. Links are resolved first, in the folder and
 * in the roots. `/`, the home folder and everything above it can be neither the folder nor a root: otherwise a client
 * started in the home folder would open all of it.
 *
 * The folder is then opened from its root, one name after another, so what is opened is inside that root also when
 * something on the way is replaced in the meantime.
 */
export async function allowFolder(
  folder: string,
  rules: FolderRules,
  known: ProjectRoots,
): Promise<AllowedFolder> {
  if (!isAbsolute(folder)) {
    throw refused('The folder is not an absolute path.', 'Pass the full path of the project.');
  }
  const homes = await resolveAll(rules.homes);
  const tooWide = (path: string): boolean => homes.some((home) => isWithin(home, path));
  const announced = rules.roots === undefined ? [rules.cwd] : announcedPaths(rules.roots);
  const found = await Promise.all(announced.map((path) => known.find(path)));
  const replaced = found.some((root) => root.replaced);
  const roots = found
    .map(({ root }) => root)
    .filter((root) => root !== undefined)
    .filter(({ path }) => !tooWide(path) && path !== sep);
  const path = await resolved(folder);
  const root = path === undefined ? undefined : roots.find((from) => isWithin(path, from.path));
  if (root === undefined && replaced) {
    throw refused(
      'A project folder of the client is not the one it was when the client opened it, so it is not used.',
      'If you replaced it yourself, restart the coding agent in the folder of the project.',
    );
  }
  if (roots.length === 0) {
    throw refused(
      'The client has no project folder that can be used. The home folder and "/" never are.',
      'Open the coding agent in the folder of the project.',
    );
  }
  // One answer for a folder that is elsewhere and one that does not exist, which says nothing about other folders.
  if (path === undefined || root === undefined) {
    throw refused(
      'The folder does not exist or is outside the project folders of the client.',
      'Pass the folder the coding agent was opened in, or one inside it. Links are resolved first.',
    );
  }
  const config = (await resolved(rules.configDir)) ?? rules.configDir;
  if (path === sep || tooWide(path) || isWithin(path, config) || isWithin(config, path)) {
    throw refused(
      'This folder is never uploaded: it is "/", the home folder, or holds the tokens of the client.',
      'Pass the folder of the project.',
    );
  }
  const opened = await openWithin(root, path);
  const allowed: AllowedFolder = {
    path,
    folder: opened,
    // The root stays open for the next deploy.
    close: async () => {
      if (opened !== root.folder) await opened.close();
    },
  };
  try {
    // What was decided about the path is about this folder.
    await assertSameFolder(allowed);
  } catch (error) {
    await allowed.close();
    throw error;
  }
  return allowed;
}

/** Opens the folder at `path`, which is the root or is inside it. */
async function openWithin(root: Root, path: string): Promise<BoundFolder> {
  let current = root.folder;
  for (const name of relative(root.path, path).split(sep).filter(Boolean)) {
    const above = current;
    try {
      current = await above.enter(name);
    } catch {
      throw refused(
        'The path is not a folder that can be read.',
        'Pass the folder of the project.',
      );
    } finally {
      if (above !== root.folder) await above.close();
    }
  }
  return current;
}

/** Refuses to go on when the path now leads to another folder than the one that was allowed. */
export async function assertSameFolder({ path, folder }: AllowedFolder): Promise<void> {
  if (await leadsTo(path, folder)) return;
  throw new ClientError(
    'folder',
    'The folder was replaced while it was read. Nothing was uploaded.',
    'Try again.',
  );
}
