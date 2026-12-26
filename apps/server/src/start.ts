import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp, type RouteModule } from './app.js';
import type { Builder } from './builds/builder.js';
import { BuildxBuilder } from './builds/buildx.js';
import { systemClock, type Clock } from './clock.js';
import { ConfigError, loadConfig, type Config } from './config.js';
import { generateInstanceId } from './engine/labels.js';
import { ServerLock, ServerLockedError } from './lock.js';
import { unexpectedFailure, type LogStream } from './logging.js';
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
/** The setting that holds the random id of this installation, created at the first start. */
export const INSTANCE_ID_SETTING = 'instance_id';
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
  system?: SystemInfo;
  routes?: readonly RouteModule[];
  /** Enables logging. Off in tests. */
  log?: boolean;
  /** Where log lines go when `log` is on. Defaults to standard output. */
  logStream?: LogStream;
  /** Replaces `docker buildx`. For tests. */
  builder?: (instanceId: string) => Builder;
}

export interface PreparedServer {
  app: FastifyInstance;
  store: Store;
  close(): Promise<void>;
}

/**
 * Takes exclusive ownership of the data directory, opens the store, closes what the previous
 * process left unfinished and builds the app. Throws `ServerLockedError`, before touching any
 * state, if another server owns the data directory.
 */
export function prepareServer(config: Config, options: PrepareOptions = {}): PreparedServer {
  const clock = options.clock ?? systemClock;
  ensureDataDir(config.dataDir);
  const lock = ServerLock.acquire(config.dataDir);
  let store: Store | undefined;
  try {
    store = openDataStore(config.dataDir);
    store.operations.interruptUnfinished(clock.now().toISOString());
    const opened = store;
    const instanceId = store.transaction(() =>
      opened.settings.getOrCreate(INSTANCE_ID_SETTING, generateInstanceId),
    );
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
    const app = buildApp({
      store,
      clock,
      system: options.system ?? hostSystem(config.dataDir),
      version: readVersion(),
      sources: { dir: join(config.dataDir, SOURCES_DIR), limits: config.sources },
      builds: {
        builder,
        instanceId,
        settings: {
          concurrency: builds.concurrency,
          minFreeDiskBytes: builds.minFreeDiskMiB * MIB,
        },
      },
      ...(options.log === true
        ? {
            log: {
              level: config.logLevel,
              ...(options.logStream === undefined ? {} : { stream: options.logStream }),
            },
          }
        : {}),
      ...(options.routes === undefined ? {} : { routes: options.routes }),
    });
    return {
      app,
      store: opened,
      close: async () => {
        try {
          await app.close();
        } finally {
          opened.close();
          lock.release();
        }
      },
    };
  } catch (error) {
    store?.close();
    lock.release();
    throw error;
  }
}

export interface StartOptions extends PrepareOptions {
  env: Readonly<Record<string, string | undefined>>;
  stderr: (text: string) => void;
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
    await server.app.listen({ host: config.api.host, port: config.api.port });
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
