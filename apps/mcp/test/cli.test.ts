import { chmodSync, readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { parseManifest } from '@its-hosted/contracts';
import { describe, expect, it } from 'vitest';
import { runCli } from '../src/cli.js';
import { EXAMPLE_MANIFEST } from '../src/project.js';
import { CLIENTS, setupSnippet } from '../src/setup.js';
import {
  configFolder,
  fakeSsh,
  listeningServer,
  tempDir,
  testTimer,
  TOKEN,
  type FakeSsh,
} from './helpers.js';

/** Runs the command until it ends. */
async function run(
  argv: readonly string[],
  { config, ssh, signal }: { config?: string; ssh?: FakeSsh; signal?: AbortSignal } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const base = tempDir();
  if (config !== undefined) symlinkSync(config, join(base, 'its-hosted'));
  const [stdin, stdout, stderr] = [new PassThrough(), new PassThrough(), new PassThrough()];
  const code = await runCli(argv, {
    env: { ...process.env, XDG_CONFIG_HOME: base },
    cwd: base,
    homes: [base],
    version: '1.2.3',
    stdin,
    stdout,
    stderr,
    signal: signal ?? new AbortController().signal,
    timer: testTimer(),
    ...(ssh === undefined ? {} : { sshCommand: ssh.command }),
  });
  const text = (stream: PassThrough): string => String(stream.read() ?? '');
  return { code, stdout: text(stdout), stderr: text(stderr) };
}

/** What the doctor said about each check. */
function statuses(output: string): Record<string, string> {
  return Object.fromEntries(
    [...output.matchAll(/^(ok|FAILED|skipped) +([a-z ]+): /gm)].map(([, status, name]) => [
      name,
      status,
    ]),
  );
}

describe('its-hosted doctor', () => {
  const settings = { ssh: { host: 'server.example' } };

  it('passes when the server accepts the token through the tunnel', async () => {
    const server = await listeningServer();
    const ssh = fakeSsh({ api: server.port });
    const { code, stdout } = await run(['doctor'], {
      config: configFolder(settings, server.token),
      ssh,
    });
    expect(code).toBe(0);
    expect(statuses(stdout)).toEqual({
      profile: 'ok',
      'token file': 'ok',
      connection: 'ok',
      token: 'ok',
    });
    expect(stdout).toContain('version 1.2.3');
    expect(stdout).not.toContain(server.token);
  });

  it('says what to correct, and skips what depends on it', async () => {
    const server = await listeningServer();
    const none = await run(['doctor']);
    expect(none.code).toBe(1);
    expect(none.stdout).toContain('profiles.json');
    expect(statuses(none.stdout)).toEqual({
      profile: 'FAILED',
      'token file': 'skipped',
      connection: 'skipped',
      token: 'skipped',
    });

    const config = configFolder({ url: `http://127.0.0.1:${server.port}` });
    chmodSync(join(config, 'home.token'), 0o644);
    const open = await run(['doctor'], { config });
    expect(open.code).toBe(1);
    expect(open.stdout).toContain('Run: chmod 600');
    expect(statuses(open.stdout)).toEqual({
      profile: 'ok',
      'token file': 'FAILED',
      connection: 'ok',
      token: 'skipped',
    });

    chmodSync(join(config, 'home.token'), 0o600);
    const refused = await run(['doctor'], { config });
    expect(statuses(refused.stdout)).toMatchObject({ connection: 'ok', token: 'FAILED' });
    expect(refused.stdout).toContain('does not accept the token');
    expect(refused.stdout).not.toContain(TOKEN);

    const ssh = fakeSsh({ stderr: 'Host key verification failed.\r\n', code: 255 });
    const unknown = await run(['doctor'], { config: configFolder(settings), ssh });
    expect(statuses(unknown.stdout)).toMatchObject({ connection: 'FAILED', token: 'skipped' });
    expect(unknown.stdout).toContain('fingerprint');
  });
});

/** Parses the TOML that the snippets use: one table with strings, numbers and lists of strings. */
function parseToml(text: string): { table: string[]; values: Record<string, unknown> } {
  const [header = '', ...lines] = text.trimEnd().split('\n');
  const table = /^\[([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)\]$/.exec(header)?.[1]?.split('.');
  if (table === undefined) throw new Error('Not a table.');
  const values = lines.map((line) => {
    const pair = /^([A-Za-z0-9_-]+) = ("[^"\\]*"|\d+|\[(?:"[^"\\]*"(?:, "[^"\\]*")*)?\])$/.exec(
      line,
    );
    if (pair === null) throw new Error('Not a pair.');
    return [pair[1], JSON.parse(pair[2] ?? '')] as const;
  });
  return { table, values: Object.fromEntries(values) };
}

describe('its-hosted setup', () => {
  const command = (args: string[]) => ({ command: 'its-hosted', args });

  it('prints settings that each client can read, without a token', async () => {
    const print = async (...argv: string[]): Promise<string> => {
      const { code, stdout, stderr } = await run(['setup', ...argv]);
      expect(code).toBe(0);
      expect(stderr).toContain('Add this to');
      return stdout;
    };
    expect(JSON.parse(await print('claude-code'))).toEqual({
      mcpServers: { 'its-hosted': { type: 'stdio', ...command(['mcp']) } },
    });
    expect(parseToml(await print('codex', '--profile', 'home'))).toEqual({
      table: ['mcp_servers', 'its-hosted'],
      values: {
        ...command(['mcp', '--profile', 'home']),
        env_vars: ['SSH_AUTH_SOCK'],
        tool_timeout_sec: 60,
      },
    });
    expect(JSON.parse(await print('opencode'))).toMatchObject({
      mcp: { 'its-hosted': { type: 'local', command: ['its-hosted', 'mcp'], enabled: true } },
    });
  });

  it('prints what the guide shows in both languages', () => {
    for (const guide of ['CLIENT.md', 'CLIENT.es.md']) {
      const text = readFileSync(new URL(`../../../docs/${guide}`, import.meta.url), 'utf8');
      for (const client of CLIENTS) {
        const { format, text: snippet } = setupSnippet(client);
        expect(text).toContain(`\`\`\`${format}\n${snippet}\`\`\``);
      }
    }
  });

  it('refuses other clients and names without repeating them', async () => {
    for (const argv of [
      ['setup', 'secret-word'],
      ['setup', 'codex', '--profile', '"secret-word"'],
      ['secret-word'],
      ['doctor', '--secret-word'],
    ]) {
      const { code, stdout, stderr } = await run(argv);
      expect(code).toBe(1);
      expect(stdout).toBe('');
      expect(stderr).not.toBe('');
      expect(stderr).not.toContain('secret-word');
    }
  });
});

it('has an example manifest that is valid', () => {
  expect(parseManifest(EXAMPLE_MANIFEST).name).toBe('my-app');
});

it('ends the MCP server when the process is asked to', async () => {
  const stopping = new AbortController();
  const ended = run(['mcp'], { signal: stopping.signal });
  stopping.abort();
  expect(await ended).toEqual({ code: 0, stdout: '', stderr: '' });
});
