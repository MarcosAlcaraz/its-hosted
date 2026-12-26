import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeArchive, type ArchiveResult } from './archive.js';
import { comparePaths, selectFiles, type Selection } from './select.js';

/** How many of the largest files a summary lists. */
export const LARGEST_FILES = 10;

/** What would leave the developer's machine. */
export interface PackSummary {
  fileCount: number;
  /** Sum of the file sizes, before compression. */
  totalBytes: number;
  /** The largest files, largest first. */
  largestFiles: { path: string; size: number }[];
  /** Files that look like secrets and stay local whatever the ignore files say. */
  secretFilesKept: string[];
}

export function summarize(selection: Selection): PackSummary {
  const largestFiles = [...selection.files]
    .sort((a, b) => b.size - a.size || comparePaths(a.path, b.path))
    .slice(0, LARGEST_FILES)
    .map(({ path, size }) => ({ path, size }));
  return {
    fileCount: selection.files.length,
    totalBytes: selection.files.reduce((total, file) => total + file.size, 0),
    largestFiles,
    secretFilesKept: [...selection.secretFiles],
  };
}

/** The archive handed to `upload`. The file is removed once `upload` settles. */
export interface PackedArchive extends ArchiveResult {
  path: string;
}

export type Upload<T> = (archive: PackedArchive) => Promise<T>;

/** `upload` may be given in preview mode too, so a caller can switch modes with one flag. */
export type PackOptions<T> =
  { preview: true; upload?: Upload<T> } | { preview?: false; upload: Upload<T> };

export type PackResult<T> =
  | { preview: true; summary: PackSummary }
  | { preview: false; summary: PackSummary; archive: ArchiveResult; result: T };

/**
 * Packs a project folder. In preview mode it only selects the files and returns the summary: no
 * archive is made and `upload` is never called. Otherwise it writes the archive to a temporary
 * file, passes it to `upload` and removes it afterwards.
 */
export async function packFolder<T>(root: string, options: PackOptions<T>): Promise<PackResult<T>> {
  const selection = await selectFiles(root);
  const summary = summarize(selection);
  if (options.preview === true) return { preview: true, summary };
  const dir = await mkdtemp(join(tmpdir(), 'its-hosted-pack-'));
  try {
    const path = join(dir, 'source.tar.gz');
    const archive = await writeArchive(selection, createWriteStream(path, { mode: 0o600 }));
    const result = await options.upload({ ...archive, path });
    return { preview: false, summary, archive, result };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
