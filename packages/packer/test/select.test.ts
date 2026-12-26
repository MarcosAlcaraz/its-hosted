import { linkSync, mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PackError, selectFiles } from '../src/index.js';
import { tempDir, writeTree } from './helpers.js';

async function selected(root: string): Promise<string[]> {
  return (await selectFiles(root)).files.map((file) => file.path);
}

describe('selectFiles', () => {
  it('always leaves out version control, dependencies, environment files and private keys', async () => {
    const root = tempDir();
    writeTree(root, {
      'index.js': '',
      '.git/config': '',
      'node_modules/x/index.js': '',
      'web/node_modules/y.js': '',
      '.ferrum/state': '',
      '.env': 'A=1',
      '.env.production': 'A=1',
      '.env.example': 'A=',
      'certs/server.pem': '',
      'certs/tls.key': '',
      'keys/id_ed25519': '',
      'web/.ENV.local': '',
    });
    const selection = await selectFiles(root);
    expect(selection.files.map((file) => file.path)).toEqual(['.env.example', 'index.js']);
    expect(selection.secretFiles).toEqual([
      '.env',
      '.env.production',
      'certs/server.pem',
      'certs/tls.key',
      'keys/id_ed25519',
      'web/.ENV.local',
    ]);
  });

  it('keeps secrets out even when an ignore file includes them again', async () => {
    const root = tempDir();
    writeTree(root, {
      '.gitignore': '!.env\n!*.pem\n!node_modules/\n',
      '.dockerignore': '!.env.local\n',
      '.env': 'TOKEN=abc',
      '.env.local': 'TOKEN=abc',
      'key.pem': '',
      'node_modules/a.js': '',
      'app.js': '',
    });
    expect(await selected(root)).toEqual(['.dockerignore', '.gitignore', 'app.js']);
  });

  it('applies nested ignore files to their own folder, with deeper rules winning', async () => {
    const root = tempDir();
    writeTree(root, {
      '.gitignore': '*.log\ndist/\nbuild\n',
      'app.log': '',
      'dist/out.js': '',
      'web/.gitignore': '!keep.log\n/local.txt\n',
      'web/keep.log': '',
      'web/other.log': '',
      'web/local.txt': '',
      'web/sub/local.txt': '',
      'api/.dockerignore': 'tmp/\n',
      'api/tmp/cache': '',
      'api/main.go': '',
      'tmp/kept-outside-api': '',
      'web/build/x.js': '',
    });
    expect(await selected(root)).toEqual([
      '.gitignore',
      'api/.dockerignore',
      'api/main.go',
      'tmp/kept-outside-api',
      'web/.gitignore',
      'web/keep.log',
      'web/sub/local.txt',
    ]);
  });

  it('lists files in path order with their size and execute bit', async () => {
    const root = tempDir();
    writeTree(root, { 'a/b': 'xx', 'a-c': 'x', 'run.sh*': '#!/bin/sh\n' });
    const { files } = await selectFiles(root);
    expect(files).toEqual([
      { path: 'a-c', size: 1, executable: false },
      { path: 'a/b', size: 2, executable: false },
      { path: 'run.sh', size: 10, executable: true },
    ]);
  });

  it('refuses links instead of resolving them, and lists the first ones', async () => {
    const root = tempDir();
    writeTree(root, { 'app.js': '', '.gitignore': 'ignored-link\n' });
    symlinkSync('/etc/passwd', join(root, 'passwd'));
    symlinkSync('app.js', join(root, 'alias.js'));
    symlinkSync('/etc', join(root, 'ignored-link'));
    const error = await selectFiles(root).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PackError);
    expect(error).toMatchObject({ code: 'links', paths: ['alias.js', 'passwd'] });
    expect((error as Error).message).toContain('First: alias.js, passwd.');
  });

  it('refuses a hard link that gives a secret an ordinary name', async () => {
    const root = tempDir();
    writeTree(root, { 'app.js': '', '.env': 'SECRET=1\n' });
    linkSync(join(root, '.env'), join(root, 'config.txt'));
    const error = await selectFiles(root).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PackError);
    expect(error).toMatchObject({ code: 'links', paths: ['config.txt'] });
  });

  it('refuses an empty selection and a missing folder', async () => {
    const root = tempDir();
    writeTree(root, { '.env': '' });
    mkdirSync(join(root, 'empty'));
    await expect(selectFiles(root)).rejects.toMatchObject({ code: 'empty' });
    await expect(selectFiles(join(root, 'missing'))).rejects.toMatchObject({
      code: 'not_a_folder',
    });
  });
});
