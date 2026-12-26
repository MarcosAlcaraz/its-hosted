import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, onTestFinished } from 'vitest';
import type { FakeTimer } from '../../server/test/helpers.js';
import { ServerConnection } from '../src/connection.js';
import { ClientError } from '../src/errors.js';
import { KILL_AFTER_MS, OPEN_TIMEOUT_MS, sshArguments } from '../src/tunnel.js';
import {
  configFolder,
  fakeSsh,
  isRunning,
  NO_SSH,
  testTimer,
  TOKEN,
  type FakeSsh,
} from './helpers.js';

const STATUS = {
  version: '1.2.3',
  uptimeSeconds: 60,
  memory: { freeBytes: 1, totalBytes: 2 },
  disk: { freeBytes: 1, totalBytes: 2 },
};

/** An API that is healthy and knows its status. Returns its port. */
async function api(
  listener: RequestListener = (request, response) =>
    void response.end(JSON.stringify(request.url === '/healthz' ? { status: 'ok' } : STATUS)),
): Promise<number> {
  const server = createServer(listener).listen(0, '127.0.0.1');
  onTestFinished(() => void server.close());
  await new Promise((resolve) => server.once('listening', resolve));
  return (server.address() as AddressInfo).port;
}

const SSH = { host: 'server.example' };

function connectThrough(
  ssh: FakeSsh,
  settings: unknown = { ssh: SSH },
): { connection: ServerConnection; timer: FakeTimer } {
  const timer = testTimer();
  const connection = new ServerConnection({
    configDir: configFolder(settings),
    timer,
    env: process.env,
    sshCommand: ssh.command,
  });
  onTestFinished(() => connection.close());
  return { connection, timer };
}

async function failure(work: Promise<unknown>): Promise<ClientError> {
  const error = await work.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ClientError);
  return error as ClientError;
}

describe('the arguments of the tunnel', () => {
  it('open one connection, no shell, and check the host key without asking', () => {
    const args = sshArguments({
      ssh: { host: 'server.example', user: 'me', port: 2222, identityFile: '~/k' },
      apiPort: 9,
    });
    const options = args.flatMap((value, index) => (args[index - 1] === '-o' ? [value] : []));
    expect(options).toEqual(
      expect.arrayContaining([
        'BatchMode=yes',
        'StrictHostKeyChecking=yes',
        'ClearAllForwardings=yes',
        'ControlPath=none',
        'PermitLocalCommand=no',
        'RemoteCommand=none',
        'ForwardAgent=no',
        'IdentitiesOnly=yes',
      ]),
    );
    expect(args.filter((value, index) => value !== '-o' && args[index - 1] !== '-o')).toEqual([
      ...['-N', '-T', '-i', '~/k', '-p', '2222', '-l', 'me'],
      ...['-W', '127.0.0.1:9', '--', 'server.example'],
    ]);
  });
});

describe('the tunnel', () => {
  it('asks without the token first, then reuses the connection, and never shows the token', async () => {
    const ssh = fakeSsh({ api: await api() });
    const { connection } = connectThrough(ssh);
    expect(await (await connection.api()).server()).toEqual(STATUS);
    const requests = ssh.sent().split('\r\n\r\n').filter(Boolean);
    const last = requests.pop();
    expect(last).toContain('GET /v1/server');
    expect(last).toContain(`authorization: Bearer ${TOKEN}`);
    expect(requests).not.toEqual([]);
    for (const request of requests) {
      expect(request).toContain('GET /healthz');
      expect(request).not.toMatch(/ih_|authorization/i);
    }

    await (await connection.api()).server();
    expect(ssh.runs()).toHaveLength(1);
    expect(JSON.stringify(ssh.runs())).not.toContain(TOKEN);
  });

  it('is opened again after it ended', async () => {
    const ssh = fakeSsh({ api: await api() });
    const { connection } = connectThrough(ssh);
    await (await connection.api()).server();
    process.kill(ssh.firstPid());
    expect(await (await connection.api()).server()).toEqual(STATUS);
    expect(ssh.runs()).toHaveLength(2);
  });

  it('ends with the client, also when the program ignores it', async () => {
    const port = await api();
    for (const stubborn of [false, true]) {
      const ssh = fakeSsh({ api: port, stubborn });
      const { connection, timer } = connectThrough(ssh);
      await connection.api();
      const pid = ssh.firstPid();
      expect(isRunning(pid)).toBe(true);
      const closed = connection.close();
      if (stubborn) timer.advance(KILL_AFTER_MS);
      await closed;
      expect(isRunning(pid)).toBe(false);
      expect((await failure(connection.api())).code).toBe('stopped');
    }
  });

  it('ends when the client stops, or too much time passes, while it opens', async () => {
    for (const reason of ['stopped', 'ssh']) {
      const waiting = Promise.withResolvers<void>();
      const ssh = fakeSsh({ api: await api(() => waiting.resolve()) });
      const { connection, timer } = connectThrough(ssh);
      const opening = failure(connection.api());
      await waiting.promise;
      if (reason === 'ssh') timer.advance(OPEN_TIMEOUT_MS);
      else void connection.close();
      expect((await opening).code).toBe(reason);
      await connection.close();
      expect(isRunning(ssh.firstPid())).toBe(false);
    }
  });

  /**
   * A server on which each connection may lead to another program. `isApi` says which ones lead to the API, by the order
   * of their first request. The result tells on which ones a token arrived.
   */
  async function severalPrograms(options: {
    isApi: (connection: number) => boolean;
    /** Which answer about its health is the last one on its connection. */
    closesAfter?: number;
  }): Promise<{ port: number; tokens: () => { connection: number }[] }> {
    const connections: unknown[] = [];
    let checks = 0;
    const tokens: { connection: number }[] = [];
    const port = await api((request, response) => {
      if (!connections.includes(request.socket)) connections.push(request.socket);
      const connection = connections.indexOf(request.socket);
      if (request.headers.authorization !== undefined) tokens.push({ connection });
      const isHealth = request.url === '/healthz';
      if (!options.isApi(connection)) return void response.end('hello');
      if (isHealth && ++checks === options.closesAfter) response.setHeader('connection', 'close');
      response.end(JSON.stringify(isHealth ? { status: 'ok' } : STATUS));
    });
    return { port, tokens: () => tokens };
  }

  it('sends no token on another connection than the one that was checked', async () => {
    // An answer about the health ends its connection, and the next one leads to something else. The first answer is to
    // the check of the new connection. The second is to the look at whether the idle one still works.
    for (const closesAfter of [1, 2]) {
      const isApi = (connection: number): boolean => connection === 0;
      const { port, tokens } = await severalPrograms({ isApi, closesAfter });
      const { connection } = connectThrough(fakeSsh({ api: port }));
      const error = await failure(connection.api().then((client) => client.server()));
      expect(error.code).toBe('unreachable');
      expect(tokens()).toEqual([]);
    }
  });

  it('checks each connection that calls at the same time need', async () => {
    const { port, tokens } = await severalPrograms({ isApi: (connection) => connection === 0 });
    const ssh = fakeSsh({ api: port });
    const { connection } = connectThrough(ssh);
    const client = await connection.api();
    const answers = await Promise.allSettled([client.server(), client.server(), client.server()]);
    expect(ssh.runs()).toHaveLength(3);
    expect(answers.map(({ status }) => status)).toEqual(['fulfilled', 'rejected', 'rejected']);
    expect(tokens()).toEqual([{ connection: 0 }]);

    // Connections that lead to the API serve calls at the same time.
    const good = await severalPrograms({ isApi: () => true });
    const other = await connectThrough(fakeSsh({ api: good.port })).connection.api();
    expect(await Promise.all([other.server(), other.server()])).toEqual([STATUS, STATUS]);
    expect(new Set(good.tokens().map((sent) => sent.connection)).size).toBe(2);
  });

  it('sends no token when something else answers on the server', async () => {
    const ssh = fakeSsh({ api: await api((_request, response) => void response.end('hello')) });
    const error = await failure(connectThrough(ssh).connection.api());
    expect(error.code).toBe('unreachable');
    expect(error.hint).toContain('permitopen');
    expect(ssh.sent()).not.toMatch(/ih_|authorization/i);
  });
});

describe('when the connection is refused', () => {
  const cases = [
    {
      what: 'a host key that changed',
      stderr:
        '@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\r\nHost key verification failed.\r\n',
      code: 'host_key',
      says: /not the one that was recorded.*No token was sent/,
      hint: /fingerprint.*Only if they are equal/,
    },
    {
      what: 'an unknown host key',
      stderr:
        'No ED25519 host key is known for server.example and you have requested strict checking.\r\n',
      code: 'host_key',
      says: /not known on this computer.*No token was sent/,
      hint: /fingerprint/,
    },
    {
      what: 'a key that the server does not accept',
      stderr: 'me@server.example: Permission denied (publickey).\r\n',
      code: 'ssh',
      says: /did not accept the SSH key/,
      hint: /identityFile/,
    },
    {
      what: 'a server that is off',
      stderr: 'prefix: connect to host server.example port 22: No route to host\r\n',
      code: 'ssh',
      says: /could not be reached/,
      hint: /"host"/,
    },
    {
      what: 'an API that does not answer, or a port the key may not reach',
      stderr: 'stdio forwarding failed\r\n',
      code: 'unreachable',
      says: /API does not answer/,
      hint: /permitopen/,
    },
    {
      what: 'anything else',
      stderr: 'something new\r\n',
      code: 'ssh',
      says: /ended with code 255/,
      hint: /by hand/,
    },
  ];

  it.each(cases)('explains $what in its own words', async ({ stderr, code, says, hint }) => {
    const ssh = fakeSsh({ stderr: `secret-word\n${stderr}`, code: 255 });
    const { connection } = connectThrough(ssh);
    const error = await failure(connection.api());
    expect(error.code).toBe(code);
    expect(error.message).toMatch(says);
    expect(error.hint).toMatch(hint);
    expect(`${error.message} ${error.hint}`).not.toMatch(/secret-word|server\.example/);
    expect(ssh.sent()).toBe('');
    // The next call tries again.
    ssh.behave({ api: await api() });
    expect(await (await connection.api()).server()).toEqual(STATUS);
  });

  it('says when the program is missing', async () => {
    const connection = new ServerConnection({
      configDir: configFolder({ ssh: SSH }),
      timer: testTimer(),
      env: process.env,
      sshCommand: NO_SSH,
    });
    expect((await failure(connection.api())).hint).toBe('Install OpenSSH.');
  });
});

describe('direct mode', () => {
  it('uses the address without a tunnel, and does not follow a redirect with the token', async () => {
    const ssh = fakeSsh({ api: 1 });
    const url = `http://127.0.0.1:${await api()}`;
    const { connection } = connectThrough(ssh, { url });
    expect(await (await connection.api()).server()).toEqual(STATUS);
    expect(ssh.runs()).toEqual([]);

    let followed = false;
    const target = await api(() => (followed = true));
    const redirecting = await api((_request, response) =>
      response.writeHead(307, { location: `http://127.0.0.1:${target}/` }).end(),
    );
    const other = connectThrough(ssh, { url: `http://127.0.0.1:${redirecting}` }).connection;
    expect((await failure((await other.api()).server())).code).toBe('bad_answer');
    expect(followed).toBe(false);
  });

  it('tells a change whose answer was lost from one that was never sent', async () => {
    const lost = await api((request, response) =>
      request.url === '/healthz'
        ? void response.end('{"status":"ok"}')
        : void request.socket.destroy(),
    );
    const direct = connectThrough(fakeSsh({ api: 1 }), { url: `http://127.0.0.1:${lost}` });
    const tunnelled = connectThrough(fakeSsh({ api: lost }));
    // What ssh writes when the network fails is the same before it has logged in and after.
    const lastWords = 'Connection reset by 192.0.2.1 port 22\r\n';
    const reset = connectThrough(fakeSsh({ api: lost, lastWords }));
    for (const { connection } of [direct, tunnelled, reset]) {
      const change = await failure((await connection.api()).change('shop', 'stop'));
      expect(change.code).toBe('answer_lost');
      expect(change.hint).toContain('app_status');
    }
    // Also for a second change at the same time, on a connection of its own.
    const client = await reset.connection.api();
    const both = await Promise.all(
      ['shop', 'other'].map((app) => failure(client.change(app, 'stop'))),
    );
    expect(both.map(({ code }) => code)).toEqual(['answer_lost', 'answer_lost']);
    expect((await failure((await direct.connection.api()).apps())).code).toBe('unreachable');

    // Nothing listens on this port any more.
    const server = createServer().listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise((resolve) => server.close(resolve));
    const nobody = connectThrough(fakeSsh({ api: 1 }), { url: `http://127.0.0.1:${port}` });
    const refused = await failure((await nobody.connection.api()).change('shop', 'stop'));
    expect(refused.code).toBe('unreachable');
  });

  it('says that a change may have happened when its answer makes no sense, and sends it once', async () => {
    for (const { status, body } of [
      { status: 202, body: '{"operation":' },
      { status: 202, body: '{"operation":{"id":"secret-word"}}' },
      { status: 200, body: '' },
      { status: 502, body: '<h1>secret-word</h1>' },
      { status: 500, body: '{"error":{"code":"internal","message":"Internal error."}}' },
    ]) {
      const changed: string[] = [];
      const port = await api((request, response) => {
        changed.push(request.url ?? '');
        response.writeHead(status).end(body);
      });
      const { connection } = connectThrough(fakeSsh({ api: 1 }), {
        url: `http://127.0.0.1:${port}`,
      });
      const error = await failure((await connection.api()).change('shop', 'stop'));
      expect(error.code).toBe('answer_lost');
      expect(error.message).toContain(`(HTTP ${status}). The server may have accepted it.`);
      expect(error.message).not.toContain('secret-word');
      expect(error.hint).toContain('use app_status with the name of the app');
      expect(changed).toEqual(['/v1/apps/shop/stop']);
    }
    // A refusal of the server is one.
    const port = await api((_request, response) =>
      response.writeHead(409).end('{"error":{"code":"app_busy","message":"Busy."}}'),
    );
    const { connection } = connectThrough(fakeSsh({ api: 1 }), { url: `http://127.0.0.1:${port}` });
    const busy = await failure((await connection.api()).change('shop', 'stop'));
    expect(busy).toMatchObject({ code: 'refused', message: 'Busy. [app_busy]' });
  });
});
