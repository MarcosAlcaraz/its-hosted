import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { DATABASE_FILE, prepareServer } from '../src/start.js';
import { hashToken } from '../src/tokens.js';
import { fakeClock, fakeSystem, tempDir } from './helpers.js';

async function cli(dataDir: string, ...argv: string[]) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(argv, {
    env: { ITS_HOSTED_DATA_DIR: dataDir },
    stdout: (text) => (stdout += text),
    stderr: (text) => (stderr += text),
    clock: fakeClock(),
  });
  return { code, stdout, stderr };
}

describe('token create', () => {
  it('prints the token once and stores only its hash', async () => {
    const dataDir = tempDir();
    const created = await cli(dataDir, 'token', 'create', '--name', 'laptop', '--scope', 'deploy');
    const token = created.stdout.trim();

    expect(created.code).toBe(0);
    expect(token).toMatch(/^ih_[A-Za-z0-9_-]{43}$/);
    expect(created.stderr).toContain('will not be shown again');

    const listed = await cli(dataDir, 'token', 'list');
    expect(listed.stdout).toMatch(/laptop\s+deploy/);
    expect(listed.stdout).not.toContain(token);

    const db = new DatabaseSync(join(dataDir, DATABASE_FILE));
    expect(db.prepare('SELECT name, scope, hash FROM tokens').all()).toEqual([
      { name: 'laptop', scope: 'deploy', hash: hashToken(token) },
    ]);
    expect(db.prepare('SELECT source, action, target, outcome FROM audit_log').all()).toEqual([
      { source: 'cli', action: 'token.create', target: 'laptop', outcome: 'succeeded' },
    ]);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
    expect(readFileSync(join(dataDir, DATABASE_FILE)).includes(token)).toBe(false);
  });

  it('refuses a duplicate name, an invalid name and an unknown scope', async () => {
    const dataDir = tempDir();
    await cli(dataDir, 'token', 'create', '--name', 'laptop', '--scope', 'read');

    const duplicate = await cli(dataDir, 'token', 'create', '--name', 'laptop', '--scope', 'read');
    const badName = await cli(dataDir, 'token', 'create', '--name', 'Bad Name', '--scope', 'read');
    const badScope = await cli(dataDir, 'token', 'create', '--name', 'ci', '--scope', 'admin');

    expect(duplicate).toMatchObject({ code: 1, stdout: '' });
    expect(duplicate.stderr).toContain('already exists');
    expect(badName).toMatchObject({ code: 1, stdout: '' });
    expect(badScope.code).not.toBe(0);
    expect(badScope.stdout).toBe('');
  });
});

describe('token revoke', () => {
  it('makes the next request with the token answer 401', async () => {
    const dataDir = tempDir();
    const config = loadConfig({ ITS_HOSTED_DATA_DIR: dataDir });
    const token = (
      await cli(dataDir, 'token', 'create', '--name', 'laptop', '--scope', 'read')
    ).stdout.trim();
    const server = prepareServer(config, { clock: fakeClock(), system: fakeSystem });
    const request = () =>
      server.app.inject({
        method: 'GET',
        url: '/v1/server',
        headers: { authorization: `Bearer ${token}` },
      });

    try {
      expect((await request()).statusCode).toBe(200);
      expect((await cli(dataDir, 'token', 'revoke', 'laptop')).code).toBe(0);
      const response = await request();
      expect(response.statusCode).toBe(401);
      expect(response.json().error.code).toBe('unauthorized');
      expect((await cli(dataDir, 'token', 'list')).stdout).toMatch(/laptop.*revoked/);
      expect((await cli(dataDir, 'token', 'revoke', 'laptop')).code).toBe(1);
    } finally {
      await server.close();
    }
  });
});
