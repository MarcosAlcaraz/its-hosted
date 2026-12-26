import { ErrorBodySchema } from '@its-hosted/contracts';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { RouteModule } from '../src/app.js';
import { buildApp } from '../src/app.js';
import { Store } from '../src/store/store.js';
import { fakeClock, fakeSystem, testServer } from './helpers.js';

const testRoutes: RouteModule = (v1) => {
  v1.get('/boom', { config: { scope: 'read' } }, () => {
    throw new Error('database password is hunter2');
  });
  v1.post(
    '/echo',
    { config: { scope: 'read', body: z.object({ name: z.string().min(1) }) } },
    (request) => request.body,
  );
};

describe('/healthz', () => {
  it('answers without a token and reveals no version or state', async () => {
    const { app } = testServer();
    const response = await app.inject({ method: 'GET', url: '/healthz' });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
    expect(response.headers['server']).toBeUndefined();
    expect(response.headers['x-powered-by']).toBeUndefined();
  });
});

describe('error format', () => {
  it('answers unknown routes with not_found', async () => {
    const { app } = testServer();
    const response = await app.inject({ method: 'GET', url: '/nope' });

    expect(response.statusCode).toBe(404);
    expect(ErrorBodySchema.parse(response.json()).error.code).toBe('not_found');
  });

  it('hides the details of unexpected errors', async () => {
    const { app, bearer } = testServer([testRoutes]);
    const response = await app.inject({
      method: 'GET',
      url: '/v1/boom',
      headers: { authorization: bearer('laptop', 'read') },
    });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ error: { code: 'internal', message: 'Internal error.' } });
  });

  it('answers malformed and invalid bodies with invalid_request without quoting them', async () => {
    const { app, bearer } = testServer([testRoutes]);
    const authorization = bearer('laptop', 'read');
    const malformed = await app.inject({
      method: 'POST',
      url: '/v1/echo',
      headers: { authorization, 'content-type': 'application/json' },
      payload: '{"name": "s3cret-value',
    });
    const invalid = await app.inject({
      method: 'POST',
      url: '/v1/echo',
      headers: { authorization },
      payload: { name: '' },
    });

    expect(malformed.statusCode).toBe(400);
    expect(malformed.json().error.code).toBe('invalid_request');
    expect(malformed.body).not.toContain('s3cret');
    expect(invalid.statusCode).toBe(400);
    expect(ErrorBodySchema.parse(invalid.json()).error).toMatchObject({
      code: 'invalid_request',
      hint: expect.stringContaining('name'),
    });
  });

  it('refuses a /v1 route that does not declare a scope', async () => {
    const store = Store.open(':memory:');
    const app = buildApp({
      store,
      clock: fakeClock(),
      system: fakeSystem,
      version: '0.0.0',
      routes: [(v1) => v1.get('/open', () => 'ok')],
    });

    await expect(app.ready()).rejects.toThrow(/must declare config.scope/);
    store.close();
  });
});
