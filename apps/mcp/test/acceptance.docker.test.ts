import { execFile } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, expect, it, onTestFinished } from 'vitest';
import { LABELS } from '../../server/src/engine/labels.js';
import {
  APP_PORT,
  compose,
  freePort,
  PRIVATE_BIND,
  PROJECT,
} from '../../server/test/gateway/compose-stack.docker.js';
import { ServerConnection } from '../src/connection.js';
import { ItsHostedMcp } from '../src/server.js';
import { systemTimer } from '../src/timer.js';
import { answerOf, configFolder, tempDir, type ToolAnswer } from './helpers.js';

// The acceptance test of docs/PRODUCT.md, with nothing replaced: the image of deploy/Dockerfile, the whole
// deploy/compose.yaml, the OpenSSH of this computer and an SSH server set up as docs/CLIENT.md says. Runs only under
// `pnpm test:docker`, on a disposable engine.
const TIMEOUT_MS = 900_000;
const ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const FIXTURE = join(ROOT, 'apps/server/test/apps/fixture');
const SERVER_IMAGE = `${PROJECT}/server`;
const SSHD = `${PROJECT}-sshd`;
const ACCOUNT = 'its-hosted-tunnel';
const run = promisify(execFile);

/**
 * The account and the limits of docs/CLIENT.md, on Alpine. The password `*` matches nothing. It does not lock the account,
 * which on Linux is what a `!` does, so keys still work.
 */
const SSHD_SCRIPT = `set -e
apk add --quiet --no-cache openssh-server
adduser -D -s /sbin/nologin ${ACCOUNT}
echo '${ACCOUNT}:*' | chpasswd -e
install -d -m 755 /home/${ACCOUNT}/.ssh
echo "restrict,port-forwarding,permitopen=\\"127.0.0.1:$API_PORT\\",command=\\"/bin/false\\" $PUBLIC_KEY" > /home/${ACCOUNT}/.ssh/authorized_keys
cat > /etc/ssh/sshd_config.d/its-hosted.conf <<END
Match User ${ACCOUNT}
    AllowTcpForwarding local
    PermitOpen 127.0.0.1:$API_PORT
    PermitListen none
    AllowStreamLocalForwarding no
    AllowAgentForwarding no
    X11Forwarding no
    PermitTunnel no
    PermitTTY no
    ForceCommand /bin/false
END
ssh-keygen -A
exec /usr/sbin/sshd -D -e -p "$SSH_PORT" -o ListenAddress=127.0.0.1
`;

let env: Record<string, string>;
let apiPort: number;
/** The installation of this test. Nothing of another one is removed. */
let instanceId: string | undefined;

async function docker(...args: string[]): Promise<string> {
  const { stdout } = await run('docker', args, { maxBuffer: 64 * 1024 * 1024 });
  return stdout.trim();
}

const admin = async (...args: string[]): Promise<string> =>
  (
    await compose(['exec', '--no-TTY', 'server', 'its-hosted-admin', ...args], { env })
  ).stdout.trim();

/** Tries again until `attempt` succeeds, for programs that take a moment to start. */
async function eventually<T>(attempt: () => Promise<T>): Promise<T> {
  const end = Date.now() + 90_000;
  for (;;) {
    try {
      return await attempt();
    } catch (error) {
      if (Date.now() > end) throw error;
      await delay(500);
    }
  }
}

async function untilHealthy(): Promise<void> {
  await eventually(async () => {
    const answer = await fetch(`http://127.0.0.1:${apiPort}/healthz`);
    if (!answer.ok) throw new Error(`The server answered ${answer.status}.`);
  });
}

async function get(path: string): Promise<string> {
  const answer = await fetch(`http://${PRIVATE_BIND}:${APP_PORT}${path}`, {
    headers: { connection: 'close' },
    signal: AbortSignal.timeout(5_000),
  });
  expect(answer.status).toBe(200);
  return (await answer.text()).trim();
}

beforeAll(async () => {
  apiPort = await freePort();
  env = { ITS_HOSTED_SERVER_IMAGE: SERVER_IMAGE, ITS_HOSTED_API_PORT: String(apiPort) };
  await docker('build', '--quiet', '-f', join(ROOT, 'deploy/Dockerfile'), '-t', SERVER_IMAGE, ROOT);
  await compose(['up', '--detach'], { env });
  await untilHealthy();
  const script = `import { openDataStore } from '/app/dist/start.js';
    const store = openDataStore(process.env.ITS_HOSTED_DATA_DIR);
    console.log(store.installation.instanceId());
    store.close();`;
  const node = ['node', '--input-type=module', '--eval', script];
  instanceId = (await compose(['exec', '--no-TTY', 'server', ...node], { env })).stdout.trim();
  expect(instanceId).not.toBe('');
}, TIMEOUT_MS);

afterAll(async () => {
  const listed = async (...args: string[]): Promise<string[]> => {
    // Without it the server never got ready, so it created nothing.
    if (!instanceId) return [];
    const filter = `label=${LABELS.instance}=${instanceId}`;
    return (await docker(...args, '--quiet', '--filter', filter)).split('\n').filter(Boolean);
  };
  await docker('rm', '--force', '--volumes', SSHD).catch(() => {});
  // The server first, so it does not bring back what is removed here.
  await compose(['rm', '--stop', '--force', 'server'], { env });
  const containers = await listed('ps', '--all');
  if (containers.length > 0) await docker('rm', '--force', '--volumes', ...containers);
  await compose(['down', '--volumes', '--timeout', '1'], { env });
  const networks = await listed('network', 'ls');
  if (networks.length > 0) await docker('network', 'rm', ...networks);
  const images = await listed('image', 'ls');
  if (images.length > 0) await docker('image', 'rm', '--force', ...new Set(images));
  await docker('image', 'rm', '--force', SERVER_IMAGE).catch(() => {});
}, TIMEOUT_MS);

it(
  'deploys a front end and a back end from a folder over SSH, survives a broken version and rolls back',
  { timeout: TIMEOUT_MS },
  async () => {
    // A key that can only reach the API, and the SSH server that says so.
    const dir = tempDir();
    const key = join(dir, 'key');
    await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', key]);
    const sshPort = await freePort();
    const settings = {
      API_PORT: String(apiPort),
      SSH_PORT: String(sshPort),
      PUBLIC_KEY: readFileSync(`${key}.pub`, 'utf8').trim(),
    };
    await docker(
      ...['run', '--detach', '--name', SSHD, '--network', 'host'],
      ...Object.entries(settings).flatMap(([name, value]) => ['--env', `${name}=${value}`]),
      ...['alpine:3.22', 'sh', '-c', SSHD_SCRIPT],
    );
    const hostKey = await eventually(async () => {
      const found = await run('ssh-keyscan', ['-t', 'ed25519', '-p', String(sshPort), '127.0.0.1']);
      if (found.stdout.trim() === '') throw new Error('The SSH server did not start.');
      return found.stdout;
    });

    // The real ssh, only with known hosts of its own instead of those of whoever runs the test.
    const knownHosts = join(dir, 'known_hosts');
    writeFileSync(knownHosts, '');
    writeFileSync(
      join(dir, 'config'),
      `UserKnownHostsFile ${knownHosts}\nGlobalKnownHostsFile /dev/null\n`,
    );
    const ssh = join(dir, 'ssh');
    writeFileSync(ssh, `#!/bin/sh\nexec ssh -F '${join(dir, 'config')}' "$@"\n`);
    chmodSync(ssh, 0o755);

    const token = await admin('token', 'create', '--name', 'laptop', '--scope', 'deploy');
    const configDir = configFolder(
      {
        ssh: { host: '127.0.0.1', user: ACCOUNT, port: sshPort, identityFile: key },
        apiPort,
      },
      /ih_[A-Za-z0-9_-]{43}/.exec(token)?.[0],
    );

    const project = join(tempDir(), 'shop');
    cpSync(FIXTURE, project, { recursive: true });
    const setVersion = (version: string): void =>
      writeFileSync(join(project, 'api/version'), `${version}\n`);

    // An agent with the project open.
    const connection = new ServerConnection({
      configDir,
      timer: systemTimer,
      env: process.env,
      sshCommand: ssh,
    });
    const mcp = new ItsHostedMcp({
      connection,
      timer: systemTimer,
      version: '1.2.3',
      folders: { cwd: project, homes: [tempDir()], configDir },
    });
    const client = new Client({ name: 'agent', version: '1' }, { capabilities: { roots: {} } });
    client.setRequestHandler(ListRootsRequestSchema, () => ({
      roots: [{ uri: pathToFileURL(project).href }],
    }));
    const [near, far] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcp.connect(far), client.connect(near)]);
    onTestFinished(async () => {
      await client.close();
      await Promise.all([mcp.close(), connection.close()]);
    });
    /** Calls a tool and, as its answer says, follows an operation that takes longer than one call. */
    const call = async (name: string, args: Record<string, unknown> = {}): Promise<ToolAnswer> => {
      let answer = answerOf(await client.callTool({ name, arguments: args }));
      for (;;) {
        const id = /call app_status with operation "([^"]+)"/.exec(answer.message)?.[1];
        if (id === undefined || answer.isError) return answer;
        answer = answerOf(
          await client.callTool({ name: 'app_status', arguments: { operation: id } }),
        );
      }
    };

    // The host key is not known yet, so nothing is sent. The person then accepts it.
    const refused = await call('server_status');
    expect(refused.isError).toBe(true);
    expect(refused.message).toContain('host key of the server is not known on this computer');
    writeFileSync(knownHosts, hostKey);
    const status = await call('server_status');
    expect(status.isError, status.message).toBe(false);

    // The key opens nothing but the API, not even the SSH server itself, and runs nothing.
    const login = ['-i', key, '-o', 'BatchMode=yes', '-p', String(sshPort)];
    const to = `${ACCOUNT}@127.0.0.1`;
    await expect(run(ssh, [...login, '-W', `127.0.0.1:${sshPort}`, to])).rejects.toThrow(
      /administratively prohibited/,
    );
    // The shell of the account may say that it is not available, but the command never runs.
    await expect(run(ssh, [...login, to, 'id'])).rejects.toMatchObject({
      code: 1,
      stdout: expect.not.stringContaining('uid=') as string,
    });

    setVersion('v1');
    const first = await call('deploy', { folder: project });
    expect(first.isError, JSON.stringify(first)).toBe(false);
    expect(first.message).toContain(
      `Release: r1\nPrivate address: http://${PRIVATE_BIND}:${APP_PORT}/`,
    );
    expect(await get('/')).toBe('front end');
    expect(await get('/api/version')).toBe('v1');

    // A broken version: the working one keeps serving, and the agent reads why.
    setVersion('v2');
    copyFileSync(join(project, 'run-broken.sh'), join(project, 'api/run.sh'));
    const broken = await call('deploy', { folder: project });
    expect(broken.isError).toBe(true);
    expect(broken.message).toContain('[unhealthy]');
    expect(broken.untrusted.join('\n')).toContain('Error: the database is missing');
    expect(await get('/api/version')).toBe('v1');

    setVersion('v3');
    copyFileSync(join(FIXTURE, 'api/run.sh'), join(project, 'api/run.sh'));
    const third = await call('deploy', { folder: project });
    expect(third.isError, JSON.stringify(third)).toBe(false);
    expect(await get('/api/version')).toBe('v3');

    const back = await call('rollback', { app: 'shop' });
    expect(back.isError, JSON.stringify(back)).toBe(false);
    expect(await get('/api/version')).toBe('v1');

    // The container of the server is replaced, as an update does. The app and the token stay.
    await compose(['up', '--detach', '--force-recreate', 'server'], { env });
    await untilHealthy();
    const after = await call('app_status', { app: 'shop' });
    expect(after.message).toMatch(/State: running\nRelease: r4\n/);
    expect(await get('/api/version')).toBe('v1');

    // Only the owner of the server can delete it.
    await admin('app', 'delete', 'shop', '--confirm', 'shop');
    expect((await call('list_apps')).message).toContain('There are no apps yet.');
  },
);
