import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp, type AppOptions, type RouteModule } from './app.js';
import type { Builder } from './builds/builder.js';
import { BuildxBuilder } from './builds/buildx.js';
import { systemTimer, type Clock, type Timer } from './clock.js';
import { ConfigError, DEFAULT_APPS_MEMORY_SHARE, loadConfig, type Config } from './config.js';
import { CaddyAdminClient, type GatewayAdmin } from './gateway/admin.js';
import { ApiError } from './errors.js';
import { DockerContainerEngine, type DockerClient } from './engine/docker.js';
import type { ContainerEngine, GatewayContainer } from './engine/engine.js';
import { Gateway, NO_NETWORKS, engineNetworks, type ReleaseProber } from './gateway/gateway.js';
import { PortAllocator } from './gateway/ports.js';
import { Prober } from './gateway/probe.js';
import { ServerLock, ServerLockedError } from './lock.js';
import { describeError, unexpectedFailure, type LogOptions, type LogStream } from './logging.js';
import { buildPanel } from './panel/app.js';
import { PANEL_DIR, readPanelFiles } from './panel/files.js';
import { Store } from './store/store.js';
import { hostSystem, type SystemInfo } from './system.js';
import { readVersion } from './version.js';

export const DATABASE_FILE = 'its-hosted.db';
/** Uploaded sources, one folder each, inside the data directory. */
export const SOURCES_DIR = 'sources';
/** Locks of running Docker CLI calls of the builder, inside the data directory. */
export const BUILDS_RUN_DIR = 'build-runs';
/** The id of the builder's BuildKit container and its buildx configuration, inside the data directory. */
export const BUILDS_STATE_DIR = 'builder';
const MIB = 1024 * 1024;

/** Creates the data directory (owner only). */
function ensureDataDir(dataDir: string): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
}

/** Creates the data directory (owner only) and opens the database in it. */
export function openDataStore(dataDir: string): Store {
  ensureDataDir(dataDir);
  return Store.open(join(dataDir, DATABASE_FILE));
}

export interface PrepareOptions {
  clock?: Clock;
  /** Waits between gateway checks. Defaults to real time. */
  timer?: Timer;
  /** Talks to Caddy. Defaults to its admin socket from the configuration. */
  gatewayAdmin?: GatewayAdmin;
  /**
   * Replaces the Docker engine, which joins Caddy to release networks when `ITS_HOSTED_GATEWAY_CONTAINER` is set.
   * Defaults to Docker, with the instance id stored for this installation.
   */
  engine?: ContainerEngine;
  /** The client of the default Docker engine. Defaults to dockerode with its usual settings (`DOCKER_HOST` or the socket). */
  docker?: DockerClient;
  system?: SystemInfo;
  routes?: readonly RouteModule[];
  /** Enables logging. Off in tests. */
  log?: boolean;
  /** Where log lines go when `log` is on. Defaults to standard output. */
  logStream?: LogStream;
  /** Replaces `docker buildx`. For tests. */
  builder?: (instanceId: string) => Builder;
  /** Replaces the probes through the gateway. For tests. */
  prober?: ReleaseProber;
  /** The folder of the built panel. Defaults to where the image has it. */
  panelDir?: string;
}

export interface PreparedServer {
  app: FastifyInstance;
  /** The listener of the panel. `null` when it is not configured. */
  panel: FastifyInstance | null;
  store: Store;
  /** `null` when no gateway is configured. Started by `startServer`. */
  gateway: Gateway | null;
  /**
   * Stops all work, waits for it, then closes the store and releases the lock of the data directory. A second call waits
   * for the first one.
   */
  close(): Promise<void>;
  /**
   * For a process that has to end before `close` has: from now on nothing is changed in Docker any more, and once this
   * resolves, Docker has made or refused every change that was sent. Until then the process must keep its lock.
   */
  settle(): Promise<void>;
}

/**
 * Takes exclusive ownership of the data directory, opens the store, closes what the previous
 * process left unfinished and builds the app. Throws `ServerLockedError`, before touching any
 * state, if another server owns the data directory.
 */
export function prepareServer(config: Config, options: PrepareOptions = {}): PreparedServer {
  const timer = options.timer ?? systemTimer;
  const clock = options.clock ?? timer;
  ensureDataDir(config.dataDir);
  const lock = ServerLock.acquire(config.dataDir);
  let store: Store | undefined;
  try {
    store = openDataStore(config.dataDir);
    store.operations.interruptUnfinished(clock.now().toISOString());
    const opened = store;
    // Created at the first start and kept, so the labels of the objects created before a restart still match.
    const instanceId = store.installation.instanceId();
    const docker = dockerAccess(config, options, instanceId);
    const system = options.system ?? hostSystem(config.dataDir);
    const moved = reconcilePorts(store, clock, config);
    const gateway =
      config.gateway === null
        ? null
        : new Gateway({
            settings: config.gateway,
            instanceId,
            admin: options.gatewayAdmin ?? CaddyAdminClient.overSocket(config.gateway.adminSocket),
            networks:
              docker === null
                ? NO_NETWORKS
                : engineNetworks(docker.engine, docker.gatewayContainer),
            store,
            timer,
            prober: options.prober ?? new Prober({ settings: config.gateway, timer }),
            // Called only once the gateway is started, after the app exists.
            onError: (error) =>
              app.log.error({ error: describeError(error) }, 'gateway check failed'),
          });
    const builds = config.builds;
    const builder =
      options.builder?.(instanceId) ??
      new BuildxBuilder({
        instanceId,
        runDir: resolve(config.dataDir, BUILDS_RUN_DIR),
        stateDir: resolve(config.dataDir, BUILDS_STATE_DIR),
        limits: {
          cpus: builds.cpus,
          memoryMiB: builds.memoryMiB,
          timeoutMs: builds.timeoutSeconds * 1000,
          cacheMaxBytes: builds.cacheMaxMiB * MIB,
        },
      });
    const apps: AppOptions['apps'] =
      docker === null
        ? undefined
        : { ...docker, timer, memoryBudgetMiB: appsMemoryBudget(config, system) };
    const version = readVersion();
    const log: { log?: LogOptions } =
      options.log === true
        ? {
            log: {
              level: config.logLevel,
              ...(options.logStream === undefined ? {} : { stream: options.logStream }),
            },
          }
        : {};
    const app = buildApp({
      store,
      clock,
      system,
      version,
      sources: { dir: join(config.dataDir, SOURCES_DIR), limits: config.sources },
      builds: {
        builder,
        instanceId,
        settings: {
          concurrency: builds.concurrency,
          minFreeDiskBytes: builds.minFreeDiskMiB * MIB,
        },
      },
      ...log,
      ...(options.routes === undefined ? {} : { routes: options.routes }),
      privatePorts: config.privatePorts,
      gateway,
      ...(apps === undefined ? {} : { apps }),
    });
    const panel =
      config.panel === null || config.gateway === null
        ? null
        : buildPanel({
            store,
            clock,
            system,
            version,
            gatewayAddress: config.gateway.controlAddress,
            files: readPanelFiles(options.panelDir ?? PANEL_DIR),
            ...log,
          });
    if (moved > 0) {
      app.log.warn({ apps: moved }, 'apps moved to a private port inside ITS_HOSTED_PRIVATE_PORTS');
    }
    const settle = async (): Promise<void> => docker?.engine.settle();
    const close = async (): Promise<void> => {
      try {
        // Both have ended before anything else goes on, also when one of them failed to stop.
        const ended = await Promise.allSettled([app.close(), panel?.close()]);
        for (const result of ended) if (result.status === 'rejected') throw result.reason;
      } finally {
        // Also when something failed to stop: what it was changing in Docker still has to end first.
        await settle();
        opened.close();
        lock.release();
      }
    };
    let closing: Promise<void> | undefined;
    return { app, panel, store: opened, gateway, settle, close: () => (closing ??= close()) };
  } catch (error) {
    store?.close();
    lock.release();
    throw error;
  }
}

/**
 * The engine and Caddy's container. `null` without a gateway or `ITS_HOSTED_GATEWAY_CONTAINER`: the server then cannot
 * find Caddy, so the gateway can serve no upstream and there are no apps.
 */
function dockerAccess(
  config: Config,
  options: PrepareOptions,
  instanceId: string,
): { engine: ContainerEngine; gatewayContainer: GatewayContainer } | null {
  const settings = config.gateway;
  if (settings?.container === undefined) return null;
  const engine =
    options.engine ??
    new DockerContainerEngine({
      instanceId,
      ...(options.docker === undefined ? {} : { client: options.docker }),
    });
  const addresses = [settings.edgeAddress, settings.controlAddress];
  return { engine, gatewayContainer: { container: settings.container, addresses } };
}

function appsMemoryBudget(config: Config, system: SystemInfo): number {
  return (
    config.appsMemoryMiB ??
    Math.floor((system.memory().totalBytes * DEFAULT_APPS_MEMORY_SHARE) / MIB)
  );
}

/**
 * Ports outside `ITS_HOSTED_PRIVATE_PORTS` are not published, so their apps move before the gateway is rebuilt. When
 * the range has too few free ports nothing moves and the server refuses to start, as for any invalid setting.
 */
function reconcilePorts(store: Store, clock: Clock, config: Config): number {
  try {
    return new PortAllocator(store, clock, config.privatePorts).reconcile();
  } catch (error) {
    if (error instanceof ApiError && error.code === 'no_free_port') {
      throw new ConfigError([
        {
          variable: 'ITS_HOSTED_PRIVATE_PORTS',
          message: 'the range has fewer free ports than apps that need one; widen it',
        },
      ]);
    }
    throw error;
  }
}

/**
 * How long the work of the server gets to end when it stops. After that only the changes that Docker is still making are
 * waited for (`stopOnSignals`), so the deploy file gives the server's container more time than this. The gateway's
 * restoration after a cancelled change has its own, shorter deadline (`DEFAULT_RESTORE_TIMEOUT_MS`).
 */
export const STOP_TIMEOUT_MS = 8_000;

export interface StartOptions extends PrepareOptions {
  env: Readonly<Record<string, string | undefined>>;
  stderr: (text: string) => void;
  /** Gets the server before it starts to work, so a signal can stop it from then on, also while it starts. */
  onPrepared?: (server: PreparedServer) => void;
}

export type StartResult = { ok: true; server: PreparedServer } | { ok: false; exitCode: number };

/**
 * Validates the configuration and starts listening. Refuses to start on an invalid value. It never
 * throws: an unexpected failure is reported by type and code only.
 */
export async function startServer(options: StartOptions): Promise<StartResult> {
  let server: PreparedServer | undefined;
  try {
    const config = loadConfig(options.env);
    server = prepareServer(config, options);
    options.onPrepared?.(server);
    await server.app.listen({ host: config.api.host, port: config.api.port });
    if (config.panel !== null) {
      await server.panel?.listen({ host: config.panel.host, port: config.panel.port });
    }
    // Loads the routes of every running app, also when Caddy started empty, and keeps checking in the background.
    void server.gateway?.start();
    return { ok: true, server };
  } catch (error) {
    const known = error instanceof ConfigError || error instanceof ServerLockedError;
    options.stderr(
      known ? `${error.message}\n` : unexpectedFailure('The server could not start', error),
    );
    try {
      await server?.close();
    } catch (closeError) {
      options.stderr(unexpectedFailure('The server could not close', closeError));
    }
    return { ok: false, exitCode: error instanceof ConfigError ? 2 : 1 };
  }
}
