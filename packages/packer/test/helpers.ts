import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach } from 'vitest';

/** A temporary folder without links in its path, removed after the current test. */
export function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'its-hosted-packer-')));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The ways a `BoundFolder` reaches what is in it. The second one is that of systems without /proc, such as macOS. */
export const WAYS = [
  ...(process.platform === 'linux' ? [{ how: 'a descriptor', throughProc: true }] : []),
  { how: 'the working directory', throughProc: false },
];

/** Writes files given as `{ 'a/b.txt': 'content' }`. A name ending in `*` is made executable. */
export function writeTree(root: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    const executable = name.endsWith('*');
    const path = join(root, executable ? name.slice(0, -1) : name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    if (executable) chmodSync(path, 0o755);
  }
}
