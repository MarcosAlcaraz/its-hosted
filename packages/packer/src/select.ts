import type { Dirent } from 'node:fs';
import ignore, { type Ignore } from 'ignore';
import { changed, fileSystemError, onPath, PackError } from './errors.js';
import { BoundFolder } from './folder.js';
import { isNotOpened, regularStats, whenOpened, type FileIdentity } from './open.js';

/** Ignore files read in every folder. Their rules apply to that folder and below. */
export const IGNORE_FILES = ['.gitignore', '.dockerignore'] as const;

/** Folders and files that are never uploaded, at any depth. */
const ALWAYS_EXCLUDED = new Set(['.git', 'node_modules', '.ferrum']);

/**
 * Files that hold secrets: environment files except `.env.example`, and private keys. The test is
 * case-insensitive so `.ENV` or `server.PEM` stay local too. No ignore file can include them again.
 */
export function isSecretFile(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower === '.env.example') return false;
  return (
    lower === '.env' ||
    lower.startsWith('.env.') ||
    lower.endsWith('.pem') ||
    lower.endsWith('.key') ||
    lower.startsWith('id_')
  );
}

export interface SelectedFile {
  /** Relative to the project folder, with `/`. */
  path: string;
  size: number;
  /** Whether any execute bit is set. The archive stores 0755 or 0644. */
  executable: boolean;
  /** The file the path named when it was selected. Packing refuses any other file. */
  identity: FileIdentity;
}

export interface Selection {
  root: string;
  /** In path order. */
  files: SelectedFile[];
  /** Files and folders kept local by the fixed rules for secrets, in path order. */
  secretFiles: string[];
}

/** Orders paths by their UTF-16 code units, the same on every machine. */
export function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * One line of an ignore file in the folder `base`, written as a rule of the project folder.
 * `undefined` for blank lines, comments and rules that match nothing.
 */
function rebase(line: string, base: string): string | undefined {
  let pattern = line;
  // Git drops spaces at the end unless a backslash keeps them.
  while (pattern.endsWith(' ') && !/(?<!\\)(?:\\\\)*\\ $/.test(pattern)) {
    pattern = pattern.slice(0, -1);
  }
  if (pattern.startsWith('#')) return undefined;
  const negated = pattern.startsWith('!');
  if (negated) pattern = pattern.slice(1);
  if (/^\/*$/.test(pattern)) return undefined;
  // A `/` anywhere but at the end ties the rule to the folder; otherwise it applies at any depth.
  const tied = pattern.slice(0, -1).includes('/');
  const folder = base.replace(/[\\*?[\]]/g, '\\$&');
  const local = pattern.startsWith('/') ? pattern.slice(1) : pattern;
  return `${negated ? '!' : ''}/${folder}/${tied ? '' : '**/'}${local}`;
}

/**
 * Adds the ignore files of `folder` to the rules of the folders above it. Each is opened once,
 * without following a link or waiting on a pipe, and read through that descriptor only if it is a
 * regular file with one name, so a file replaced after a check cannot be read instead. A link,
 * pipe or other special ignore file is not read; the walk reports it unless a rule leaves it out.
 *
 * All rules are kept in one list relative to the project folder, deeper ones last. That gives
 * Git's precedence, also for the content of a folder that a deeper file includes again.
 */
async function readRules(
  folder: BoundFolder,
  base: string,
  inherited: Ignore,
  signal: AbortSignal | undefined,
): Promise<Ignore> {
  let rules = inherited;
  for (const name of IGNORE_FILES) {
    signal?.throwIfAborted();
    const shown = base === '' ? name : `${base}/${name}`;
    const handle = await whenOpened(folder.open(name), shown);
    if (handle === undefined) continue;
    let text: string | undefined;
    try {
      if ((await regularStats(handle, shown)) !== undefined) {
        text = await onPath(shown, () => handle.readFile({ encoding: 'utf8', signal }));
      }
    } finally {
      await onPath(shown, () => handle.close());
    }
    if (text === undefined) continue;
    const own =
      base === ''
        ? text
        : text
            .replace(/^\uFEFF/, '')
            .split(/\r?\n/)
            .flatMap((line) => rebase(line, base) ?? [])
            // As objects, so a folder name with a line break stays inside one rule.
            .map((pattern) => ({ pattern }));
    rules = newRules().add(rules).add(own);
  }
  return rules;
}

/**
 * Git matches case-sensitively unless `core.ignoreCase` is set, so `!Public.json` does not bring
 * back `public.json`. The library is case-insensitive by default.
 */
function newRules(): Ignore {
  return ignore({ ignorecase: false });
}

export interface SelectOptions {
  /** Ends the selection early. It then rejects with the reason of the signal, before it reads anything else. */
  signal?: AbortSignal;
}

/** Opens the project folder, for the callers that did not. */
async function openRoot(path: string): Promise<BoundFolder> {
  try {
    return await BoundFolder.open(path);
  } catch (error) {
    if (!isNotFolder(error)) throw fileSystemError('.', error);
    throw new PackError('not_a_folder', 'The project folder does not exist or is not a folder.');
  }
}

function isNotFolder(error: unknown): boolean {
  return isNotOpened(error) || (error as NodeJS.ErrnoException).code === 'ENOTDIR';
}

/**
 * Chooses the files of a project to upload. The fixed exclusions come first, so `!.env` in an
 * ignore file cannot bring a secret back. Symbolic and hard links, sockets, pipes and devices are
 * refused. A file or folder the file system refuses to list or read stops the selection with a
 * `PackError` whose message is fixed text.
 *
 * Each folder is opened from the one above it, so replacing one during the walk cannot lead it out
 * of the project. A folder that is already open stays open.
 */
export async function selectFiles(
  root: string | BoundFolder,
  options: SelectOptions = {},
): Promise<Selection> {
  if (typeof root !== 'string') return selectIn(root, options);
  const folder = await openRoot(root);
  try {
    return await selectIn(folder, options);
  } finally {
    await folder.close();
  }
}

/** Opens a folder that was just listed. */
async function enter(from: BoundFolder, name: string, shown: string): Promise<BoundFolder> {
  try {
    return await from.enter(name);
  } catch (error) {
    throw isNotFolder(error) ? changed(shown) : fileSystemError(shown, error);
  }
}

async function selectIn(root: BoundFolder, { signal }: SelectOptions): Promise<Selection> {
  const files: SelectedFile[] = [];
  const secretFiles: string[] = [];
  const links: string[] = [];
  const special: string[] = [];

  const walk = async (folder: BoundFolder, relative: string, inherited: Ignore): Promise<void> => {
    const rules = await readRules(folder, relative, inherited, signal);
    signal?.throwIfAborted();
    const entries: Dirent[] = await onPath(relative === '' ? '.' : relative, () => folder.list());
    entries.sort((a, b) => comparePaths(a.name, b.name));
    for (const entry of entries) {
      signal?.throwIfAborted();
      const path = relative === '' ? entry.name : `${relative}/${entry.name}`;
      if (ALWAYS_EXCLUDED.has(entry.name.toLowerCase())) continue;
      // Checked before descending: a folder named like a secret, such as `.env.production/`, is
      // kept local with everything in it, whatever an ignore file says.
      if (isSecretFile(entry.name)) {
        secretFiles.push(path);
        continue;
      }
      if (entry.isDirectory()) {
        if (rules.ignores(`${path}/`)) continue;
        const inner = await enter(folder, entry.name, path);
        try {
          await walk(inner, path, rules);
        } finally {
          await onPath(path, () => inner.close());
        }
        continue;
      }
      if (rules.ignores(path)) continue;
      if (entry.isSymbolicLink()) {
        links.push(path);
      } else if (entry.isFile()) {
        const stats = await onPath(path, () => folder.lstat(entry.name));
        // A hard link can give `.env` or a key an ordinary name; a file with more than one name
        // is refused like any other link, so the fixed exclusions cannot be bypassed.
        if (!stats.isFile()) special.push(path);
        else if (stats.nlink !== 1n) links.push(path);
        else {
          files.push({
            path,
            size: Number(stats.size),
            executable: (stats.mode & 0o111n) !== 0n,
            identity: { dev: stats.dev, ino: stats.ino },
          });
        }
      } else {
        special.push(path);
      }
    }
  };
  await walk(root, '', newRules());
  // The walk visits a folder before a sibling such as `a-b`, which sorts before `a/`.
  files.sort((a, b) => comparePaths(a.path, b.path));
  secretFiles.sort(comparePaths);

  if (links.length > 0) {
    throw new PackError(
      'links',
      'The project contains symbolic or hard links. They are refused instead of resolved: replace them with copies of the files, or ignore them.',
      links,
    );
  }
  if (special.length > 0) {
    throw new PackError(
      'special_files',
      'The project contains sockets, pipes or devices. Only regular files and folders can be uploaded: ignore them.',
      special,
    );
  }
  if (files.length === 0) {
    throw new PackError('empty', 'No files are left to upload after the exclusions.');
  }
  return { root: root.path, files, secretFiles };
}
