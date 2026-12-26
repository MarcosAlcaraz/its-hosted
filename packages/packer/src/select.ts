import type { Dirent } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import ignore, { type Ignore } from 'ignore';
import { onPath, PackError } from './errors.js';
import { openNoFollow, regularStats, type FileIdentity } from './open.js';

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

interface Rules {
  /** The folder the rules belong to, relative to the root. `''` for the root. */
  base: string;
  rules: Ignore;
}

/** Orders paths by their UTF-16 code units, the same on every machine. */
export function comparePaths(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Reads the ignore files of `dir`. Each is opened once, without following a link or waiting on a
 * pipe, and read through that descriptor only if it is a regular file with one name, so a file
 * replaced after a check cannot be read instead. A link, pipe or other special ignore file is not
 * read; the walk reports it unless an ignore rule leaves it out.
 */
async function readRules(dir: string, base: string): Promise<Rules | undefined> {
  let rules: Ignore | undefined;
  for (const name of IGNORE_FILES) {
    const shown = base === '' ? name : `${base}/${name}`;
    const handle = await openNoFollow(join(dir, name), shown);
    if (handle === undefined) continue;
    let text: string | undefined;
    try {
      if ((await regularStats(handle, shown)) !== undefined) {
        text = await onPath(shown, () => handle.readFile('utf8'));
      }
    } finally {
      await onPath(shown, () => handle.close());
    }
    // Git matches case-sensitively unless `core.ignoreCase` is set, so `!Public.json` does not
    // bring back `public.json`. The library is case-insensitive by default.
    if (text !== undefined) rules = (rules ?? ignore({ ignorecase: false })).add(text);
  }
  return rules === undefined ? undefined : { base, rules };
}

/** Git's precedence: rules in a deeper folder, and later rules in a file, win. */
function isIgnored(stack: readonly Rules[], path: string, isDirectory: boolean): boolean {
  let ignored = false;
  for (const { base, rules } of stack) {
    const local = base === '' ? path : path.slice(base.length + 1);
    const result = rules.test(isDirectory ? `${local}/` : local);
    if (result.ignored) ignored = true;
    else if (result.unignored) ignored = false;
  }
  return ignored;
}

/**
 * Chooses the files of a project to upload. The fixed exclusions come first, so `!.env` in an
 * ignore file cannot bring a secret back. Symbolic and hard links, sockets, pipes and devices are
 * refused. A file or folder the file system refuses to list or read stops the selection with a
 * `PackError` whose message is fixed text.
 */
export async function selectFiles(root: string): Promise<Selection> {
  const rootStats = await lstat(root).catch(() => undefined);
  if (rootStats === undefined || !rootStats.isDirectory()) {
    throw new PackError('not_a_folder', 'The project folder does not exist or is not a folder.');
  }
  const files: SelectedFile[] = [];
  const secretFiles: string[] = [];
  const links: string[] = [];
  const special: string[] = [];

  const walk = async (
    dir: string,
    relative: string,
    inherited: readonly Rules[],
  ): Promise<void> => {
    const own = await readRules(dir, relative);
    const stack = own === undefined ? inherited : [...inherited, own];
    const entries: Dirent[] = await onPath(relative === '' ? '.' : relative, () =>
      readdir(dir, { withFileTypes: true }),
    );
    entries.sort((a, b) => comparePaths(a.name, b.name));
    for (const entry of entries) {
      const path = relative === '' ? entry.name : `${relative}/${entry.name}`;
      if (ALWAYS_EXCLUDED.has(entry.name.toLowerCase())) continue;
      // Checked before descending: a folder named like a secret, such as `.env.production/`, is
      // kept local with everything in it, whatever an ignore file says.
      if (isSecretFile(entry.name)) {
        secretFiles.push(path);
        continue;
      }
      if (entry.isDirectory()) {
        if (!isIgnored(stack, path, true)) await walk(join(dir, entry.name), path, stack);
        continue;
      }
      if (isIgnored(stack, path, false)) continue;
      if (entry.isSymbolicLink()) {
        links.push(path);
      } else if (entry.isFile()) {
        const stats = await onPath(path, () => lstat(join(dir, entry.name), { bigint: true }));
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
  await walk(root, '', []);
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
  return { root, files, secretFiles };
}
