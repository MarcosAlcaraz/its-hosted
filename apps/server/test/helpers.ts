import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Scope } from '@its-hosted/contracts';
import type { FastifyInstance } from 'fastify';
import { afterEach } from 'vitest';
import { buildApp, type AppOptions, type RouteModule } from '../src/app.js';
import type { Clock } from '../src/clock.js';
import { Store } from '../src/store/store.js';
import type { SystemInfo } from '../src/system.js';
import { TokenService } from '../src/tokens.js';

export interface FakeClock extends Clock {
  advance(ms: number): void;
}

export function fakeClock(start = '2026-01-01T00:00:00.000Z'): FakeClock {
  let current = new Date(start).getTime();
  return {
    now: () => new Date(current),
    advance: (ms) => {
      current += ms;
    },
  };
}

export const fakeSystem: SystemInfo = {
  memory: () => ({ freeBytes: 1_000, totalBytes: 4_000 }),
  disk: () => ({ freeBytes: 50_000, totalBytes: 100_000 }),
};

export interface LogCapture {
  stream: { write(line: string): void };
  /** Everything written so far. */
  text(): string;
  /** Each line parsed as JSON. */
  entries(): Record<string, unknown>[];
}

/** Collects the lines a logger writes. */
export function logCapture(): LogCapture {
  const lines: string[] = [];
  return {
    stream: { write: (line) => void lines.push(line) },
    text: () => lines.join(''),
    entries: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

/** A temporary directory removed after the current test. */
export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'its-hosted-test-'));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export interface TestServer {
  app: FastifyInstance;
  store: Store;
  clock: FakeClock;
  tokens: TokenService;
  /** Creates a token and returns its `Authorization` header value. */
  bearer(name: string, scope: Scope): string;
}

/** An app on an in-memory store, closed after the current test. */
export function testServer(
  routes: readonly RouteModule[] = [],
  options: Pick<AppOptions, 'sources' | 'builds'> = {},
): TestServer {
  const store = Store.open(':memory:');
  const clock = fakeClock();
  const app = buildApp({ store, clock, system: fakeSystem, version: '1.2.3', routes, ...options });
  const tokens = new TokenService(store, clock);
  afterEach(async () => {
    await app.close();
    store.close();
  });
  return {
    app,
    store,
    clock,
    tokens,
    bearer: (name, scope) => `Bearer ${tokens.create(name, scope).token}`,
  };
}
