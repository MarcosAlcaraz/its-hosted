import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { secret } from '@its-hosted/contracts';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { RouteModule } from '../src/app.js';
import { REDACTED, redact } from '../src/redact.js';
import { Store } from '../src/store/store.js';
import { tempDir, testServer } from './helpers.js';

const DeployBody = z.object({
  app: z.string(),
  password: secret(z.string()).optional(),
  services: z.array(z.object({ name: z.string(), apiKey: secret(z.string()) })).default([]),
});

const deployRoute: RouteModule = (v1) => {
  v1.post<{ Params: { app: string } }>(
    '/apps/:app/deploy',
    {
      config: {
        scope: 'deploy',
        action: 'app.deploy',
        target: (request) => (request.params as { app: string }).app,
        body: DeployBody,
      },
    },
    () => ({ ok: true }),
  );
};

describe('audit log', () => {
  it('records a successful change with time, token name, action, target and outcome', async () => {
    const { app, store, bearer } = testServer([deployRoute]);

    await app.inject({
      method: 'POST',
      url: '/v1/apps/shop/deploy',
      headers: { authorization: bearer('laptop', 'deploy') },
      payload: { app: 'shop' },
    });

    expect(store.audit.list()).toEqual([
      {
        id: 1,
        time: '2026-01-01T00:00:00.000Z',
        source: 'api',
        tokenName: 'laptop',
        action: 'app.deploy',
        target: 'shop',
        outcome: 'succeeded',
        status: 200,
        input: { app: 'shop', services: [] },
      },
    ]);
  });

  it('records a refused request as denied', async () => {
    const { app, store, bearer } = testServer([deployRoute]);

    await app.inject({
      method: 'POST',
      url: '/v1/apps/shop/deploy',
      headers: { authorization: bearer('viewer', 'read') },
      payload: { app: 'shop' },
    });
    await app.inject({ method: 'POST', url: '/v1/apps/shop/deploy', payload: { app: 'shop' } });

    expect(store.audit.list().map((r) => [r.tokenName, r.outcome, r.status])).toEqual([
      [null, 'denied', 401],
      ['viewer', 'denied', 403],
    ]);
  });

  it('keeps the name of a secret field and drops its value', async () => {
    const { app, store, bearer } = testServer([deployRoute]);

    await app.inject({
      method: 'POST',
      url: '/v1/apps/shop/deploy',
      headers: { authorization: bearer('laptop', 'deploy') },
      payload: {
        app: 'shop',
        password: 'p4ssw0rd',
        services: [{ name: 'web', apiKey: 'k3y' }],
        unexpected: 'maybe-secret',
      },
    });

    const [record] = store.audit.list();
    expect(record?.input).toEqual({
      app: 'shop',
      password: REDACTED,
      services: [{ name: 'web', apiKey: REDACTED }],
    });
    expect(JSON.stringify(record)).not.toMatch(/p4ssw0rd|k3y|maybe-secret|ih_/);
  });

  it('redacts unvalidated input by the same schema, unknown fields included', () => {
    expect(
      redact(DeployBody, { app: 42, password: { nested: 'x' }, services: 'k3y', extra: 'x' }),
    ).toEqual({ app: 42, password: REDACTED, services: REDACTED, extra: REDACTED });
  });

  it('is append-only', () => {
    const path = join(tempDir(), 'audit.db');
    const store = Store.open(path);
    store.audit.append({
      time: '2026-01-01T00:00:00.000Z',
      source: 'cli',
      tokenName: null,
      action: 'token.create',
      target: 'laptop',
      outcome: 'succeeded',
      status: null,
      input: null,
    });
    store.close();

    const db = new DatabaseSync(path);
    expect(() => db.exec("UPDATE audit_log SET outcome = 'failed'")).toThrow(/append-only/);
    expect(() => db.exec('DELETE FROM audit_log')).toThrow(/append-only/);
    db.close();
  });
});
