import { randomBytes } from 'node:crypto';
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { expect, it } from 'vitest';
import { releases } from '../../server/test/apps/harness.js';
import { runCli } from '../src/cli.js';
import {
  answerOf,
  configFolder,
  fakeSsh,
  isRunning,
  listeningServer,
  PROJECT,
  tempDir,
  testTimer,
  whilePassing,
  write,
} from './helpers.js';

/**
 * The whole way: a real MCP client, the messages on standard input and output, the `mcp` command, a stand-in for SSH,
 * HTTP, and the server with its real store, build queue, gateway and releases. Only Docker, Caddy and the builder are
 * fakes.
 */
it('deploys an app, keeps it when the next version is broken, and rolls back', async () => {
  const server = await listeningServer();
  const ssh = fakeSsh({ api: server.port });
  const base = tempDir();
  symlinkSync(
    configFolder({ ssh: { host: 'server.example' } }, server.token),
    join(base, 'its-hosted'),
  );
  const project = write(tempDir(), PROJECT);
  // Larger than what any buffer on the way holds.
  writeFileSync(join(project, 'web/photo.bin'), randomBytes(3 * 1024 * 1024));

  const [toCommand, toClient, stderr] = [new PassThrough(), new PassThrough(), new PassThrough()];
  const command = runCli(['mcp'], {
    env: { ...process.env, XDG_CONFIG_HOME: base },
    cwd: base,
    homes: [base],
    version: '1.2.3',
    stdin: toCommand,
    stdout: toClient,
    stderr,
    signal: new AbortController().signal,
    timer: testTimer(),
    sshCommand: ssh.command,
  });
  const client = new Client({ name: 'agent', version: '1' }, { capabilities: { roots: {} } });
  client.setRequestHandler(ListRootsRequestSchema, () => ({
    roots: [{ uri: pathToFileURL(project).href }],
  }));
  // Reads and writes lines of JSON, on this side as well as on the other one.
  await client.connect(new StdioServerTransport(toClient, toCommand));
  const call = async (name: string, args: Record<string, unknown>) =>
    answerOf(await whilePassing(server, client.callTool({ name, arguments: args })));

  expect((await client.listTools()).tools).toHaveLength(8);

  const first = await call('deploy', { folder: project });
  expect(first.isError).toBe(false);
  expect(first.message).toMatch(/App: shop\nRelease: r1\nPrivate address: http:\/\/\S+:20000\//);

  // The next version does not build. The one before keeps serving.
  write(project, { 'web/index.html': '<h1>v2</h1>\n' });
  server.builder.failing.add('api');
  const broken = await call('deploy', { folder: project });
  expect(broken.isError).toBe(true);
  expect(broken.message).toContain('Service api: The build failed. [build_failed]');
  expect(broken.message).not.toContain('compile error');
  expect(broken.untrusted[0]).toContain('[build 2/2] RUN pnpm build\ncompile error');
  const status = await call('app_status', { app: 'shop' });
  expect(status.message).toMatch(/State: running\nRelease: r1\n/);
  expect(status.message).toMatch(/- r2: failed.*\n- r1: live/);
  expect(status.untrusted[0]).toContain('compile error');

  // Corrected, it replaces the first one. Then that one comes back.
  server.builder.failing.clear();
  expect((await call('deploy', { folder: project })).message).toContain('Release: r3');
  const back = await call('rollback', { app: 'shop' });
  expect(back.message).toMatch(/rollback of shop succeeded\.\nApp: shop\nRelease: r4\n/);
  expect(releases(server.store)).toEqual(['r4 live', 'r3 retired', 'r2 failed', 'r1 retired']);

  // The client goes away, and everything it started ends.
  toCommand.end();
  expect(await command).toBe(0);
  expect(ssh.runs().map(({ pid }) => isRunning(pid))).not.toContain(true);
  expect(stderr.read()).toBeNull();
  expect(server.log.text()).toBe('');
});
