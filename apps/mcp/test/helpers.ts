import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ListRootsRequestSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { onTestFinished } from 'vitest';
import { startApps, type AppsServer } from '../../server/test/apps/harness.js';
import { fakeTimer, type FakeTimer } from '../../server/test/helpers.js';
import { runCli } from '../src/cli.js';
import { ServerConnection } from '../src/connection.js';
import { ItsHostedMcp, POLL_MS } from '../src/server.js';

/** A value with the form of a token that no server knows. */
export const TOKEN = `ih_${'t0k3n-'.repeat(8).slice(0, 43)}`;

/** A temporary folder without links in its path, removed after the current test. */
export function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ih-test-')));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Writes files, given by their path in `dir`. */
export function write(dir: string, files: Readonly<Record<string, string>>): string {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

/** Pauses between two looks at something pass at once. Every other wait lasts until the test calls `advance`. */
export function testTimer(): FakeTimer {
  const timer = fakeTimer();
  return {
    ...timer,
    sleep: (ms, signal) =>
      ms === 50 || ms === POLL_MS
        ? delay(1, undefined, signal === undefined ? {} : { signal })
        : timer.sleep(ms, signal),
  };
}

/** A configuration folder with the profile `home` and its token. */
export function configFolder(settings: unknown, token = TOKEN): string {
  const dir = write(tempDir(), {
    'profiles.json': JSON.stringify({ profiles: { home: settings } }),
    'home.token': `${token}\n`,
  });
  chmodSync(join(dir, 'profiles.json'), 0o644);
  chmodSync(join(dir, 'home.token'), 0o600);
  return dir;
}

export type Behaviour =
  | { api: number; stubborn?: boolean; lastWords?: string }
  | {
      stderr: string;
      code: number;
    };

export interface FakeSsh {
  command: string;
  behave(behaviour: Behaviour): void;
  runs(): { pid: number; args: string[] }[];
  /** The process of the first run. Fails when there was none: a signal to process 0 would reach the tests themselves. */
  firstPid(): number;
  /** What went into the tunnel. */
  sent(): string;
}

/** For tests that need no tunnel, so a mistake in one cannot start the SSH program of the system. */
export const NO_SSH = '/nonexistent/ssh';

/** Stands in for the SSH program of the system. See the fixture. */
export function fakeSsh(behaviour: Behaviour): FakeSsh {
  const dir = tempDir();
  const command = join(dir, 'fake-ssh.mjs');
  copyFileSync(fileURLToPath(new URL('./fixtures/fake-ssh.mjs', import.meta.url)), command);
  chmodSync(command, 0o755);
  const read = (name: string): string =>
    existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : '';
  const fake: FakeSsh = {
    command,
    behave: (next) => writeFileSync(join(dir, 'behaviour.json'), JSON.stringify(next)),
    runs: () =>
      read('runs.jsonl')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { pid: number; args: string[] }),
    firstPid: () => processId(fake.runs()[0]?.pid),
    sent: () => read('sent.txt'),
  };
  fake.behave(behaviour);
  return fake;
}

/** The id of one process. Zero and negative numbers stand for groups of processes, such as the one of the tests. */
function processId(pid: unknown): number {
  if (typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0) return pid;
  throw new Error('The program was not run, or did not record its process.');
}

export function isRunning(pid: number): boolean {
  const id = processId(pid);
  try {
    process.kill(id, 0);
    return true;
  } catch {
    return false;
  }
}

/** A real server on fakes, listening on this computer. */
export async function listeningServer(): Promise<AppsServer & { port: number; token: string }> {
  const server = await startApps();
  await server.app.listen({ host: '127.0.0.1', port: 0 });
  return {
    ...server,
    port: (server.app.server.address() as AddressInfo).port,
    token: server.bearer('deploy').replace('Bearer ', ''),
  };
}

export interface RunningCommand {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  /** Resolves with the exit code. */
  ended: Promise<number>;
}

/**
 * Starts the `its-hosted` command. It is stopped after the current test, also when that one failed half way: a server
 * waits for the connections of the command before it closes.
 */
export function startCommand(
  argv: readonly string[],
  { config, ssh, signal }: { config?: string; ssh?: FakeSsh; signal?: AbortSignal } = {},
): RunningCommand {
  const base = tempDir();
  if (config !== undefined) symlinkSync(config, join(base, 'its-hosted'));
  const [stdin, stdout, stderr] = [new PassThrough(), new PassThrough(), new PassThrough()];
  const finished = new AbortController();
  const ended = runCli(argv, {
    env: { ...process.env, XDG_CONFIG_HOME: base },
    cwd: base,
    homes: [base],
    version: '1.2.3',
    stdin,
    stdout,
    stderr,
    signal: signal === undefined ? finished.signal : AbortSignal.any([signal, finished.signal]),
    timer: testTimer(),
    sshCommand: ssh?.command ?? NO_SSH,
  });
  onTestFinished(async () => {
    finished.abort();
    await ended.catch(() => {});
  });
  return { stdin, stdout, stderr, ended };
}

export interface ToolAnswer {
  /** The text of this client. */
  message: string;
  /** Each untrusted block. */
  untrusted: string[];
  isError: boolean;
}

export interface TestClient {
  client: Client;
  mcp: ItsHostedMcp;
  timer: FakeTimer;
  call(name: string, args?: Record<string, unknown>, signal?: AbortSignal): Promise<ToolAnswer>;
}

export function answerOf(result: unknown): ToolAnswer {
  const { content, isError } = result as CallToolResult;
  const texts = content.map((part) => (part.type === 'text' ? part.text : ''));
  return { message: texts[0] ?? '', untrusted: texts.slice(1), isError: isError === true };
}

/** An MCP client connected to the tools of this package. */
export async function connectTools(options: {
  configDir: string;
  cwd: string;
  /** Defaults to a folder that has nothing to do with the others. */
  home?: string;
  /** Announced by the client. Without it, the client says nothing about roots. */
  roots?: () => { uri: string }[];
  sshCommand?: string;
}): Promise<TestClient> {
  const timer = testTimer();
  const home = options.home ?? tempDir();
  const { configDir, cwd, roots, sshCommand = NO_SSH } = options;
  const connection = new ServerConnection({ configDir, timer, env: process.env, sshCommand });
  const mcp = new ItsHostedMcp({
    connection,
    timer,
    version: '1.2.3',
    folders: { cwd, homes: [home], configDir },
  });
  const client = new Client(
    { name: 'test', version: '1' },
    { capabilities: roots === undefined ? {} : { roots: { listChanged: true } } },
  );
  if (roots !== undefined) {
    client.setRequestHandler(ListRootsRequestSchema, () => ({ roots: roots() }));
  }
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.connect(far), client.connect(near)]);
  onTestFinished(async () => {
    await client.close();
    await Promise.all([mcp.close(), connection.close()]);
  });
  return {
    client,
    mcp,
    timer,
    call: async (name, args = {}, signal) =>
      answerOf(
        await client.callTool(
          { name, arguments: args },
          undefined,
          signal === undefined ? {} : { signal },
        ),
      ),
  };
}

/** Lets the time of the server pass until a call has its result. */
export async function whilePassing<T>(server: AppsServer, call: Promise<T>): Promise<T> {
  let settled = false;
  const end = (): void => void (settled = true);
  call.then(end, end);
  while (!settled) {
    await delay(1);
    server.timer.advance(500);
  }
  return call;
}

/** A project with a front end and a back end. */
export const PROJECT = {
  'its-hosted.yaml': `name: shop
services:
  web: { path: web, dockerfile: Dockerfile, port: 8080, route: / }
  api: { path: ./api/, dockerfile: Dockerfile, port: 9000, route: /api }
`,
  'web/Dockerfile': 'FROM busybox\n',
  'web/index.html': '<h1>v1</h1>\n',
  'api/Dockerfile': 'FROM busybox\n',
};
