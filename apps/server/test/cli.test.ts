import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { loadConfig } from '../src/config.js';
import { OwnerService, type RecordChange } from '../src/panel/owner.js';
import { DATABASE_FILE, openDataStore, prepareServer } from '../src/start.js';
import { generateToken, hashToken } from '../src/tokens.js';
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

describe('owner setup', () => {
  it('prints a new code that sets the password, and stores only its hash', async () => {
    const dataDir = tempDir();
    const first = await cli(dataDir, 'owner', 'setup');
    const second = await cli(dataDir, 'owner', 'setup');
    const code = second.stdout.trim();

    expect(second.code).toBe(0);
    expect(code).toMatch(/^[0-9A-F]{4}(-[0-9A-F]{4}){7}$/);
    expect(second.stderr).toContain('within 15 minutes');
    const store = openDataStore(dataDir);
    try {
      const owner = new OwnerService(store, fakeClock());
      const record = <T>(_status: number, change: () => T) => store.transaction(change as never);
      const setUp = (value: string) =>
        owner.setUp('192.0.2.1', value, 'a long password', record as RecordChange);
      await expect(setUp(first.stdout.trim())).rejects.toThrow('not valid');
      expect(await setUp(code)).toMatch(/^ihs_/);
      expect(store.audit.list()).toMatchObject([
        { source: 'cli', action: 'owner.setup_code', target: 'owner', outcome: 'succeeded' },
        { source: 'cli', action: 'owner.setup_code', target: 'owner', outcome: 'succeeded' },
      ]);
    } finally {
      store.close();
    }
    const stored = readFileSync(join(dataDir, DATABASE_FILE)).toString('latin1');
    expect(stored).not.toContain(code);
    expect(stored).not.toContain(code.replaceAll('-', ''));
  });
});

describe('usage errors', () => {
  it('never repeat an argument, which could be a token value', async () => {
    const dataDir = tempDir();
    const pasted = generateToken();
    const results = [
      await cli(dataDir, 'token', 'revoke', `--${pasted}`),
      await cli(dataDir, 'token', 'revoke', 'laptop', pasted),
      await cli(dataDir, 'token', pasted),
      await cli(dataDir, pasted),
      await cli(dataDir, 'token', 'create', '--name', 'ci', '--scope', pasted),
    ];

    for (const { code, stdout, stderr } of results) {
      expect(code).not.toBe(0);
      expect(stdout + stderr).not.toContain(pasted);
      expect(stderr).toContain('--help');
    }
  });

  it('name a missing option', async () => {
    const { code, stderr } = await cli(tempDir(), 'token', 'create', '--scope', 'read');
    expect(code).not.toBe(0);
    expect(stderr).toContain('--name');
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

describe('invalid names', () => {
  it('are never recorded or echoed, since they may be a token value pasted by mistake', async () => {
    const dataDir = tempDir();
    const value = generateToken();

    const created = await cli(dataDir, 'token', 'create', '--name', value, '--scope', 'read');
    const revoked = await cli(dataDir, 'token', 'revoke', value);

    for (const result of [created, revoked]) {
      expect(result.code).toBe(1);
      expect(result.stdout + result.stderr).not.toContain(value);
      expect(result.stderr).toContain('Invalid name');
    }
    const db = new DatabaseSync(join(dataDir, DATABASE_FILE));
    expect(db.prepare('SELECT action, target, outcome, input FROM audit_log').all()).toEqual([
      {
        action: 'token.create',
        target: '(invalid name)',
        outcome: 'failed',
        input: JSON.stringify({ name: '(invalid name)', scope: 'read' }),
      },
      {
        action: 'token.revoke',
        target: '(invalid name)',
        outcome: 'failed',
        input: JSON.stringify({ name: '(invalid name)' }),
      },
    ]);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
    expect(readFileSync(join(dataDir, DATABASE_FILE)).includes(value)).toBe(false);
  });
});

describe('audit write failure', () => {
  it('leaves no token created or revoked without its record', async () => {
    const dataDir = tempDir();
    await cli(dataDir, 'token', 'create', '--name', 'laptop', '--scope', 'read');
    const db = new DatabaseSync(join(dataDir, DATABASE_FILE));
    db.exec(`CREATE TRIGGER audit_fails BEFORE INSERT ON audit_log
             BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END`);

    let stdout = '';
    const io = {
      env: { ITS_HOSTED_DATA_DIR: dataDir },
      stdout: (text: string) => (stdout += text),
      stderr: () => {},
      clock: fakeClock(),
    };
    await expect(
      runCli(['token', 'create', '--name', 'ci', '--scope', 'read'], io),
    ).rejects.toThrow();
    await expect(runCli(['token', 'revoke', 'laptop'], io)).rejects.toThrow();

    expect(stdout).toBe('');
    expect(db.prepare('SELECT name, revoked_at FROM tokens').all()).toEqual([
      { name: 'laptop', revoked_at: null },
    ]);
    db.close();
  });
});
