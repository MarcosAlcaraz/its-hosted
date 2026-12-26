import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RouteModule } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { prepareServer, startServer } from '../src/start.js';
import { generateToken, TokenService } from '../src/tokens.js';
import { fakeClock, fakeSystem, logCapture, tempDir } from './helpers.js';

const SECRET = 'db-password-hunter2';

const routes: RouteModule = (v1, context) => {
  v1.get('/boom', { config: { scope: 'read' } }, () => {
    throw new Error(`connection to postgres://admin:${SECRET}@db failed`);
  });
  v1.post(
    '/work',
    { config: { scope: 'deploy', action: 'work.start' } },
    async (_request, reply) => {
      void reply.code(202);
      const { operation, done } = reply.audited(() =>
        context.operations.start({ kind: 'work', target: 'shop', createdBy: null }, async () => {
          throw new Error(`build failed with API_KEY=${SECRET}`);
        }),
      );
      await done;
      return { operation };
    },
  );
};

/** A server prepared as in production, with logging on at the most verbose level. */
function loggingServer() {
  const logs = logCapture();
  const clock = fakeClock();
  const config = loadConfig({ ITS_HOSTED_DATA_DIR: tempDir(), ITS_HOSTED_LOG_LEVEL: 'trace' });
  const server = prepareServer(config, {
    clock,
    system: fakeSystem,
    routes: [routes],
    log: true,
    logStream: logs.stream,
  });
  afterEach(() => server.close());
  const tokens = new TokenService(server.store, clock);
  const bearer = (scope: 'read' | 'deploy') => `Bearer ${tokens.create(scope, scope).token}`;
  return { ...server, logs, bearer };
}

describe('logs', () => {
  it('describe unexpected errors by type only, never by message or stack', async () => {
    const { app, logs, bearer } = loggingServer();

    const boom = await app.inject({
      method: 'GET',
      url: '/v1/boom',
      headers: { authorization: bearer('read') },
    });
    const work = await app.inject({
      method: 'POST',
      url: '/v1/work',
      headers: { authorization: bearer('deploy') },
    });

    expect(boom.statusCode).toBe(500);
    expect(work.statusCode).toBe(202);
    expect(logs.text()).not.toContain('hunter2');
    expect(logs.text()).not.toMatch(/stack|at .*\.ts/);
    expect(logs.entries()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ msg: 'request failed', error: { type: 'Error' } }),
        expect.objectContaining({
          msg: 'operation failed',
          operationId: work.json().operation.id,
          error: { type: 'Error' },
        }),
      ]),
    );
  });

  it('describe a failed audit write without its error message', async () => {
    const { app, store, logs } = loggingServer();
    vi.spyOn(store.audit, 'append').mockImplementation(() => {
      throw Object.assign(new Error(`disk full while writing ${SECRET}`), {
        code: 'ERR_SQLITE_ERROR',
      });
    });

    const response = await app.inject({ method: 'POST', url: '/v1/work' });

    expect(response.statusCode).toBe(500);
    expect(logs.text()).not.toContain('hunter2');
    expect(logs.entries()).toContainEqual(
      expect.objectContaining({
        msg: 'audit record failed',
        action: 'work.start',
        error: { type: 'Error', code: 'ERR_SQLITE_ERROR' },
      }),
    );
  });

  it('report an unexpected startup failure by type and code only', async () => {
    let stderr = '';
    const result = await startServer({
      env: { ITS_HOSTED_DATA_DIR: tempDir() },
      stderr: (text) => {
        stderr += text;
      },
      system: fakeSystem,
      routes: [
        () => {
          throw Object.assign(new Error(`cannot open ${SECRET}`), { code: 'EACCES' });
        },
      ],
    });

    expect(result).toEqual({ ok: false, exitCode: 1 });
    expect(stderr).toBe('The server could not start: unexpected Error (EACCES).\n');
  });

  it('record the route pattern of a request, never its path values, query or headers', async () => {
    const { app, logs, bearer } = loggingServer();
    const leaked = generateToken();
    const authorization = bearer('read');
    const operationId = `op_${'ab'.repeat(16)}`;

    const unknownOperation = await app.inject({
      method: 'GET',
      url: `/v1/operations/${operationId}?access_token=${leaked}`,
      headers: { authorization },
    });
    const refused = await app.inject({ method: 'GET', url: `/v1/server?api_key=${leaked}` });
    const unmatched = await app.inject({ method: 'GET', url: `/files/${leaked}?key=${leaked}` });

    expect([unknownOperation.statusCode, refused.statusCode, unmatched.statusCode]).toEqual([
      404, 401, 404,
    ]);
    const text = logs.text();
    for (const value of [leaked, 'access_token', 'api_key', operationId, authorization.slice(7)]) {
      expect(text).not.toContain(value);
    }
    const completed = logs
      .entries()
      .filter((entry) => entry['msg'] === 'request completed')
      .map((entry) => [entry['method'], entry['route'], entry['statusCode']]);
    expect(completed).toEqual([
      ['GET', '/v1/operations/:id', 404],
      ['GET', '/v1/server', 401],
      ['GET', null, 404],
    ]);
  });
});
