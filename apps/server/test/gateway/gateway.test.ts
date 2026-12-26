import { createServer } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import type { DockerClient } from '../../src/engine/docker.js';
import { FakeContainerEngine, FakeDockerHost } from '../../src/engine/fake.js';
import { ownLabels } from '../../src/engine/labels.js';
import { networkName, serviceAlias } from '../../src/engine/policy.js';
import { CaddyAdminClient } from '../../src/gateway/admin.js';
import type { ProbeTarget, Route, Upstream, UpstreamNetwork } from '../../src/gateway/config.js';
import { GatewayError } from '../../src/gateway/errors.js';
import {
  DEFAULT_RESTORE_TIMEOUT_MS,
  Gateway,
  engineNetworks,
  type GatewayNetworks,
  type ReleaseProber,
} from '../../src/gateway/gateway.js';
import { PortAllocator } from '../../src/gateway/ports.js';
import {
  Prober,
  type HttpCheck,
  type ProbeResult,
  type RunningCheck,
} from '../../src/gateway/probe.js';
import { STOP_TIMEOUT_MS, prepareServer, startServer } from '../../src/start.js';
import { Store } from '../../src/store/store.js';
import { fakeSystem, fakeTimer, logCapture, tempDir, type FakeTimer } from '../helpers.js';
import { FakeCaddy } from './fake-caddy.js';
import { INSTANCE, NETWORK, SETTINGS } from './settings.js';
const SECRET_TEXT = 'text-from-caddy-not-to-repeat';

/** The network of release r2. */
const NETWORK_R2 = 'b'.repeat(64);

function upstream(service: string, release = 'r1'): Upstream {
  return { release, service, port: 8080, network: release === 'r1' ? NETWORK : NETWORK_R2 };
}

function route(path: string, service: string, release = 'r1'): Route {
  return { path, upstream: upstream(service, release) };
}

/** The alias Caddy dials for a service of an app in this installation. */
function alias(app: string, service: string, release = 'r1'): string {
  return serviceAlias(INSTANCE, app, release, service);
}

/** The listener of one app in a loaded configuration. */
function appServer(config: unknown, app: string): unknown {
  return (config as { apps: { http: { servers: Record<string, unknown> } } }).apps.http.servers[
    `app-${app}`
  ];
}

/**
 * Stands for the prober. Every check passes unless its service is in `failing`; `onCheck` runs when a check starts,
 * with Caddy's running configuration at that moment, and `hang` makes checks wait until they are cancelled.
 */
class FakeProber implements ReleaseProber {
  readonly checks: string[] = [];
  readonly failing = new Set<string>();
  onCheck: (() => void) | null = null;
  hang = false;

  async http(check: HttpCheck, signal?: AbortSignal): Promise<ProbeResult> {
    this.checks.push(`http ${check.release}/${check.service}${check.health ?? ''}`);
    return this.#result(check.service, signal);
  }

  async running(check: RunningCheck, signal?: AbortSignal): Promise<ProbeResult> {
    this.checks.push(`running ${check.service}`);
    return this.#result(check.service, signal);
  }

  async #result(service: string, signal?: AbortSignal): Promise<ProbeResult> {
    this.onCheck?.();
    if (this.hang) {
      await new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    }
    return this.failing.has(service)
      ? {
          healthy: false,
          service,
          elapsedMs: 0,
          last: { kind: 'status', status: 503 },
          message: 'The service did not become healthy.',
        }
      : { healthy: true, service, elapsedMs: 0 };
  }
}

/** Stands for Caddy's release networks. `recreate` drops them, as recreating Caddy's container does. */
class FakeNetworks implements GatewayNetworks {
  readonly joined = new Set<string>();
  readonly calls: string[][] = [];
  /** How many loads Caddy had received at each call. */
  readonly loadsBefore: number[] = [];
  failure: unknown = null;
  /** Networks that cannot be joined, as after they were removed. The others are still joined. */
  readonly missing = new Set<string>();

  constructor(private readonly loads: () => number) {}

  async attach(networks: readonly UpstreamNetwork[]): Promise<void> {
    const networkIds = networks.map((network) => network.id);
    this.calls.push(networkIds);
    this.loadsBefore.push(this.loads());
    if (this.failure !== null) throw this.failure;
    for (const id of networkIds) if (!this.missing.has(id)) this.joined.add(id);
    if (networkIds.some((id) => this.missing.has(id))) {
      throw new GatewayError('GATEWAY_NO_NETWORKS', 'A network is missing.');
    }
  }

  recreate(): void {
    this.joined.clear();
  }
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
  networks: FakeNetworks;
  caddy: FakeCaddy;
  store: Store;
  timer: FakeTimer;
  gateway: Gateway;
  prober: FakeProber;
  errors: unknown[];
}

interface SetupOptions {
  /** Replaces the fake prober. */
  prober?: (timer: FakeTimer) => ReleaseProber;
  /** Replaces the fake networks. */
  networks?: GatewayNetworks;
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(options: SetupOptions = {}): Promise<Setup> {
  const caddy = await FakeCaddy.start();
  const store = Store.open(':memory:');
  const timer = fakeTimer();
  const errors: unknown[] = [];
  const networks = new FakeNetworks(() => caddy.loads.length);
  const prober = new FakeProber();
  const gateway = new Gateway({
    settings: SETTINGS,
    instanceId: INSTANCE,
    admin: caddy.client(),
    networks: options.networks ?? networks,
    store,
    timer,
    prober: options.prober?.(timer) ?? prober,
    onError: (error) => errors.push(error),
  });
  cleanups.push(
    () => caddy.close(),
    () => store.close(),
    () => gateway.stop(),
  );
  return { networks, caddy, store, timer, gateway, prober, errors };
}

/** Stores a running app with one route, as an earlier activation would have. */
function runningApp(store: Store, timer: FakeTimer, app: string, release = 'r1'): void {
  const port = new PortAllocator(store, timer).assign(app);
  store.routing.setRoutes(app, [route('/', 'web', release)]);
  expect(port).toBeGreaterThanOrEqual(20000);
}

/** Activates routes whose checks all pass. */
async function activate(gateway: Gateway, app: string, routes: Route[]): Promise<void> {
  const result = await gateway.activate(app, { routes });
  expect(result.activated).toBe(true);
}

/** Lets probes run, moving the fake time forward whenever they wait. */
async function drive<T>(timer: FakeTimer, promise: Promise<T>, stepMs = 500): Promise<T> {
  let settled = false;
  void promise.finally(() => (settled = true)).catch(() => {});
  for (let guard = 0; guard < 10_000; guard++) {
    await new Promise((resolve) => setImmediate(resolve));
    if (settled) return promise;
    timer.advance(stepMs);
  }
  throw new Error('The activation never ended.');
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
      logging: expect.any(Object),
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

  it('joins the release networks again after Caddy was recreated, before it loads the routes', async () => {
    const { networks, caddy, store, timer, gateway } = await setup();
    runningApp(store, timer, 'blog');
    await gateway.addProbeTarget({ app: 'blog', upstream: upstream('api', 'r2') });
    await gateway.start();
    expect([...networks.joined].sort()).toEqual([NETWORK, NETWORK_R2]);

    // A new Caddy container: empty, and only on edge and control.
    networks.recreate();
    caddy.config = null;
    const reloaded = caddy.nextLoad();
    timer.advance(10_000);
    await reloaded;

    // The networks were joined again before Caddy received the configuration that needs them.
    expect(networks.calls.at(-1)?.sort()).toEqual([NETWORK, NETWORK_R2]);
    expect(networks.loadsBefore.at(-1)).toBe(caddy.loads.length - 1);
    expect([...networks.joined].sort()).toEqual([NETWORK, NETWORK_R2]);
    expect(caddy.config).toEqual(gateway.configuration());
  });

  it('still loads the other routes when a network cannot be joined, and reports the failure', async () => {
    const { networks, caddy, store, timer, gateway } = await setup();
    runningApp(store, timer, 'blog');
    networks.failure = new GatewayError('GATEWAY_NO_NETWORKS', 'No networks.');

    await expectGatewayError(gateway.ensureLoaded(), 'GATEWAY_NO_NETWORKS');

    expect(caddy.config).toEqual(gateway.configuration());
  });

  describe('after Caddy was recreated, before the next check', () => {
    const r2Target = { app: 'shop', upstream: upstream('api', 'r2') };
    const changes: Record<string, (gateway: Gateway) => Promise<unknown>> = {
      'routes of another app': (gateway) => gateway.setRoutes('shop', []),
      'a release activated for another app': (gateway) =>
        activate(gateway, 'shop', [route('/', 'worker', 'r2')]),
      'a new probe target': (gateway) =>
        gateway.addProbeTarget({ app: 'shop', upstream: upstream('worker', 'r2') }),
      'a removed probe target': (gateway) => gateway.removeProbeTarget(r2Target),
      'a deleted app': (gateway) => gateway.releaseApp('shop'),
      'a load': (gateway) => gateway.load(),
    };

    for (const [name, change] of Object.entries(changes)) {
      it(`keeps a running app reachable through ${name}`, async () => {
        const { networks, caddy, store, timer, gateway } = await setup();
        runningApp(store, timer, 'blog');
        runningApp(store, timer, 'shop', 'r2');
        await gateway.addProbeTarget(r2Target);
        await gateway.start();

        // A new Caddy container: empty, and only on edge and control. The next check is 10 seconds away.
        networks.recreate();
        caddy.config = null;
        await change(gateway);

        // blog's release network was joined before Caddy received the configuration that routes to it.
        expect(JSON.stringify(caddy.config)).toContain('app-blog');
        expect(networks.joined.has(NETWORK)).toBe(true);
        const joinedBlog = networks.calls.findLastIndex((ids) => ids.includes(NETWORK));
        expect(networks.loadsBefore[joinedBlog]).toBe(caddy.loads.length - 1);
        expect(caddy.config).toEqual(gateway.configuration());
      });
    }
  });

  it("makes a change even when another app's network cannot be joined, and reports that failure", async () => {
    const { networks, caddy, store, timer, gateway, errors } = await setup();
    runningApp(store, timer, 'blog');
    new PortAllocator(store, timer).assign('shop');
    networks.missing.add(NETWORK);

    await activate(gateway, 'shop', [route('/', 'web', 'r2')]);

    expect(store.routing.listRoutedApps().map((app) => app.app)).toEqual(['blog', 'shop']);
    expect(caddy.config).toEqual(gateway.configuration());
    expect(networks.joined.has(NETWORK_R2)).toBe(true);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors).toEqual(
      errors.map(() => expect.objectContaining({ code: 'GATEWAY_NO_NETWORKS' })),
    );
  });

  it('stores no route whose release network cannot be joined, and loads nothing', async () => {
    const { networks, caddy, store, timer, gateway } = await setup();
    new PortAllocator(store, timer).assign('shop');
    networks.failure = new GatewayError('GATEWAY_NO_NETWORKS', 'No networks.');

    await expectGatewayError(
      gateway.activate('shop', { routes: [route('/', 'web')] }),
      'GATEWAY_NO_NETWORKS',
    );
    await expectGatewayError(
      gateway.addProbeTarget({ app: 'shop', upstream: upstream('web') }),
      'GATEWAY_NO_NETWORKS',
    );

    expect(caddy.loads).toEqual([]);
    expect(gateway.state()).toEqual({ apps: [], probes: [] });
  });

  it('gives out copies of its state: changing them changes nothing it loads', async () => {
    const { caddy, gateway } = await setup();
    const target = { app: 'shop', upstream: upstream('api') };
    await gateway.addProbeTarget(target);
    const committed = gateway.configuration();

    const [snapshot] = gateway.state().probes;
    if (snapshot === undefined) throw new Error('No probe target.');
    snapshot.upstream.release = 'r9';
    snapshot.upstream.port = 1;
    target.upstream.port = 2;
    caddy.config = null;
    await gateway.ensureLoaded();

    expect(gateway.state().probes).toEqual([
      { ...target, upstream: { ...target.upstream, port: 8080 } },
    ]);
    expect(caddy.config).toEqual(committed);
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
    const { caddy, store, timer, gateway, prober } = await setup();
    new PortAllocator(store, timer).assign('shop');

    await expectGatewayError(
      gateway.activate('shop', { routes: [{ path: '/{env.KEY}', upstream: upstream('web') }] }),
      'GATEWAY_INVALID_CONFIG',
    );
    await expectGatewayError(
      gateway.activate('shop', { routes: [route('/', 'web')], health: { web: '/{env.KEY}' } }),
      'GATEWAY_INVALID_CONFIG',
    );
    await expectGatewayError(
      gateway.activate('blog', { routes: [route('/', 'web')] }),
      'GATEWAY_INVALID_CONFIG',
    );
    // Refused before anything was probed or loaded.
    expect(prober.checks).toEqual([]);
    expect(caddy.loads).toEqual([]);
    expect(store.routing.listRoutedApps()).toEqual([]);

    await activate(gateway, 'shop', [route('/', 'web'), route('/api', 'api')]);

    expect(store.routing.listRoutedApps()).toHaveLength(1);
    expect(caddy.config).toEqual(gateway.configuration());
  });

  describe('activation', () => {
    it("gives an app's traffic to a release only after its services passed their probes through the gateway", async () => {
      const { caddy, store, timer, gateway, prober } = await setup();
      runningApp(store, timer, 'shop');
      await gateway.load();
      const before = appServer(caddy.config, 'shop');
      let seen: unknown = null;
      prober.onCheck = () => (seen ??= caddy.config);
      const worker: RunningCheck = {
        service: 'worker',
        inspect: async () => ({ state: 'running', exitCode: null, restartCount: 0 }),
      };

      const result = await gateway.activate('shop', {
        routes: [route('/', 'web', 'r2'), route('/api', 'api', 'r2'), route('/v1', 'api', 'r2')],
        health: { api: '/healthz' },
        running: [worker],
      });

      expect(result.activated).toBe(true);
      expect(result.results.map((check) => check.service)).toEqual(['web', 'api', 'worker']);
      expect(prober.checks).toEqual(['http r2/web', 'http r2/api/healthz', 'running worker']);
      // While the services were probed, the probe listener reached them and the app still served r1.
      expect(JSON.stringify(seen)).toContain('/probe/r2/web/*');
      expect(JSON.stringify(seen)).toContain('/probe/r2/api/*');
      expect(appServer(seen, 'shop')).toEqual(before);
      // Now the app serves r2, and the probe targets are gone.
      expect(
        store.routing.listRoutedApps()[0]?.routes.map((entry) => entry.upstream.release),
      ).toEqual(['r2', 'r2', 'r2']);
      expect(gateway.state().probes).toEqual([]);
      expect(caddy.config).toEqual(gateway.configuration());
    });

    it('keeps the previous release when a check fails', async () => {
      const { caddy, store, timer, gateway, prober } = await setup();
      runningApp(store, timer, 'shop');
      await gateway.load();
      const active = caddy.config;
      const stored = store.routing.listRoutedApps();
      prober.failing.add('worker');

      const result = await gateway.activate('shop', {
        routes: [route('/', 'web', 'r2')],
        running: [
          {
            service: 'worker',
            inspect: async () => ({ state: 'exited', exitCode: 1, restartCount: 0 }),
          },
        ],
      });

      expect(result.activated).toBe(false);
      expect(result.results.map((check) => check.healthy)).toEqual([true, false]);
      expect(store.routing.listRoutedApps()).toEqual(stored);
      expect(gateway.state().probes).toEqual([]);
      expect(caddy.config).toEqual(active);
      expect(JSON.stringify(caddy.loads)).not.toContain(
        `"dial":"${alias('shop', 'web', 'r2')}:8080"}]}],"terminal":true}]`,
      );
    });

    it('keeps the previous release when a probe times out through the gateway', async () => {
      // A probe request that never settles: the real prober gives up at its limit.
      const { caddy, store, timer, gateway } = await setup({
        prober: (fake) =>
          new Prober({
            settings: SETTINGS,
            timer: fake,
            get: () => new Promise(() => {}),
            limitMs: 12_000,
            attemptTimeoutMs: 5_000,
          }),
      });
      runningApp(store, timer, 'shop');
      await gateway.load();
      const active = caddy.config;
      const stored = store.routing.listRoutedApps();

      const result = await drive(
        timer,
        gateway.activate('shop', { routes: [route('/', 'web', 'r2')] }),
      );

      expect(result.activated).toBe(false);
      expect(result.results).toEqual([
        expect.objectContaining({ healthy: false, last: { kind: 'connection', error: 'timeout' } }),
      ]);
      expect(store.routing.listRoutedApps()).toEqual(stored);
      expect(gateway.state().probes).toEqual([]);
      expect(caddy.config).toEqual(active);
    });

    it('refuses a route to a service the app does not serve unless it passed its probe', async () => {
      const { caddy, store, timer, gateway } = await setup();
      runningApp(store, timer, 'shop');
      await gateway.load();
      const loads = caddy.loads.length;

      const error = await expectGatewayError(
        gateway.setRoutes('shop', [route('/', 'web', 'r2')]),
        'GATEWAY_NOT_PROBED',
      );

      expect(error.message).not.toContain('r2');
      expect(caddy.loads).toHaveLength(loads);
      expect(store.routing.listRoutedApps()[0]?.routes).toEqual([route('/', 'web')]);
      // Routes to the services it already serves, and stopping its traffic, need no probe.
      await gateway.setRoutes('shop', [route('/', 'web'), route('/docs', 'web')]);
      await gateway.setRoutes('shop', []);
      expect(store.routing.listRoutedApps()).toEqual([]);
    });

    it('stops its probes when the gateway stops, and keeps the previous release', async () => {
      const { store, timer, gateway, prober } = await setup();
      runningApp(store, timer, 'shop');
      const stored = store.routing.listRoutedApps();
      prober.hang = true;
      const started = new Promise<void>((resolve) => (prober.onCheck = resolve));

      const activation = gateway.activate('shop', { routes: [route('/', 'web', 'r2')] });
      await started;
      await gateway.stop();

      await expectGatewayError(activation, 'GATEWAY_STOPPED');
      expect(store.routing.listRoutedApps()).toEqual(stored);
    });
  });

  it('keeps the stored routes and the running release when Caddy refuses a change, until a change succeeds', async () => {
    const { caddy, store, timer, gateway, prober } = await setup();
    runningApp(store, timer, 'shop');
    await gateway.load();
    const r1 = store.routing.listRoutedApps();
    const active = appServer(caddy.config, 'shop');
    const r2 = [route('/', 'web', 'r2')];

    // Caddy refuses the switch once the release passed its probes.
    prober.onCheck = () => (caddy.rejection = { status: 400, body: '{"error":"invalid"}' });
    await expectGatewayError(gateway.activate('shop', { routes: r2 }), 'GATEWAY_REJECTED');

    expect(store.routing.listRoutedApps()).toEqual(r1);
    expect(appServer(caddy.config, 'shop')).toEqual(active);
    // The background check, and a restart, build from the stored routes: they keep r1 running.
    caddy.rejection = null;
    prober.onCheck = null;
    await gateway.ensureLoaded();
    expect(appServer(caddy.config, 'shop')).toEqual(active);

    await activate(gateway, 'shop', r2);

    expect(store.routing.listRoutedApps()).toEqual([{ app: 'shop', port: 20000, routes: r2 }]);
    expect(caddy.config).toEqual(gateway.configuration());
    expect(JSON.stringify(appServer(caddy.config, 'shop'))).toContain(alias('shop', 'web', 'r2'));
  });

  it('loads the running release again at once when Caddy applied a change but its answer was lost', async () => {
    const { caddy, store, timer, gateway, prober } = await setup();
    runningApp(store, timer, 'shop');
    await gateway.load();
    const r1 = store.routing.listRoutedApps();
    const active = appServer(caddy.config, 'shop');
    prober.onCheck = () => (caddy.dropAnswers = 1);

    await expectGatewayError(
      gateway.activate('shop', { routes: [route('/', 'web', 'r2')] }),
      'GATEWAY_UNREACHABLE',
    );

    // Caddy ran r2 when the change failed, and r1 again before the failure was reported.
    const switched = caddy.loads.findIndex((load) =>
      JSON.stringify(appServer(load, 'shop')).includes(alias('shop', 'web', 'r2')),
    );
    expect(switched).toBeGreaterThan(0);
    expect(appServer(caddy.loads[switched + 1], 'shop')).toEqual(active);
    expect(appServer(caddy.config, 'shop')).toEqual(active);
    expect(store.routing.listRoutedApps()).toEqual(r1);
  });

  it('stops within its restoration deadline when Caddy stalls while the server stops', async () => {
    const { caddy, store, timer, gateway } = await setup();
    runningApp(store, timer, 'shop');
    await gateway.load();
    // The change and the restoration after it: Caddy answers neither.
    caddy.stallLoads = 2;
    const change = caddy.nextStall();

    const released = gateway.releaseApp('shop');
    await change;
    const restoring = caddy.nextStall();
    let stopped = false;
    const stopping = gateway.stop().then(() => (stopped = true));
    await restoring;
    await new Promise((resolve) => setImmediate(resolve));
    expect(stopped).toBe(false);
    timer.advance(DEFAULT_RESTORE_TIMEOUT_MS);
    await stopping;

    await expectGatewayError(released, 'GATEWAY_STOPPED');
    expect(store.routing.portOf('shop')).toBe(20000);
    expect(timer.sleeping()).toBe(0);
    expect(DEFAULT_RESTORE_TIMEOUT_MS).toBeLessThan(STOP_TIMEOUT_MS);
  });

  it('frees a port only once Caddy removed the app, so the next app to get it never reaches the old one', async () => {
    const { caddy, store, timer, gateway } = await setup();
    const ports = new PortAllocator(store, timer, { first: 20000, last: 20000 });
    ports.assign('blog');
    await activate(gateway, 'blog', [route('/', 'web')]);

    const released = gateway.releaseApp('blog');
    // Caddy has not answered yet: the port still belongs to the deleted app.
    expect(() => ports.assign('wiki')).toThrow(expect.objectContaining({ code: 'no_free_port' }));
    expect(await released).toBe(true);

    expect(JSON.stringify(caddy.config)).not.toContain(`${SETTINGS.edgeAddress}:20000`);
    expect(caddy.config).toEqual(gateway.configuration());
    expect(ports.assign('wiki')).toBe(20000);
    expect(store.routing.listRoutedApps()).toEqual([]);
    expect(await gateway.releaseApp('blog')).toBe(false);
  });

  it('keeps the port and routes of an app when Caddy refuses to remove it', async () => {
    const { caddy, store, timer, gateway } = await setup();
    const ports = new PortAllocator(store, timer, { first: 20000, last: 20000 });
    ports.assign('blog');
    const routes = [route('/', 'web')];
    await activate(gateway, 'blog', routes);
    const active = caddy.config;
    caddy.rejection = { status: 400, body: '{"error":"invalid"}' };

    await expectGatewayError(gateway.releaseApp('blog'), 'GATEWAY_REJECTED');

    expect(caddy.config).toEqual(active);
    expect(store.routing.listRoutedApps()).toEqual([{ app: 'blog', port: 20000, routes }]);
    expect(() => ports.assign('wiki')).toThrow(expect.objectContaining({ code: 'no_free_port' }));
  });

  it('refuses an app without a port without naming it', async () => {
    const { gateway } = await setup();
    const app = 'token-sk-live-4242';

    const error = await expectGatewayError(
      gateway.setRoutes(app, [route('/', 'web')]),
      'GATEWAY_INVALID_CONFIG',
    );

    expect(error.message).not.toContain(app);
  });

  it('adds and removes probe targets', async () => {
    const { caddy, gateway } = await setup();
    const target = { app: 'shop', upstream: upstream('api') };

    await gateway.addProbeTarget(target);
    expect(JSON.stringify(caddy.config)).toContain('/probe/r1/api/*');

    await gateway.removeProbeTarget(target);
    expect(JSON.stringify(caddy.config)).not.toContain('/probe/r1/api/*');
  });

  it('refuses a probe target whose release and service another app already uses', async () => {
    const { caddy, gateway } = await setup();
    const shop = { app: 'shop', upstream: upstream('api') };
    const blog = { app: 'blog', upstream: upstream('api') };
    await gateway.addProbeTarget(shop);
    const loads = caddy.loads.length;

    const error = await expectGatewayError(gateway.addProbeTarget(blog), 'GATEWAY_INVALID_CONFIG');
    await gateway.removeProbeTarget(blog);

    expect(error.message).not.toContain('r1');
    expect(caddy.loads).toHaveLength(loads);
    expect(gateway.state().probes).toEqual([shop]);
    expect(JSON.stringify(caddy.config)).toContain(alias('shop', 'api'));
    expect(JSON.stringify(caddy.config)).not.toContain(alias('blog', 'api'));
  });

  it('keeps a probe target out until Caddy has loaded it', async () => {
    const { caddy, gateway } = await setup();
    const target = { app: 'shop', upstream: upstream('api') };
    caddy.rejection = { status: 400, body: '{"error":"invalid"}' };

    await expectGatewayError(gateway.addProbeTarget(target), 'GATEWAY_REJECTED');

    expect(gateway.state().probes).toEqual([]);
  });

  describe('release networks of another scope', () => {
    const GATEWAY = {
      container: 'its-hosted-gateway-1',
      addresses: [SETTINGS.edgeAddress, SETTINGS.controlAddress],
    };

    /** A Docker host with Caddy's container and the release networks of two apps and of another installation. */
    async function scoped() {
      const host = new FakeDockerHost();
      host.addContainer({ name: GATEWAY.container, addresses: [...GATEWAY.addresses] });
      const engine = new FakeContainerEngine({ instanceId: INSTANCE, host });
      const other = new FakeContainerEngine({ instanceId: 'fedcba9876543210', host });
      const ids = {
        shopR1: (await engine.createNetwork({ app: 'shop', release: 'r1' })).id,
        shopR2: (await engine.createNetwork({ app: 'shop', release: 'r2' })).id,
        blogR1: (await engine.createNetwork({ app: 'blog', release: 'r1' })).id,
        otherShopR1: (await other.createNetwork({ app: 'shop', release: 'r1' })).id,
      };
      const context = await setup({ networks: engineNetworks(engine, GATEWAY) });
      return { ...context, host, ids };
    }

    const target = (
      app: string,
      release: string,
      network: string,
      service = 'web',
    ): ProbeTarget => ({
      app,
      upstream: { release, service, port: 8080, network },
    });

    it("joins only the release network of the upstream's own app, release and installation", async () => {
      const { caddy, store, timer, gateway, host, ids } = await scoped();
      // blog's network is joined already: being joined does not make it shop's.
      await gateway.addProbeTarget(target('blog', 'r1', ids.blogR1, 'docs'));
      new PortAllocator(store, timer).assign('shop');
      const loads = caddy.loads.length;

      const mismatched: Record<string, ProbeTarget> = {
        app: target('shop', 'r1', ids.blogR1),
        release: target('shop', 'r2', ids.shopR1),
        installation: target('shop', 'r1', ids.otherShopR1),
      };
      for (const wrong of Object.values(mismatched)) {
        await expect(gateway.addProbeTarget(wrong)).rejects.toMatchObject({ code: 'not_owned' });
        await expect(
          gateway.activate(wrong.app, { routes: [{ path: '/', upstream: wrong.upstream }] }),
        ).rejects.toMatchObject({
          code: 'not_owned',
        });
      }

      expect(caddy.loads).toHaveLength(loads);
      expect(store.routing.listRoutedApps()).toEqual([]);
      expect(gateway.state().probes).toEqual([target('blog', 'r1', ids.blogR1, 'docs')]);
      expect(host.joinedNetworks(GATEWAY.container)).toEqual([ids.blogR1]);
      await activate(gateway, 'shop', [
        { path: '/', upstream: target('shop', 'r1', ids.shopR1).upstream },
      ]);
      expect(host.joinedNetworks(GATEWAY.container).sort()).toEqual(
        [ids.blogR1, ids.shopR1].sort(),
      );
    });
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

  it('joins the gateway container to the networks of the stored routes through Docker with the stored instance id', async () => {
    const dataDir = tempDir();
    const caddy = await FakeCaddy.start();
    cleanups.push(() => caddy.close());
    const env = {
      ITS_HOSTED_DATA_DIR: dataDir,
      ITS_HOSTED_GATEWAY_SOCKET: SETTINGS.adminSocket,
      ITS_HOSTED_GATEWAY_CONTAINER: 'its-hosted-gateway-1',
      ITS_HOSTED_API_PORT: String(await freePort()),
    };
    // A previous run created the release network with the instance id it stored, and routed blog to it.
    const previous = prepareServer(loadConfig(env), { system: fakeSystem });
    const instanceId = previous.store.installation.instanceId();
    new PortAllocator(previous.store, fakeTimer()).assign('blog');
    previous.store.routing.setRoutes('blog', [route('/', 'web')]);
    await previous.close();

    // Docker after Caddy was recreated: Caddy holds its fixed addresses and has joined no release network.
    const requests: string[] = [];
    const docker = {
      getContainer: (name: string) => ({
        inspect: async () => {
          requests.push(`inspect ${name}`);
          return {
            Id: 'caddy-id',
            NetworkSettings: {
              Networks: {
                edge: { NetworkID: 'e'.repeat(64), IPAddress: SETTINGS.edgeAddress },
                control: { NetworkID: 'f'.repeat(64), IPAddress: SETTINGS.controlAddress },
              },
            },
          };
        },
      }),
      getNetwork: (id: string) => ({
        inspect: async () => ({
          Id: id,
          Name: networkName(instanceId, 'blog', 'r1'),
          Labels: ownLabels(instanceId, { app: 'blog', release: 'r1' }),
        }),
        connect: async (options: { Container: string }) => {
          requests.push(`connect ${options.Container} to ${id} after ${caddy.loads.length} loads`);
        },
      }),
    } as unknown as DockerClient;

    const loaded = caddy.nextLoad();
    const result = await startServer({
      env,
      stderr: () => {},
      system: fakeSystem,
      timer: fakeTimer(),
      gatewayAdmin: caddy.client(),
      docker,
    });
    if (!result.ok) throw new Error('The server did not start.');
    cleanups.push(() => result.server.close());

    expect(JSON.stringify(await loaded)).toContain(serviceAlias(instanceId, 'blog', 'r1', 'web'));
    expect(requests).toEqual([
      'inspect its-hosted-gateway-1',
      `connect caddy-id to ${NETWORK} after 0 loads`,
    ]);
  });

  it('moves apps into a changed private port range before it rebuilds the gateway', async () => {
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
      env: { ...env, ITS_HOSTED_PRIVATE_PORTS: '21000-21009' },
      stderr: () => {},
      system: fakeSystem,
      timer: fakeTimer(),
      gatewayAdmin: caddy.client(),
    });
    if (!result.ok) throw new Error('The server did not start.');
    cleanups.push(() => result.server.close());

    expect(result.server.store.routing.portOf('blog')).toBe(21000);
    expect(JSON.stringify(await loaded)).toContain(`${SETTINGS.edgeAddress}:21000`);
  });

  it('refuses to start, and moves no app, when the changed range has too few free ports', async () => {
    const dataDir = tempDir();
    const env = { ITS_HOSTED_DATA_DIR: dataDir, ITS_HOSTED_GATEWAY_SOCKET: SETTINGS.adminSocket };
    const previous = prepareServer(loadConfig(env), { system: fakeSystem });
    runningApp(previous.store, fakeTimer(), 'blog');
    runningApp(previous.store, fakeTimer(), 'shop');
    await previous.close();
    let stderr = '';

    const result = await startServer({
      env: { ...env, ITS_HOSTED_PRIVATE_PORTS: '21000-21000' },
      stderr: (text) => (stderr += text),
      system: fakeSystem,
    });

    expect(result).toEqual({ ok: false, exitCode: 2 });
    expect(stderr).toContain('ITS_HOSTED_PRIVATE_PORTS');
    const store = Store.open(join(dataDir, 'its-hosted.db'));
    cleanups.push(() => store.close());
    expect([store.routing.portOf('blog'), store.routing.portOf('shop')]).toEqual([20000, 20001]);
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
