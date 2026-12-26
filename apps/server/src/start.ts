import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { buildApp, type RouteModule } from './app.js';
import { systemClock, type Clock } from './clock.js';
import { ConfigError, loadConfig, type Config } from './config.js';
import { Store } from './store/store.js';
import { hostSystem, type SystemInfo } from './system.js';
import { readVersion } from './version.js';

export const DATABASE_FILE = 'its-hosted.db';

/** Creates the data directory (owner only) and opens the database in it. */
export function openDataStore(dataDir: string): Store {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return Store.open(join(dataDir, DATABASE_FILE));
}

export interface PrepareOptions {
  clock?: Clock;
  system?: SystemInfo;
  routes?: readonly RouteModule[];
  /** Enables request logging. Off in tests. */
  log?: boolean;
}

export interface PreparedServer {
  app: FastifyInstance;
  store: Store;
  close(): Promise<void>;
}

/** Opens the store, closes what the previous process left unfinished and builds the app. */
export function prepareServer(config: Config, options: PrepareOptions = {}): PreparedServer {
  const clock = options.clock ?? systemClock;
  const store = openDataStore(config.dataDir);
  try {
    store.operations.interruptUnfinished(clock.now().toISOString());
    const app = buildApp({
      store,
      clock,
      system: options.system ?? hostSystem(config.dataDir),
      version: readVersion(),
      logger: options.log === true ? { level: config.logLevel } : false,
      ...(options.routes === undefined ? {} : { routes: options.routes }),
    });
    return {
      app,
      store,
      close: async () => {
        await app.close();
        store.close();
      },
    };
  } catch (error) {
    store.close();
    throw error;
  }
}

export interface StartOptions extends PrepareOptions {
  env: Readonly<Record<string, string | undefined>>;
  stderr: (text: string) => void;
}

export type StartResult = { ok: true; server: PreparedServer } | { ok: false; exitCode: number };

/** Validates the configuration and starts listening. Refuses to start on an invalid value. */
export async function startServer(options: StartOptions): Promise<StartResult> {
  let config: Config;
  try {
    config = loadConfig(options.env);
  } catch (error) {
    if (error instanceof ConfigError) {
      options.stderr(`${error.message}\n`);
      return { ok: false, exitCode: 2 };
    }
    throw error;
  }
  const server = prepareServer(config, options);
  try {
    await server.app.listen({ host: config.api.host, port: config.api.port });
  } catch (error) {
    await server.close();
    throw error;
  }
  return { ok: true, server };
}
