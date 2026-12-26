import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Scope } from '@its-hosted/contracts';
import type { FastifyInstance } from 'fastify';
import { afterEach } from 'vitest';
import type { Clock, Timer } from '../src/clock.js';
import { buildApp, type AppOptions, type RouteModule } from '../src/app.js';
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

export interface FakeTimer extends Timer {
  /** Moves time forward and wakes the sleepers that are due, in order. */
  advance(ms: number): void;
  /** How many sleeps are waiting. */
  sleeping(): number;
}

/**
 * A timer without real waiting. With `auto`, every sleep moves time forward by its length at once. Otherwise sleeps
 * wait until the test calls `advance`.
 */
export function fakeTimer(options: { auto?: boolean; start?: string } = {}): FakeTimer {
  let current = new Date(options.start ?? '2026-01-01T00:00:00.000Z').getTime();
  const sleepers = new Set<{ at: number; wake: () => void }>();
  return {
    now: () => new Date(current),
    sleep: (ms, signal) => {
      if (signal?.aborted) return Promise.reject(signal.reason);
      if (options.auto) {
        current += ms;
        return Promise.resolve();
      }
      return new Promise<void>((resolve, reject) => {
        const sleeper = {
          at: current + ms,
          wake: () => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
          },
        };
        const onAbort = (): void => {
          sleepers.delete(sleeper);
          reject(signal?.reason);
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        sleepers.add(sleeper);
      });
    },
    advance: (ms) => {
      current += ms;
      for (const sleeper of [...sleepers].sort((a, b) => a.at - b.at)) {
        if (sleeper.at > current) break;
        sleepers.delete(sleeper);
        sleeper.wake();
      }
    },
    sleeping: () => sleepers.size,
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
