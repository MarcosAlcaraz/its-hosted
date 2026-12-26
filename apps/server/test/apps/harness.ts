import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Operation, ReleaseState } from '@its-hosted/contracts';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { expect, onTestFinished } from 'vitest';
import { untilAborted } from '../../src/abort.js';
import { buildApp } from '../../src/app.js';
import { BuildError, type BuildJob, type BuildOptions } from '../../src/builds/builder.js';
import { DEFAULT_SOURCE_LIMITS } from '../../src/config.js';
import { FakeContainerEngine, FakeDockerHost } from '../../src/engine/fake.js';
import { generateInstanceId, LABELS } from '../../src/engine/labels.js';
import { serviceAlias } from '../../src/engine/policy.js';
import type { GatewayAdmin } from '../../src/gateway/admin.js';
import { Gateway, engineNetworks, type ReleaseProber } from '../../src/gateway/gateway.js';
import type { HttpCheck, ProbeResult, RunningCheck } from '../../src/gateway/probe.js';
import { Store } from '../../src/store/store.js';
import { TokenService } from '../../src/tokens.js';
import { addSource, FakeBuilder } from '../builds/fakes.js';
import { SETTINGS } from '../gateway/settings.js';
import { fakeSystem, fakeTimer, logCapture, type FakeTimer } from '../helpers.js';

export const GATEWAY = {
  container: 'its-hosted-gateway-1',
  addresses: [SETTINGS.edgeAddress, SETTINGS.controlAddress],
};

export const MANIFEST = `
name: shop
env:
  MODE: production
services:
  web:
    path: web
    dockerfile: Dockerfile
    port: 8080
    route: /
    resources: { memoryMiB: 100 }
  api:
    path: api
    dockerfile: Dockerfile
    port: 9000
    route: /api
    health: /healthz
    resources: { memoryMiB: 200 }
`;

/** Builds at once, and leaves the image on the fake Docker host as `docker buildx --load` would. */
export class ImageBuilder extends FakeBuilder {
  readonly jobs: BuildJob[] = [];
  /** Services whose build fails. */
  readonly failing = new Set<string>();
  /** Runs before each build ends. */
  onBuild: () => Promise<void> = async () => {};
  /** Runs with the image of each build, before the server knows that the build ended. */
  onBuilt: (id: string) => void = () => {};

  constructor(private readonly host: FakeDockerHost) {
    super();
  }

  override async build(job: BuildJob, options: BuildOptions): Promise<{ imageId: string }> {
    this.jobs.push(job);
    await untilAborted(this.onBuild(), options.signal);
    if (this.failing.has(job.labels[LABELS.service] ?? '')) {
      options.onOutput(Buffer.from('#5 [build 2/2] RUN pnpm build\ncompile error\n#5 ERROR: x\n'));
      throw new BuildError('build_failed', 'The build failed.');
    }
    const imageId = this.host.addImage({ tags: [job.image], labels: { ...job.labels } });
    this.onBuilt(imageId);
    return { imageId };
  }
}

/** Every check passes unless its service is in `failing`. `onCheck` runs when a check starts. */
export class ScriptedProber implements ReleaseProber {
  readonly checks: string[] = [];
  readonly failing = new Set<string>();
  onCheck: (service: string) => Promise<void> = async () => {};

  async http(check: HttpCheck, signal?: AbortSignal): Promise<ProbeResult> {
    this.checks.push(`http ${check.service}${check.health ?? ''}`);
    return this.#result(check.service, signal);
  }

  async running(check: RunningCheck, signal?: AbortSignal): Promise<ProbeResult> {
    this.checks.push(`running ${check.service}`);
    await check.inspect(signal ?? new AbortController().signal);
    return this.#result(check.service, signal);
  }

  async #result(service: string, signal?: AbortSignal): Promise<ProbeResult> {
    await untilAborted(this.onCheck(service), signal);
    if (!this.failing.has(service)) return { healthy: true, service, elapsedMs: 0 };
    return {
      healthy: false,
      service,
      elapsedMs: 0,
      last: { kind: 'status', status: 503 },
      message: 'The service did not become healthy. Last answer: HTTP 503.',
    };
  }
}

/** Caddy: keeps what it loaded last. `beforeLoad` may refuse a load or never let it end. */
export class MemoryCaddy implements GatewayAdmin {
  constructor(private readonly instanceId: string) {}

  running: unknown = null;
  beforeLoad: (config: unknown) => Promise<void> = async () => {};

  async load(config: unknown): Promise<void> {
    await this.beforeLoad(config);
    this.running = structuredClone(config);
  }

  async config(): Promise<unknown> {
    return this.running;
  }

  /** Whether what Caddy runs now, routes and probes, mentions this service of this release. */
  reaches(release: string, service: string, app = 'shop'): boolean {
    return JSON.stringify(this.running).includes(
      serviceAlias(this.instanceId, app, release, service),
    );
  }
}

/** What outlives a server process: the database, Docker, Caddy and the uploaded sources. */
export interface World {
  /** Another one for each world: the build queue names a temporary directory after it and clears it at start. */
  instanceId: string;
  store: Store;
  host: FakeDockerHost;
  caddy: MemoryCaddy;
  dir: string;
}

/** A new installation with a running gateway container. Removed after the current test, once its servers have closed. */
export function newWorld(): World {
  const host = new FakeDockerHost();
  host.addContainer({ name: GATEWAY.container, addresses: GATEWAY.addresses });
  const instanceId = generateInstanceId();
  const store = Store.open(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'its-hosted-test-'));
  onTestFinished(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(join(tmpdir(), `its-hosted-${instanceId}`), { recursive: true, force: true });
  });
  return { instanceId, store, host, caddy: new MemoryCaddy(instanceId), dir };
}

export interface AppsServer {
  world: World;
  app: FastifyInstance;
  store: Store;
  host: FakeDockerHost;
  engine: FakeContainerEngine;
  builder: ImageBuilder;
  prober: ScriptedProber;
  caddy: MemoryCaddy;
  gateway: Gateway;
  timer: FakeTimer;
  log: ReturnType<typeof logCapture>;
  /** `Authorization` header of a token with this scope. */
  bearer(scope: 'read' | 'deploy'): string;
  /** The process ends here: it does nothing more, not even a clean stop. */
  crash(): void;
  post(path: string, body?: unknown): Promise<LightMyRequestResponse>;
  get(path: string): Promise<LightMyRequestResponse>;
  /** Uploads a source with this manifest and returns its id. */
  source(manifest?: string): string;
  /** Asks for a deploy and returns its operation. */
  deploy(manifest?: string): Promise<Operation>;
  /** Waits for an operation to end, moving time forward while it sleeps. */
  ended(operation: Operation): Promise<Operation>;
  /** A deploy that must succeed. Returns the name of its release. */
  live(manifest?: string): Promise<string>;
}

export interface ServerOptions {
  world?: World;
  memoryBudgetMiB?: number;
  /** Changes the fakes before the server starts. */
  prepare?: (parts: { engine: FakeContainerEngine; prober: ScriptedProber }) => void;
}

/** Moves fake time forward until `done` holds. */
export async function until(timer: FakeTimer, done: () => boolean, stepMs = 500): Promise<void> {
  for (let guard = 0; guard < 20_000; guard++) {
    if (done()) return;
    await new Promise((resolve) => setImmediate(resolve));
    if (guard % 5 === 4) timer.advance(stepMs);
  }
  throw new Error('Gave up waiting.');
}

/** A server on fakes, as `prepareServer` wires it. A second one on the same world is a restart after a crash. */
export async function startApps(options: ServerOptions = {}): Promise<AppsServer> {
  const world = options.world ?? newWorld();
  const { instanceId, store, host, caddy, dir } = world;
  const timer = fakeTimer();
  store.operations.interruptUnfinished(timer.now().toISOString());
  const engine = new FakeContainerEngine({ instanceId, host });
  const builder = new ImageBuilder(host);
  const prober = new ScriptedProber();
  options.prepare?.({ engine, prober });
  const log = logCapture();
  const gateway = new Gateway({
    settings: { ...SETTINGS, container: GATEWAY.container },
    instanceId,
    admin: caddy,
    networks: engineNetworks(engine, GATEWAY),
    store,
    timer,
    prober,
  });
  const app = buildApp({
    store,
    clock: timer,
    system: fakeSystem,
    version: '1.2.3',
    log: { level: 'error', stream: log.stream },
    sources: { dir, limits: DEFAULT_SOURCE_LIMITS },
    builds: {
      builder,
      instanceId,
      settings: { concurrency: 2, minFreeDiskBytes: 0 },
    },
    gateway,
    apps: {
      engine,
      gatewayContainer: GATEWAY,
      memoryBudgetMiB: options.memoryBudgetMiB ?? 10_000,
      timer,
    },
  });
  let crashed = false;
  onTestFinished(async () => {
    if (!crashed) await app.close();
  });
  await app.ready();
  await gateway.load().catch(() => {});

  const tokens = new TokenService(store, timer);
  const bearers = new Map<string, string>();
  const bearer = (scope: 'read' | 'deploy'): string => {
    const name = `${scope}-${Math.random().toString(36).slice(2, 10)}`;
    const value = bearers.get(scope) ?? `Bearer ${tokens.create(name, scope).token}`;
    bearers.set(scope, value);
    return value;
  };
  const server: AppsServer = {
    world,
    app,
    store,
    host,
    engine,
    builder,
    prober,
    caddy,
    gateway,
    timer,
    log,
    bearer,
    crash: () => {
      crashed = true;
    },
    post: async (path, body) =>
      app.inject({
        method: 'POST',
        url: `/v1${path}`,
        headers: { authorization: bearer('deploy') },
        ...(body === undefined ? {} : { payload: body as object }),
      }),
    get: async (path) =>
      app.inject({ url: `/v1${path}`, headers: { authorization: bearer('read') } }),
    source: (manifest = MANIFEST) => addSource(store, dir, manifest).id,
    deploy: async (manifest = MANIFEST) => {
      const name = /name: (\S+)/.exec(manifest)?.[1] ?? '';
      const sourceId = server.source(manifest);
      const response = await server.post(`/apps/${name}/deploy`, { sourceId });
      expect(response.json()).toHaveProperty('operation');
      expect(response.statusCode).toBe(202);
      return response.json<{ operation: Operation }>().operation;
    },
    ended: async (operation) => {
      const current = () => store.operations.get(operation.id)?.status ?? '';
      await until(timer, () => ['succeeded', 'failed'].includes(current()));
      const response = await server.get(`/operations/${operation.id}`);
      return response.json<{ operation: Operation }>().operation;
    },
    live: async (manifest) => {
      const operation = await server.ended(await server.deploy(manifest));
      expect(operation).toMatchObject({ status: 'succeeded' });
      return (operation.result as { release: string }).release;
    },
  };
  return server;
}

/** State of each release of an app, newest first, such as `r2 live`. */
export function releases(store: Store, app = 'shop'): string[] {
  return store.apps.releases(app).map((release) => `${release.name} ${release.state}`);
}

/** The release and service of every container of an app, with its state. */
export async function containers(server: AppsServer, app = 'shop'): Promise<string[]> {
  return (await server.engine.listContainers({ app }))
    .map(({ release, service, state }) => `${release} ${service} ${state}`)
    .sort();
}

export function stateOf(store: Store, app = 'shop'): ReleaseState | undefined {
  return store.apps.releases(app)[0]?.state;
}

/** Whether Caddy listens on the private port of an app now, whatever it routes there. */
export function isServed({ caddy }: AppsServer, app = 'shop'): boolean {
  return JSON.stringify(caddy.running).includes(`"app-${app}"`);
}

/** Makes a method of the engine or the store wait, or fail, before it does its work. */
export function before<T extends object, K extends keyof T>(
  target: T,
  method: K,
  step: (...args: Parameters<Extract<T[K], (...args: never[]) => unknown>>) => unknown,
): void {
  const original = (target[method] as (...args: unknown[]) => unknown).bind(target);
  target[method] = ((...args: never[]) => {
    const waiting = step(...(args as Parameters<typeof step>));
    return waiting instanceof Promise ? waiting.then(() => original(...args)) : original(...args);
  }) as T[K];
}

/** A step that throws the first `times` times, as a store that cannot write for a while does. */
export function failing(times: number): { step: () => void; count: () => number } {
  let calls = 0;
  return {
    step: () => {
      if (++calls <= times) throw new Error('hunter2-do-not-repeat');
    },
    count: () => calls,
  };
}

/** A promise that never settles, as for a process that ended while it waited. */
export function never<T>(): Promise<T> {
  return new Promise<T>(() => {});
}
