import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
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

/** A folder that may be deployed: its path without links, and which folder that was. */
export interface AllowedFolder {
  path: string;
  dev: bigint;
  ino: bigint;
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
 */
export async function allowFolder(folder: string, rules: FolderRules): Promise<AllowedFolder> {
  if (!isAbsolute(folder)) {
    throw refused('The folder is not an absolute path.', 'Pass the full path of the project.');
  }
  const homes = await resolveAll(rules.homes);
  const tooWide = (path: string): boolean => homes.some((home) => isWithin(home, path));
  const announced =
    rules.roots === undefined
      ? [rules.cwd]
      : rules.roots.map(rootPath).filter((path) => path !== undefined);
  const roots = (await resolveAll(announced)).filter((root) => !tooWide(root) && root !== sep);
  if (roots.length === 0) {
    throw refused(
      'The client has no project folder that can be used. The home folder and "/" never are.',
      'Open the coding agent in the folder of the project.',
    );
  }
  const path = await resolved(folder);
  // One answer for a folder that is elsewhere and one that does not exist, which says nothing about other folders.
  if (path === undefined || !roots.some((root) => isWithin(path, root))) {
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
  const stats = await stat(path, { bigint: true }).catch(() => undefined);
  if (stats?.isDirectory() !== true) {
    throw refused('The path is not a folder.', 'Pass the folder of the project.');
  }
  return { path, dev: stats.dev, ino: stats.ino };
}

/** Refuses to go on when the path now leads to another folder than the one that was allowed. */
export async function assertSameFolder({ path, dev, ino }: AllowedFolder): Promise<void> {
  const now = await resolved(path);
  const stats = await stat(path, { bigint: true }).catch(() => undefined);
  if (now !== path || stats?.dev !== dev || stats.ino !== ino) {
    throw new ClientError(
      'folder',
      'The folder was replaced while it was read. Nothing was uploaded.',
      'Try again.',
    );
  }
}
