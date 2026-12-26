import { mkdirSync, renameSync, symlinkSync, unlinkSync } from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { BoundFolder, selectFiles } from '../src/index.js';
import { tempDir, writeTree } from './helpers.js';

/** Set by a test: what another process does right before and right after the next `open`. */
const race = vi.hoisted(() => ({
  before: undefined as (() => void) | undefined,
  after: undefined as (() => void) | undefined,
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const { before, after } = race;
      race.before = race.after = undefined;
      before?.();
      try {
        return await actual.open(...args);
      } finally {
        after?.();
      }
    },
  };
});

/** A project, and a folder outside it with the same names in it. */
function twoFolders(): { root: string; outside: string; swap(): void; restore(): void } {
  const base = tempDir();
  const [root, outside] = [join(base, 'shop'), join(base, 'outside')];
  writeTree(base, {
    'shop/web/page': 'inside',
    'outside/web/page': 'secret',
    'outside/web/hidden': '',
  });
  return {
    root,
    outside,
    swap: () => {
      renameSync(root, join(base, 'away'));
      symlinkSync(outside, root);
    },
    restore: () => {
      unlinkSync(root);
      renameSync(join(base, 'away'), root);
    },
  };
}

// The second way is the one of systems without /proc, such as macOS.
describe.each([
  { how: 'a descriptor', throughProc: true },
  { how: 'the working directory', throughProc: false },
])('a folder reached through $how', ({ throughProc }) => {
  it.skipIf(throughProc && process.platform !== 'linux')(
    'never leads to another one that takes its place',
    async () => {
      const { root, swap, restore } = twoFolders();
      const cwd = process.cwd();
      const shop = await BoundFolder.open(root, { throughProc });
      onTestFinished(() => shop.close());
      const web = await shop.enter('web');
      onTestFinished(() => web.close());
      const names = async (): Promise<string[]> => (await web.list()).map(({ name }) => name);
      const read = async (): Promise<string> => {
        const handle = await web.open('page');
        try {
          return await handle.readFile('utf8');
        } finally {
          await handle.close();
        }
      };
      expect([await names(), await read()]).toEqual([['page'], 'inside']);

      // Only while the file is opened, so a look at the path before and after shows nothing.
      race.before = swap;
      race.after = restore;
      const changed = { code: 'changed', paths: [] };
      if (throughProc) expect(await read()).toBe('inside');
      else await expect(read()).rejects.toMatchObject(changed);

      swap();
      for (const look of [read, names, () => web.lstat('page')]) {
        if (throughProc) await look();
        else await expect(look()).rejects.toMatchObject(changed);
      }
      if (throughProc) expect([await names(), await read()]).toEqual([['page'], 'inside']);
      expect(process.cwd()).toBe(cwd);
    },
  );

  it.skipIf(throughProc && process.platform !== 'linux')(
    'opens neither links nor anything that is not in it',
    async () => {
      const { root, outside } = twoFolders();
      symlinkSync(join(outside, 'web'), join(root, 'folder'));
      symlinkSync(join(outside, 'web/page'), join(root, 'file'));
      const shop = await BoundFolder.open(root, { throughProc });
      onTestFinished(() => shop.close());
      await expect(shop.enter('folder')).rejects.toThrow();
      await expect(shop.open('file')).rejects.toMatchObject({ code: 'ELOOP' });
      for (const name of ['..', '.', '', '../outside', 'web/page']) {
        await expect(shop.open(name)).rejects.toThrow('Not the name of a file.');
        await expect(shop.enter(name)).rejects.toThrow('Not the name of a file.');
        await expect(shop.lstat(name)).rejects.toThrow('Not the name of a file.');
      }
      expect((await selectFiles(await enterWeb(shop))).files.map(({ path }) => path)).toEqual([
        'page',
      ]);
    },
  );
});

async function enterWeb(shop: BoundFolder): Promise<BoundFolder> {
  const web = await shop.enter('web');
  onTestFinished(() => web.close());
  return web;
}

describe('selectFiles', () => {
  it('refuses a folder that a link replaces after it was listed', async () => {
    const { root, outside } = twoFolders();
    const original = BoundFolder.prototype.list;
    const listed = vi.spyOn(BoundFolder.prototype, 'list').mockImplementationOnce(async function (
      this: BoundFolder,
    ) {
      const entries = await original.call(this);
      renameSync(join(root, 'web'), join(root, '../away'));
      symlinkSync(join(outside, 'web'), join(root, 'web'));
      return entries;
    });
    onTestFinished(() => listed.mockRestore());
    await expect(selectFiles(root)).rejects.toMatchObject({ code: 'changed', paths: ['web'] });
  });

  it('reads nothing more once it is cancelled', async () => {
    const root = tempDir();
    writeTree(root, { 'a/file': '', 'b/file': '' });
    mkdirSync(join(root, 'c'));
    const cancelling = new AbortController();
    const list = vi.spyOn(BoundFolder.prototype, 'list');
    onTestFinished(() => list.mockRestore());
    const reason = new Error('cancelled');
    race.before = () => (race.before = () => cancelling.abort(reason));
    await expect(selectFiles(root, { signal: cancelling.signal })).rejects.toBe(reason);
    expect(list).not.toHaveBeenCalled();
  });
});
