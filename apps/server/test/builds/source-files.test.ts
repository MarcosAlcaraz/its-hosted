import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { COPY_BLOCK_BYTES, copyFolder, openFolder } from '../../src/builds/source-files.js';
import { tempDir } from '../helpers.js';

it('copies a file larger than one block whole, and stops in the middle of one when aborted', async () => {
  const source = tempDir();
  const content = Buffer.alloc(COPY_BLOCK_BYTES * 3 + 5, 'its-hosted');
  writeFileSync(join(source, 'large'), content);
  const folder = await openFolder(source);
  try {
    const whole = tempDir();
    await copyFolder(folder, whole, new AbortController().signal);
    expect(readFileSync(join(whole, 'large')).equals(content)).toBe(true);

    const part = tempDir();
    const target = join(part, 'large');
    const reason = new Error('the time limit passed');
    const { signal } = new AbortController();
    // The deadline passes once the first block is written.
    signal.throwIfAborted = () => {
      const written = statSync(target, { throwIfNoEntry: false })?.size ?? 0;
      if (written > 0) throw reason;
    };
    await expect(copyFolder(folder, part, signal)).rejects.toBe(reason);
    expect(statSync(target).size).toBe(COPY_BLOCK_BYTES);
  } finally {
    await folder.close();
  }
});
