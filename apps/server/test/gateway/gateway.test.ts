import { createServer } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { containerName } from '../../src/engine/policy.js';
import { CaddyAdminClient } from '../../src/gateway/admin.js';
import type { Route } from '../../src/gateway/config.js';
import { GatewayError } from '../../src/gateway/errors.js';
import { Gateway } from '../../src/gateway/gateway.js';
import { PortAllocator } from '../../src/gateway/ports.js';
import { prepareServer, startServer } from '../../src/start.js';
import { Store } from '../../src/store/store.js';
import { fakeSystem, fakeTimer, logCapture, tempDir, type FakeTimer } from '../helpers.js';
import { FakeCaddy } from './fake-caddy.js';
import { INSTANCE, SETTINGS } from './settings.js';
const SECRET_TEXT = 'text-from-caddy-not-to-repeat';

function route(path: string, app: string, service: string): Route {
  return { path, upstream: { host: containerName(INSTANCE, app, 'r1', service), port: 8080 } };
}

async function expectGatewayError(promise: Promise<unknown>, code: string): Promise<GatewayError> {
  const error = await promise.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(GatewayError);
  expect((error as GatewayError).code).toBe(code);
  return error as GatewayError;
}

interface Setup {
  caddy: FakeCaddy;
  store: Store;
  timer: FakeTimer;
  gateway: Gateway;
  errors: unknown[];
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(): Promise<Setup> {
  const caddy = await FakeCaddy.start();
  const store = Store.open(':memory:');
  const timer = fakeTimer();
  const errors: unknown[] = [];
  const gateway = new Gateway({
    settings: SETTINGS,
    admin: caddy.client(),
    store,
    timer,
    onError: (error) => errors.push(error),
  });
  cleanups.push(
    () => caddy.close(),
    () => store.close(),
    () => gateway.stop(),
  );
  return { caddy, store, timer, gateway, errors };
}

/** Stores a running app with one route, as a deploy would. */
function runningApp(store: Store, timer: FakeTimer, app: string): void {
  const port = new PortAllocator(store, timer).assign(app);
  store.routing.setRoutes(app, [route('/', app, 'web')]);
  expect(port).toBeGreaterThanOrEqual(20000);
}

describe('CaddyAdminClient', () => {
  it('loads a configuration and reads it back', async () => {
    const { caddy, gateway } = await setup();
    const client = caddy.client();

    expect(await client.config()).toBeNull();
    await client.load(gateway.configuration());

    expect(await client.config()).toEqual(gateway.configuration());
  });

  it('reports a rejection with a fixed message, never with what Caddy said', async () => {
    const { caddy, gateway } = await setup();
    caddy.rejection = { status: 400, body: JSON.stringify({ error: `loading: ${SECRET_TEXT}` }) };

    const error = await expectGatewayError(
      caddy.client().load(gateway.configuration()),
      'GATEWAY_REJECTED',
    );

    expect(error.message).toBe('The gateway refused the configuration (HTTP 400).');
  });

  it('reports a missing socket as unreachable', async () => {
    const client = CaddyAdminClient.overSocket(join(tempDir(), 'missing.sock'));

    await expectGatewayError(client.config(), 'GATEWAY_UNREACHABLE');
  });
});

describe('Gateway', () => {
  it('loads every running app at start when Caddy has no configuration', async () => {
    const { caddy, store, timer, gateway } = await setup();
    runningApp(store, timer, 'blog');
    runningApp(store, timer, 'shop');

    await gateway.start();

    expect(caddy.loads).toHaveLength(1);
    const servers = (caddy.config as { apps: { http: { servers: object } } }).apps.http.servers;
    expect(Object.keys(servers)).toEqual(['app-blog', 'app-shop', 'probe']);
  });

  it('loads an empty gateway: the admin socket and the probe listener only', async () => {
    const { caddy, gateway } = await setup();

    await gateway.start();

    expect(caddy.config).toEqual({
      admin: { listen: `unix/${SETTINGS.adminSocket}`, config: { persist: false } },
      apps: { http: { servers: { probe: expect.any(Object) } } },
    });
  });

  it('loads again after Caddy restarted empty, and leaves a running configuration alone', async () => {
    const { caddy, store, timer, gateway } = await setup();
    runningApp(store, timer, 'blog');
    await gateway.start();

    expect(await gateway.ensureLoaded()).toBe(false);
    caddy.config = null;
    const reloaded = caddy.nextLoad();
    timer.advance(10_000);

    expect(await reloaded).toEqual(gateway.configuration());
    expect(caddy.loads).toHaveLength(2);
  });

  it('reports a rejected load at start and tries again at the next check', async () => {
    const { caddy, timer, gateway, errors } = await setup();
    caddy.rejection = { status: 400, body: '{"error":"invalid"}' };

    await gateway.start();

    expect(errors).toEqual([expect.objectContaining({ code: 'GATEWAY_REJECTED' })]);
    caddy.rejection = null;
    const loaded = caddy.nextLoad();
    timer.advance(10_000);
    await loaded;
  });

  it('stores routes only when they are valid, and loads them', async () => {
    const { caddy, store, timer, gateway } = await setup();
    new PortAllocator(store, timer).assign('shop');

    await expectGatewayError(
      gateway.setRoutes('shop', [
        { path: '/{env.KEY}', upstream: route('/', 'shop', 'web').upstream },
      ]),
      'GATEWAY_INVALID_CONFIG',
    );
    expect(store.routing.listRoutedApps()).toEqual([]);
    await expectGatewayError(
      gateway.setRoutes('blog', [route('/', 'blog', 'web')]),
      'GATEWAY_INVALID_CONFIG',
    );

    await gateway.setRoutes('shop', [route('/', 'shop', 'web'), route('/api', 'shop', 'api')]);

    expect(store.routing.listRoutedApps()).toHaveLength(1);
    expect(caddy.config).toEqual(gateway.configuration());
  });

  it('adds and removes probe targets', async () => {
    const { caddy, gateway } = await setup();
    const target = { release: 'r1', service: 'api', upstream: route('/', 'shop', 'api').upstream };

    await gateway.addProbeTarget(target);
    expect(JSON.stringify(caddy.config)).toContain('/probe/r1/api/*');

    await gateway.removeProbeTarget('r1', 'api');
    expect(JSON.stringify(caddy.config)).not.toContain('/probe/r1/api/*');
  });

  it('stops checking and refuses new loads once stopped', async () => {
    const { timer, gateway } = await setup();
    await gateway.start();
    expect(timer.sleeping()).toBe(1);

    await gateway.stop();

    expect(timer.sleeping()).toBe(0);
    await expectGatewayError(gateway.load(), 'GATEWAY_STOPPED');
  });
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe('server start', () => {
  it('loads the gateway from stored state when the server starts', async () => {
    const dataDir = tempDir();
    const caddy = await FakeCaddy.start();
    cleanups.push(() => caddy.close());
    const env = {
      ITS_HOSTED_DATA_DIR: dataDir,
      ITS_HOSTED_GATEWAY_SOCKET: SETTINGS.adminSocket,
      ITS_HOSTED_API_PORT: String(await freePort()),
    };
    const previous = prepareServer(loadConfig(env), { system: fakeSystem });
    runningApp(previous.store, fakeTimer(), 'blog');
    await previous.close();

    const loaded = caddy.nextLoad();
    const result = await startServer({
      env,
      stderr: () => {},
      system: fakeSystem,
      timer: fakeTimer(),
      gatewayAdmin: caddy.client(),
    });
    if (!result.ok) throw new Error('The server did not start.');
    cleanups.push(() => result.server.close());

    expect(JSON.stringify(await loaded)).toContain('app-blog');
  });

  it('logs a failed gateway check by type and code only', async () => {
    const caddy = await FakeCaddy.start();
    cleanups.push(() => caddy.close());
    caddy.rejection = { status: 400, body: JSON.stringify({ error: SECRET_TEXT }) };
    const log = logCapture();
    const config = loadConfig({
      ITS_HOSTED_DATA_DIR: tempDir(),
      ITS_HOSTED_GATEWAY_SOCKET: SETTINGS.adminSocket,
    });
    const server = prepareServer(config, {
      system: fakeSystem,
      timer: fakeTimer(),
      gatewayAdmin: caddy.client(),
      log: true,
      logStream: log.stream,
    });
    cleanups.push(() => server.close());

    await server.gateway?.start();

    expect(log.entries()).toContainEqual(
      expect.objectContaining({
        msg: 'gateway check failed',
        error: { type: 'GatewayError', code: 'GATEWAY_REJECTED' },
      }),
    );
    expect(log.text()).not.toContain(SECRET_TEXT);
  });
});
