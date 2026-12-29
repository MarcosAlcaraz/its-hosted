import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { secret } from '@its-hosted/contracts';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { RouteModule } from '../src/app.js';
import { REDACTED, redact, UNKNOWN_FIELDS } from '../src/redact.js';
import { Store } from '../src/store/store.js';
import { generateToken } from '../src/tokens.js';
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

/** A route that changes durable state, and one that starts long work, both through `audited`. */
function changingRoutes(onWork: () => void) {
  let done: Promise<void> | undefined;
  const routes: RouteModule = (v1, context) => {
    v1.post('/notes', { config: { scope: 'deploy', action: 'note.create' } }, (_request, reply) => {
      reply.audited(() => context.tokens.create('made-by-route', 'read'));
      return { ok: true };
    });
    v1.post('/work', { config: { scope: 'deploy', action: 'work.start' } }, (_request, reply) => {
      void reply.code(202);
      const started = reply.audited(() =>
        context.operations.start({ kind: 'work', target: 'shop', createdBy: null }, async () => {
          onWork();
        }),
      );
      done = started.done;
      return { operation: started.operation };
    });
  };
  return { routes, settled: () => done };
}

function failAuditWrites(store: Store) {
  return vi.spyOn(store.audit, 'append').mockImplementation(() => {
    throw new Error('disk I/O error');
  });
}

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
    ).toEqual({ app: 42, password: REDACTED, services: REDACTED, [UNKNOWN_FIELDS]: REDACTED });
  });

  it('never keeps a token value from a path, a target or the input', async () => {
    const plainRoute: RouteModule = (v1) => {
      v1.post('/plain/:id', { config: { scope: 'deploy' } }, () => ({ ok: true }));
      v1.post(
        '/throws/:id',
        {
          config: {
            scope: 'deploy',
            target: () => {
              throw new Error('no target');
            },
          },
        },
        () => ({ ok: true }),
      );
    };
    const { app, store, bearer } = testServer([deployRoute, plainRoute]);
    const authorization = bearer('laptop', 'deploy');
    const pasted = generateToken();

    for (const headers of [{ authorization }, {}]) {
      for (const url of [`/apps/${pasted}/deploy`, `/plain/${pasted}`, `/throws/${pasted}`]) {
        await app.inject({
          method: 'POST',
          url: `/v1${url}`,
          headers,
          payload: { app: `x ${pasted}`, [pasted]: 'x' },
        });
      }
    }

    const records = store.audit.list().reverse();
    expect(JSON.stringify(records)).not.toContain(pasted);
    const targets = [REDACTED, '/v1/plain/:id', '/v1/throws/:id'];
    expect(records.map((r) => r.target)).toEqual([...targets, ...targets]);
    expect(records.map((r) => r.outcome)).toEqual([
      ...Array<string>(3).fill('succeeded'),
      ...Array<string>(3).fill('denied'),
    ]);
  });

  it('never keeps an owner session from valid or invalid input', async () => {
    const { app, store, bearer } = testServer([deployRoute]);
    const authorization = bearer('laptop', 'deploy');
    const session = generateToken().replace('ih_', 'ihs_');

    for (const services of [[], 'invalid']) {
      await app.inject({
        method: 'POST',
        url: `/v1/apps/${session}/deploy`,
        headers: { authorization },
        payload: { app: `x ${session}`, services },
      });
    }

    const records = store.audit.list().reverse();
    expect(records.map((r) => [r.status, r.target])).toEqual([
      [200, REDACTED],
      [400, REDACTED],
    ]);
    for (const { input } of records) expect(input).toMatchObject({ app: `x ${REDACTED}` });
    expect(JSON.stringify(records)).not.toContain(session);
  });

  it('redacts a piped field when either side is secret or it is transformed', async () => {
    const PipedBody = z.object({
      output: z.string().pipe(secret(z.string())),
      input: secret(z.string()).pipe(z.string()),
      nested: z.object({ key: z.string() }).pipe(z.object({ key: secret(z.string()) })),
      changed: z.string().transform((value) => ({ value })),
      plain: z.string().pipe(z.string()),
      count: z.number(),
    });
    const pipedRoute: RouteModule = (v1) => {
      v1.post('/piped', { config: { scope: 'deploy', body: PipedBody } }, () => ({ ok: true }));
    };
    const { app, store, bearer } = testServer([pipedRoute]);
    const authorization = bearer('laptop', 'deploy');
    const payload = {
      output: 's3cret',
      input: 's3cret',
      nested: { key: 's3cret' },
      changed: 's3cret',
      plain: 'visible',
      count: 1,
    };

    for (const body of [payload, { ...payload, count: 'invalid' }]) {
      await app.inject({
        method: 'POST',
        url: '/v1/piped',
        headers: { authorization },
        payload: body,
      });
    }

    const records = store.audit.list().reverse();
    expect(records.map((r) => r.status)).toEqual([200, 400]);
    for (const record of records) {
      expect(JSON.stringify(record)).not.toContain('s3cret');
      expect(record.input).toMatchObject({ output: REDACTED, changed: REDACTED, plain: 'visible' });
    }
  });

  it('never repeats client data in a validation error', async () => {
    const StrictBody = z.strictObject({
      app: z.string(),
      services: z.array(z.object({ port: z.number() })),
      env: z.record(z.string(), z.number()),
      mode: secret(z.literal('hidden-value')),
      kind: z.object({ level: secret(z.enum(['hidden-value', 'hidden-other'])).optional() }),
      piped: z.string().pipe(secret(z.literal('hidden-value'))),
    });
    const strictRoute: RouteModule = (v1) => {
      v1.post('/strict', { config: { scope: 'deploy', body: StrictBody } }, () => ({ ok: true }));
    };
    const { app, store, bearer } = testServer([strictRoute]);

    const response = await app.inject({
      method: 'POST',
      url: '/v1/strict',
      headers: { authorization: bearer('laptop', 'deploy') },
      payload: {
        app: 's3cret',
        services: [{ port: 's3cret' }],
        env: { s3cret: 'x' },
        s3cret: 1,
        mode: 's3cret',
        kind: { level: 's3cret' },
        piped: 's3cret',
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.body).not.toMatch(/s3cret|hidden/);
    for (const field of ['mode', 'kind.level', 'piped']) {
      expect(response.json().error.hint).toContain(`${field}: is not valid`);
    }
    const [record] = store.audit.list();
    expect(record?.input).toMatchObject({ [UNKNOWN_FIELDS]: REDACTED, mode: REDACTED });
    expect(Object.keys(record?.input as object)).not.toContain('s3cret');
    expect(response.json().error.hint).toMatch(/services\.0\.port: .*env\.\*: .*body: has unknown/);
  });

  it('refuses asynchronous work without running it', async () => {
    const work = vi.fn();
    const asyncRoute: RouteModule = (v1, context) => {
      v1.post('/async', { config: { scope: 'deploy' } }, (_request, reply) => {
        // @ts-expect-error Asynchronous work does not type-check.
        reply.audited(async () => {
          work();
          await Promise.resolve();
          context.tokens.create('unaudited', 'read');
        });
        return { ok: true };
      });
    };
    const { app, store, bearer } = testServer([asyncRoute]);
    const authorization = bearer('laptop', 'deploy');

    const response = await app.inject({
      method: 'POST',
      url: '/v1/async',
      headers: { authorization },
    });

    expect(response.statusCode).toBe(500);
    expect(work).not.toHaveBeenCalled();
    expect(store.tokens.list().map((t) => t.name)).toEqual(['laptop']);
    expect(store.audit.list().map((r) => r.outcome)).toEqual(['failed']);
  });

  it('records a state-changing request to an unknown route before answering', async () => {
    const { app, store, bearer } = testServer();
    const authorization = bearer('laptop', 'deploy');
    const url = `/v1/unknown/${generateToken()}`;

    const known = await app.inject({ method: 'POST', url, headers: { authorization } });
    const anonymous = await app.inject({ method: 'POST', url });
    await app.inject({ method: 'GET', url, headers: { authorization } });

    expect([known.statusCode, anonymous.statusCode]).toEqual([404, 401]);
    expect(known.json().error.code).toBe('not_found');
    const records = store.audit.list().reverse();
    expect(records.map((r) => [r.tokenName, r.action, r.target, r.outcome, r.status])).toEqual([
      ['laptop', 'POST (unknown route)', '(unknown route)', 'failed', 404],
      [null, 'POST (unknown route)', '(unknown route)', 'denied', 401],
    ]);

    failAuditWrites(store);
    const unrecorded = await app.inject({ method: 'POST', url, headers: { authorization } });
    expect(unrecorded.statusCode).toBe(500);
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

  it('rolls back a change whose record cannot be written', async () => {
    const { routes } = changingRoutes(() => {});
    const { app, store, bearer } = testServer([routes]);
    const authorization = bearer('laptop', 'deploy');
    const failing = failAuditWrites(store);

    const refused = await app.inject({
      method: 'POST',
      url: '/v1/notes',
      headers: { authorization },
    });
    expect(refused.statusCode).toBe(500);
    expect(refused.json().error.code).toBe('internal');
    expect(store.tokens.list().map((t) => [t.name, t.lastUsedAt])).toEqual([['laptop', null]]);

    failing.mockRestore();
    const accepted = await app.inject({
      method: 'POST',
      url: '/v1/notes',
      headers: { authorization },
    });
    expect(accepted.statusCode).toBe(200);
    expect(store.tokens.list().map((t) => [t.name, t.lastUsedAt])).toEqual([
      ['laptop', '2026-01-01T00:00:00.000Z'],
      ['made-by-route', null],
    ]);
    expect(store.audit.list().map((r) => [r.action, r.outcome, r.status])).toEqual([
      ['note.create', 'succeeded', 200],
    ]);
  });

  it('never starts long work whose record cannot be written', async () => {
    const work = vi.fn();
    const { routes, settled } = changingRoutes(work);
    const { app, store, bearer } = testServer([routes]);
    const authorization = bearer('laptop', 'deploy');
    failAuditWrites(store);

    const response = await app.inject({
      method: 'POST',
      url: '/v1/work',
      headers: { authorization },
    });
    await settled();

    expect(response.statusCode).toBe(500);
    expect(work).not.toHaveBeenCalled();
  });

  it('answers 500 instead of the route answer when a request cannot be recorded', async () => {
    const { app, store, bearer } = testServer([deployRoute]);
    const authorization = bearer('laptop', 'deploy');
    failAuditWrites(store);

    const allowed = await app.inject({
      method: 'POST',
      url: '/v1/apps/shop/deploy',
      headers: { authorization },
      payload: { app: 'shop' },
    });
    const denied = await app.inject({ method: 'POST', url: '/v1/apps/shop/deploy' });

    expect([allowed.statusCode, denied.statusCode]).toEqual([500, 500]);
    expect(store.tokens.list().map((t) => t.lastUsedAt)).toEqual([null]);
    expect(denied.json()).toEqual({ error: { code: 'internal', message: 'Internal error.' } });
  });
});
