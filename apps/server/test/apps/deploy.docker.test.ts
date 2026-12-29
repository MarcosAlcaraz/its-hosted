import { copyFileSync, cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AppLogs,
  AppStatus,
  Operation,
  ReleaseFailedResult,
  ReleaseResult,
} from '@its-hosted/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runCli } from '../../src/cli.js';
import { systemTimer } from '../../src/clock.js';
import { loadConfig } from '../../src/config.js';
import { LABELS } from '../../src/engine/labels.js';
import type { ReleaseProber } from '../../src/gateway/gateway.js';
import { Prober } from '../../src/gateway/probe.js';
import { startServer, type PreparedServer } from '../../src/start.js';
import type { ComposeModel } from '../gateway/compose-model.js';
import {
  APP_PORT,
  BUSYBOX,
  compose,
  docker,
  ensureImage,
  freePort,
  gatewayContainerId,
  helperAdmin,
  NODE,
  PRIVATE_BIND,
} from '../gateway/compose-stack.docker.js';
import { addSource } from '../builds/fakes.js';

// Runs only under `pnpm test:docker`, on a disposable engine (see test/docker/guard.ts). The server deploys a front end
// and a back end with real builds, containers and probes, behind the gateway of deploy/compose.yaml. Only the
// gateway's admin API goes through a helper container, because the test runs outside its socket volume.
const FIXTURE = fileURLToPath(new URL('./fixture', import.meta.url));
/** The first build pulls BuildKit, and the broken version uses the whole time limit of its probe. */
const TIMEOUT_MS = 600_000;
const POLL_MS = 250;

describe('a front end and a back end', { timeout: TIMEOUT_MS }, () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'its-hosted-deploy-'));
  let env: Record<string, string>;
  let server: PreparedServer;
  let instanceId: string;
  let token: string;

  async function start(prober?: ReleaseProber): Promise<PreparedServer> {
    const result = await startServer({
      ...(prober === undefined ? {} : { prober }),
      env,
      stderr: (text) => process.stderr.write(text),
      gatewayAdmin: helperAdmin(env['ITS_HOSTED_GATEWAY_SOCKET'] ?? '').client,
    });
    if (!result.ok) throw new Error('The server did not start.');
    return result.server;
  }

  async function cli(...argv: string[]): Promise<string> {
    let stdout = '';
    let stderr = '';
    const code = await runCli(argv, {
      env,
      stdout: (text) => (stdout += text),
      stderr: (text) => (stderr += text),
    });
    expect({ code, stderr }).toMatchObject({ code: 0 });
    return stdout.trim();
  }

  async function api<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const response = await fetch(`http://127.0.0.1:${env['ITS_HOSTED_API_PORT']}/v1${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const answer = (await response.json()) as T;
    expect(response.ok, JSON.stringify(answer)).toBe(true);
    return answer;
  }

  /** Asks for a change and waits until it ended. `meanwhile` runs at each look. */
  async function change(
    action: 'deploy' | 'rollback' | 'stop' | 'start',
    body?: unknown,
    meanwhile: () => Promise<void> = async () => {},
  ): Promise<Operation> {
    let { operation } = await api<{ operation: Operation }>('POST', `/apps/shop/${action}`, body);
    while (operation.status === 'queued' || operation.status === 'running') {
      await meanwhile();
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      ({ operation } = await api<{ operation: Operation }>('GET', `/operations/${operation.id}`));
    }
    return operation;
  }

  /** Stores the fixture as an uploaded source, with another version of the back end. */
  function source(version: string, broken = false): string {
    const { id, path } = addSource(server.store, join(dataDir, 'sources'));
    cpSync(FIXTURE, path, { recursive: true });
    writeFileSync(join(path, 'api', 'version'), `${version}\n`);
    if (broken) copyFileSync(join(FIXTURE, 'run-broken.sh'), join(path, 'api', 'run.sh'));
    return id;
  }

  async function get(path: string): Promise<string> {
    const response = await fetch(`http://${PRIVATE_BIND}:${APP_PORT}${path}`, {
      headers: { connection: 'close' },
      signal: AbortSignal.timeout(5_000),
    });
    expect(response.status).toBe(200);
    return (await response.text()).trim();
  }

  /** The running containers of a service of the app. */
  async function running(service: string) {
    const labels = { instance: instanceId, app: 'shop', service };
    return docker.listContainers({
      filters: {
        label: Object.entries(labels).map(
          ([key, value]) => `${LABELS[key as keyof typeof labels]}=${value}`,
        ),
      },
    });
  }

  async function until(done: () => boolean): Promise<void> {
    const end = Date.now() + 120_000;
    while (!done()) {
      if (Date.now() > end) throw new Error('Gave up waiting.');
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
  }

  /** The releases that have containers and networks in Docker, and the networks the gateway joined. */
  async function present(): Promise<{ containers: string[]; networks: string[]; joined: number }> {
    const filters = { label: [`${LABELS.instance}=${instanceId}`, `${LABELS.app}=shop`] };
    const containers = await docker.listContainers({ all: true, filters });
    const networks = await docker.listNetworks({ filters });
    const caddy = await docker.getContainer(await gatewayContainerId()).inspect();
    const release = (labels: Record<string, string> | undefined): string =>
      labels?.[LABELS.release] ?? '';
    return {
      containers: containers.map(({ Labels }) => release(Labels)).sort(),
      networks: networks.map(({ Labels }) => release(Labels)).sort(),
      // Besides `edge` and `control`.
      joined: Object.keys(caddy.NetworkSettings.Networks).length - 2,
    };
  }

  beforeAll(async () => {
    await Promise.all([ensureImage(NODE), ensureImage(BUSYBOX)]);
    const model = JSON.parse(
      (await compose(['config', '--format', 'json'])).stdout,
    ) as ComposeModel;
    env = {
      ...(model.services['server']?.environment as Record<string, string>),
      ITS_HOSTED_API_HOST: '127.0.0.1',
      ITS_HOSTED_API_PORT: String(await freePort()),
      ITS_HOSTED_DATA_DIR: dataDir,
      // This server runs on the host, without an address on control, so it has no panel.
      ITS_HOSTED_SERVER_CONTROL_ADDRESS: '',
      ITS_HOSTED_BUILD_MIN_FREE_DISK_MIB: '512',
      ITS_HOSTED_BUILD_MEMORY_MIB: '1024',
    };
    await compose(['up', '--detach', 'gateway']);
    token = await cli('token', 'create', '--name', 'agent', '--scope', 'deploy');
    server = await start();
    instanceId = server.store.installation.instanceId();
  }, TIMEOUT_MS);

  afterAll(async () => {
    await server?.close();
    const filters = { label: [`${LABELS.instance}=${instanceId}`] };
    // The containers of the app and BuildKit's, with its state volume.
    for (const { Id } of await docker.listContainers({ all: true, filters })) {
      await docker.getContainer(Id).remove({ force: true, v: true });
    }
    await compose(['down', '--volumes', '--timeout', '1']);
    for (const { Id } of await docker.listNetworks({ filters })) {
      await docker.getNetwork(Id).remove();
    }
    for (const { Id } of await docker.listImages({ filters })) {
      await docker.getImage(Id).remove({ force: true });
    }
    rmSync(dataDir, { recursive: true, force: true });
  }, TIMEOUT_MS);

  it('is deployed, survives a broken version, and is rolled back, stopped, started, recovered and deleted', async () => {
    const address = `http://${PRIVATE_BIND}:${APP_PORT}/`;

    const first = await change('deploy', { sourceId: source('v1') });
    expect(first, JSON.stringify(first)).toMatchObject({ status: 'succeeded' });
    expect(first.result as ReleaseResult).toMatchObject({ release: 'r1', address });
    expect(await get('/')).toBe('front end');
    expect(await get('/api/version')).toBe('v1');

    // A broken version: the address serves the previous release all the time.
    const answers = new Set<string>();
    const broken = await change('deploy', { sourceId: source('v2', true) }, async () => {
      answers.add(await get('/api/version'));
    });
    expect(broken).toMatchObject({ status: 'failed', error: { code: 'unhealthy' } });
    const { failure } = broken.result as ReleaseFailedResult;
    expect(failure.service).toBe('api');
    expect(failure.reason).not.toBe('');
    // Both output streams of the container.
    expect([...failure.lines].sort()).toEqual(['Error: the database is missing', 'starting v2']);
    expect([...answers]).toEqual(['v1']);
    expect(await present()).toEqual({ containers: ['r1', 'r1'], networks: ['r1'], joined: 1 });

    // A good version replaces it, and no request fails during the switch.
    const seen: string[] = [];
    const third = await change('deploy', { sourceId: source('v3') }, async () => {
      seen.push(await get('/api/version'));
    });
    expect(third, JSON.stringify(third)).toMatchObject({ status: 'succeeded' });
    expect(new Set(seen).size).toBeLessThanOrEqual(2);
    expect(seen).toEqual([...seen].sort());
    expect(await get('/api/version')).toBe('v3');
    expect(await present()).toEqual({ containers: ['r3', 'r3'], networks: ['r3'], joined: 1 });

    const back = await change('rollback', {});
    expect(back, JSON.stringify(back)).toMatchObject({ status: 'succeeded' });
    expect(back.result as ReleaseResult).toMatchObject({ release: 'r4', address });
    expect(await get('/api/version')).toBe('v1');

    const { logs } = await api<{ logs: AppLogs }>('GET', '/apps/shop/logs?service=api&lines=2');
    expect([...(logs.services[0]?.lines ?? [])].sort()).toEqual(['ready on 8080', 'starting v1']);

    // Stopped, it stays stopped after a restart of the server.
    expect(await change('stop')).toMatchObject({ status: 'succeeded' });
    await expect(get('/')).rejects.toThrow();
    await server.close();
    server = await start();
    const { app } = await api<{ app: AppStatus }>('GET', '/apps/shop');
    expect(app).toMatchObject({ state: 'stopped', address, release: 'r4' });
    expect(app.services.map(({ state }) => state)).toEqual(['exited', 'exited']);
    const started = await change('start');
    expect(started, JSON.stringify(started)).toMatchObject({ status: 'succeeded' });
    expect(await get('/api/version')).toBe('v1');

    // While the server is down, somebody gives a stopped container of the live release more memory than it has reserved.
    await server.close();
    const [stopped] = await running('api');
    if (stopped === undefined) throw new Error('The back end does not run.');
    await docker.getContainer(stopped.Id).stop({ t: 1 });
    const changed = 256 * 1024 * 1024;
    await docker.getContainer(stopped.Id).update({ Memory: changed, MemorySwap: changed });
    // The checks of the server then wait, and fail. After that they are the real ones.
    const gateway = loadConfig(env).gateway;
    if (gateway === null) throw new Error('No gateway is configured.');
    const real = new Prober({ settings: gateway, timer: systemTimer });
    const gate = Promise.withResolvers<void>();
    const checks: string[] = [];
    server = await start({
      running: (check, signal) => real.running(check, signal),
      http: async (check, signal) => {
        checks.push(check.service);
        if (checks.length > 2) return real.http(check, signal);
        await gate.promise;
        const last = { kind: 'status', status: 503 } as const;
        return { healthy: false, service: check.service, elapsedMs: 0, last, message: 'Refused.' };
      },
    });
    await until(() => checks.length === 2);
    // The new containers run with the limits of the release and Caddy has joined their network, but nobody gets there.
    const [again] = await running('api');
    expect(again?.Id).not.toBe(stopped.Id);
    const { HostConfig } = await docker.getContainer(again?.Id ?? '').inspect();
    expect(HostConfig.Memory).toBe(64 * 1024 * 1024);
    expect(await present()).toEqual({ containers: ['r4', 'r4'], networks: ['r4'], joined: 1 });
    const unreachable = async (): Promise<void> => {
      for (let look = 0; look < 8; look++) {
        await expect(get('/api/version')).rejects.toThrow();
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }
    };
    await unreachable();
    gate.resolve();
    await unreachable();
    // The server tries again on its own.
    await until(() => server.store.apps.live('shop')?.checked === true);
    expect(checks).toHaveLength(4);
    expect(await get('/api/version')).toBe('v1');

    await cli('app', 'delete', 'shop', '--confirm', 'shop');
    expect(await present()).toEqual({ containers: [], networks: [], joined: 0 });
    const images = await docker.listImages({
      filters: { label: [`${LABELS.instance}=${instanceId}`, `${LABELS.app}=shop`] },
    });
    expect(images).toEqual([]);
    await expect(get('/')).rejects.toThrow();
  });
});
