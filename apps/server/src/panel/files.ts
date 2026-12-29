import { readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Where `deploy/Dockerfile` puts the built panel: next to the `dist` folder of the server. */
export const PANEL_DIR = fileURLToPath(new URL('../../panel', import.meta.url));

const INDEX = 'index.html';

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
};

/** Vite puts a hash of the content in the names of the files in this folder, so they never change. */
const HASHED_FOLDER = '/assets/';
/** Plain names only: a route pattern gives other characters a meaning. */
const FILE_PATH = /^(?:\/[A-Za-z0-9_-][A-Za-z0-9._-]*)+$/;

export interface PanelFile {
  /** The exact path that serves it. */
  path: string;
  contentType: string;
  cacheControl: string;
  content: Buffer;
}

/**
 * Reads the built panel into memory. Only the files found here are ever served, each at its own path, so no path of a
 * request is turned into one of the file system. Throws when the folder is missing or has something unexpected.
 */
export function readPanelFiles(dir: string): PanelFile[] {
  const files: PanelFile[] = [];
  const read = (folder: string, prefix: string): void => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        read(join(folder, entry.name), path);
        continue;
      }
      const contentType = CONTENT_TYPES[extname(entry.name)];
      if (!entry.isFile() || contentType === undefined || !FILE_PATH.test(path)) {
        throw new Error('The folder of the panel has a file that the server cannot serve.');
      }
      files.push({
        path: path === `/${INDEX}` ? '/' : path,
        contentType,
        cacheControl: path.startsWith(HASHED_FOLDER)
          ? 'public, max-age=31536000, immutable'
          : 'no-cache',
        content: readFileSync(join(folder, entry.name)),
      });
    }
  };
  read(dir, '');
  if (!files.some((file) => file.path === '/')) throw new Error('The panel has no index.html.');
  return files;
}
