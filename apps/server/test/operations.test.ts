import { OperationSchema, ServerStatusSchema } from '@its-hosted/contracts';
import { describe, expect, it, vi } from 'vitest';
import type { ServerContext } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { ApiError } from '../src/errors.js';
import { OperationFailedError, OperationRunner } from '../src/operations.js';
import { prepareServer, startServer } from '../src/start.js';
import { TokenService } from '../src/tokens.js';
import { fakeClock, fakeSystem, tempDir, testServer } from './helpers.js';

describe('GET /v1/server', () => {
  it('returns version, uptime and free memory and disk, and nothing else', async () => {
    const { app, clock, bearer } = testServer();
    clock.advance(90_500);

    const response = await app.inject({
      method: 'GET',
      url: '/v1/server',
      headers: { authorization: bearer('viewer', 'read') },
    });

    expect(response.statusCode).toBe(200);
    expect(ServerStatusSchema.strict().parse(response.json())).toEqual({
      version: '1.2.3',
      uptimeSeconds: 90,
      memory: { freeBytes: 1_000, totalBytes: 4_000 },
      disk: { freeBytes: 50_000, totalBytes: 100_000 },
    });
  });
});

describe('operations', () => {
  it('reports an operation that was running when the server restarted as interrupted', async () => {
    const config = loadConfig({ ITS_HOSTED_DATA_DIR: tempDir() });
    const clock = fakeClock();
    const first = prepareServer(config, { clock, system: fakeSystem });
    const token = new TokenService(first.store, clock).create('laptop', 'read').token;
    const runner = new OperationRunner(first.store, clock);
    const { operation } = runner.start(
      { kind: 'deploy', target: 'shop', createdBy: 'laptop' },
      () => new Promise(() => {}),
    );
    await Promise.resolve();
    expect(runner.get(operation.id)?.status).toBe('running');
    await first.close();

    clock.advance(1_000);
    const second = prepareServer(config, { clock, system: fakeSystem });
    try {
      const response = await second.app.inject({
        method: 'GET',
        url: `/v1/operations/${operation.id}`,
        headers: { authorization: `Bearer ${token}` },
      });

      expect(response.statusCode).toBe(200);
      expect(OperationSchema.parse(response.json().operation)).toEqual({
        id: operation.id,
        kind: 'deploy',
        target: 'shop',
        status: 'failed',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:01.000Z',
        error: { code: 'interrupted', message: expect.any(String) },
      });
    } finally {
      await second.close();
    }
  });

  it("refuses a second server on the same data directory and leaves the first one's work running", async () => {
    const dataDir = tempDir();
    const config = loadConfig({ ITS_HOSTED_DATA_DIR: dataDir });
    const clock = fakeClock();
    const first = prepareServer(config, { clock, system: fakeSystem });
    let stderr = '';
    try {
      const runner = new OperationRunner(first.store, clock);
      const { operation } = runner.start(
        { kind: 'deploy', target: 'shop', createdBy: null },
        () => new Promise(() => {}),
      );
      await Promise.resolve();

      const second = await startServer({
        env: { ITS_HOSTED_DATA_DIR: dataDir, ITS_HOSTED_API_PORT: '1' },
        stderr: (text) => (stderr += text),
        clock,
        system: fakeSystem,
      });

      expect(second).toEqual({ ok: false, exitCode: 1 });
      expect(stderr).toContain('Another server is already using this data directory');
      expect(runner.get(operation.id)?.status).toBe('running');
    } finally {
      await first.close();
    }
    // Closing releases the data directory for the next server.
    await prepareServer(config, { clock, system: fakeSystem }).close();
  });

  it('asks running work to stop and keeps the data directory until it has', async () => {
    const config = loadConfig({ ITS_HOSTED_DATA_DIR: tempDir() });
    const clock = fakeClock();
    let finish = (): void => {};
    let operations: ServerContext['operations'] | undefined;
    const first = prepareServer(config, {
      clock,
      system: fakeSystem,
      routes: [(_v1, context) => void (operations = context.operations)],
    });
    await first.app.ready();
    let aborted = false;
    const { operation } = operations!.start(
      { kind: 'deploy', target: 'shop', createdBy: null },
      (signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => (aborted = true));
          finish = () => reject(new Error('stopped'));
        }),
    );
    await Promise.resolve();

    const closed = first.close();
    await vi.waitFor(() => expect(aborted).toBe(true));
    expect(() => prepareServer(config, { clock, system: fakeSystem })).toThrow(/already using/);
    expect(() =>
      operations!.start({ kind: 'deploy', target: 'shop', createdBy: null }, async () => {}),
    ).toThrow(/stopping/);

    finish();
    await closed;
    const second = prepareServer(config, { clock, system: fakeSystem });
    expect(second.store.operations.get(operation.id)).toMatchObject({
      status: 'failed',
      errorCode: 'interrupted',
    });
    await second.close();
  });

  it('stores the result of finished work and a safe error for failed work', async () => {
    const { store, clock } = testServer();
    const runner = new OperationRunner(store, clock);
    const ok = runner.start({ kind: 'a', target: 't', createdBy: null }, async () => ({ n: 1 }));
    const known = runner.start({ kind: 'b', target: 't', createdBy: null }, async () => {
      throw new ApiError(409, 'conflict', 'Another deploy is running.');
    });
    const unexpected = runner.start({ kind: 'c', target: 't', createdBy: null }, async () => {
      throw new Error('connection string with password');
    });
    expect(ok.operation.status).toBe('queued');
    await Promise.all([ok.done, known.done, unexpected.done]);

    expect(runner.get(ok.operation.id)).toMatchObject({ status: 'succeeded', result: { n: 1 } });
    expect(runner.get(known.operation.id)?.error).toEqual({
      code: 'conflict',
      message: 'Another deploy is running.',
    });
    expect(runner.get(unexpected.operation.id)?.error).toEqual({
      code: 'internal',
      message: 'The operation failed.',
    });
  });

  it('keeps the result of work that failed with one', async () => {
    const { store, clock } = testServer();
    const runner = new OperationRunner(store, clock);
    const { operation, done } = runner.start(
      { kind: 'a', target: 't', createdBy: null },
      async () => {
        throw new OperationFailedError('unhealthy', 'It did not start.', { lines: ['x'] });
      },
    );
    await done;
    expect(runner.get(operation.id)).toMatchObject({
      status: 'failed',
      error: { code: 'unhealthy', message: 'It did not start.' },
      result: { lines: ['x'] },
    });
  });

  it('keeps trying to store how work ended, and does not run it again', async () => {
    const { store, clock } = testServer();
    const reported: unknown[] = [];
    const runner = new OperationRunner(store, clock, (error) => reported.push(error));
    const update = store.operations.update.bind(store.operations);
    store.operations.update = () => {
      throw new Error('The disk is full.');
    };
    let runs = 0;
    const work = async () => ({ run: ++runs });
    const { operation, done } = runner.start({ kind: 'a', target: 't', createdBy: null }, work);
    await done;
    runner.storeEnds();
    expect(runner.get(operation.id)?.status).toBe('running');
    expect(reported).toHaveLength(1);

    store.operations.update = update;
    await runner.adopt(operation.id, work);
    clock.advance(1_000);
    runner.storeEnds();
    expect(runner.get(operation.id)).toMatchObject({
      status: 'succeeded',
      result: { run: 1 },
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
  });

  it('runs work another process queued once, and never after it was withdrawn', async () => {
    const { store, clock } = testServer();
    const runner = new OperationRunner(store, clock);
    const time = clock.now().toISOString();
    const queue = (id: string): string => {
      store.operations.insert({ id, kind: 'a', target: 't', createdBy: null, createdAt: time });
      return id;
    };
    let runs = 0;
    const work = async (): Promise<void> => void (runs += 1);
    const id = queue('op_1');
    await Promise.all([runner.adopt(id, work), runner.adopt(id, work)]);
    expect(runs).toBe(1);
    expect(runner.get(id)?.status).toBe('succeeded');
    expect(store.operations.withdraw(id, 'Too late.', time)).toBe(false);

    const withdrawn = queue('op_2');
    expect(store.operations.withdraw(withdrawn, 'Nobody started it.', time)).toBe(true);
    await runner.adopt(withdrawn, work);
    expect(runs).toBe(1);
    expect(runner.get(withdrawn)?.error).toEqual({
      code: 'interrupted',
      message: 'Nobody started it.',
    });
  });

  it('answers an unknown or malformed operation id with not_found', async () => {
    const { app, bearer } = testServer();
    const authorization = bearer('viewer', 'read');

    for (const id of [`op_${'0'.repeat(32)}`, 'nope']) {
      const response = await app.inject({
        method: 'GET',
        url: `/v1/operations/${id}`,
        headers: { authorization },
      });
      expect(response.statusCode).toBe(404);
      expect(response.json().error.code).toBe('not_found');
    }
  });
});
