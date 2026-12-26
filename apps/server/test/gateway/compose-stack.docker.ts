import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import Docker from 'dockerode';
import type { GatewayAdmin } from '../../src/gateway/admin.js';

// Runs the gateway of deploy/compose.yaml on real Docker, for the `*.docker.test.ts` files that need it. Each test file
// gets a compose project of its own.
const COMPOSE = fileURLToPath(new URL('../../../../deploy/compose.yaml', import.meta.url));
export const PROJECT = `its-hosted-test-${randomBytes(4).toString('hex')}`;
const PRIVATE_PORTS = '20000-20004';
/** The first private port. */
export const APP_PORT = 20000;
export const NODE = 'node:24-alpine';
export const BUSYBOX = 'busybox:1.37';
const HELPER_LABEL = 'its-hosted.test';
export const docker = new Docker();
const run = promisify(execFile);

/** An address of the host other than loopback, as a LAN or Tailscale address would be. */
function hostAddress(): string {
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    if (/^(lo|docker|br-|veth)/.test(name)) continue;
    const entry = entries?.find((address) => address.family === 'IPv4' && !address.internal);
    if (entry !== undefined) return entry.address;
  }
  throw new Error('The Docker tests need a host address other than loopback.');
}

// Private ports are published on a host address that apps can reach, unlike loopback.
export const PRIVATE_BIND = hostAddress();

export function compose(
  args: string[],
  settings: { privatePorts?: string; privateBind?: string; env?: Record<string, string> } = {},
): Promise<{ stdout: string }> {
  return run(
    'docker',
    ['compose', '--env-file', '/dev/null', '-p', PROJECT, '-f', COMPOSE, ...args],
    {
      env: {
        ...process.env,
        ITS_HOSTED_PRIVATE_PORTS: settings.privatePorts ?? PRIVATE_PORTS,
        ITS_HOSTED_PRIVATE_BIND: settings.privateBind ?? PRIVATE_BIND,
        ...settings.env,
      },
      maxBuffer: 16 * 1024 * 1024,
    },
  );
}

/** The id of the gateway container that compose runs now. */
export async function gatewayContainerId(): Promise<string> {
  const [caddy] = await docker.listContainers({
    filters: {
      label: [`com.docker.compose.project=${PROJECT}`, 'com.docker.compose.service=gateway'],
    },
  });
  if (caddy === undefined) throw new Error('The gateway did not start.');
  return caddy.Id;
}

export async function ensureImage(image: string): Promise<void> {
  try {
    await docker.getImage(image).inspect();
  } catch {
    const stream = await docker.pull(image);
    await new Promise<void>((resolve, reject) => {
      docker.modem.followProgress(stream, (error) => (error ? reject(error) : resolve()));
    });
  }
}

/** Runs a Node script in a throwaway container and returns what it printed. */
export async function runHelper(options: {
  script: string;
  args?: string[];
  network: string;
  binds?: string[];
  env?: string[];
}): Promise<string> {
  const container = await docker.createContainer({
    Image: NODE,
    Cmd: ['node', '-e', options.script, ...(options.args ?? [])],
    Env: options.env ?? [],
    Tty: true,
    Labels: { [HELPER_LABEL]: PROJECT },
    HostConfig: { NetworkMode: options.network, Binds: options.binds ?? [] },
  });
  try {
    await container.start();
    await container.wait();
    const output: unknown = await container.logs({ stdout: true, stderr: true });
    // The Docker client parses an answer that happens to be JSON, as most helpers print, instead of returning bytes.
    return Buffer.isBuffer(output) ? output.toString('utf8').trim() : JSON.stringify(output);
  } finally {
    await container.remove({ force: true });
  }
}

/** Calls the admin API through its socket, retrying while Caddy starts. Prints `{ status, body }`. */
const ADMIN_SCRIPT = `
const http = require('node:http');
const [socketPath, method, path] = process.argv.slice(1);
const attempt = (left) => {
  const request = http.request(
    { socketPath, method, path, headers: { host: 'localhost', 'content-type': 'application/json' } },
    (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => (body += chunk));
      response.on('end', () => process.stdout.write(JSON.stringify({ status: response.statusCode, body })));
    },
  );
  request.on('error', (error) => {
    if (left > 0) setTimeout(() => attempt(left - 1), 500);
    else process.stdout.write(JSON.stringify({ status: 0, body: String(error.code) }));
  });
  request.end(process.env.BODY ?? '');
};
attempt(60);
`;

export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** The gateway's admin API, which the tests can only reach from a container with its socket volume. */
export interface HelperAdmin {
  request(method: string, path: string, body?: string): Promise<{ status: number; body: string }>;
  /** The same, as the server uses it. */
  client: GatewayAdmin;
}

export function helperAdmin(adminSocket: string): HelperAdmin {
  const request: HelperAdmin['request'] = async (method, path, body) => {
    const output = await runHelper({
      script: ADMIN_SCRIPT,
      args: [adminSocket, method, path],
      network: 'none',
      binds: [`${PROJECT}_gateway-admin:${dirname(adminSocket)}`],
      env: body === undefined ? [] : [`BODY=${body}`],
    });
    return JSON.parse(output) as { status: number; body: string };
  };
  return {
    request,
    client: {
      load: async (loaded) => {
        const answer = await request('POST', '/load', JSON.stringify(loaded));
        if (answer.status !== 200)
          throw new Error(`The gateway refused the load (${answer.status}).`);
      },
      config: async () => {
        const answer = await request('GET', '/config/');
        if (answer.status !== 200)
          throw new Error(`The gateway did not answer (${answer.status}).`);
        return JSON.parse(answer.body) as unknown;
      },
    },
  };
}
