import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { request, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { AuditPageSchema, CreatedTokenSchema, TokenListSchema } from '@its-hosted/contracts';
import { describe, expect, it, vi } from 'vitest';
import { SECURITY_HEADERS } from '../../src/panel/app.js';
import { readPanelFiles } from '../../src/panel/files.js';
import { TokenService } from '../../src/tokens.js';
import { tempDir } from '../helpers.js';
import { PASSWORD, testPanel, type TestPanel } from './harness.js';

/** A folder like the one Vite builds, next to a file that must stay out of reach. */
function builtPanel(): string {
  const dir = tempDir();
  const panel = join(dir, 'panel');
  mkdirSync(join(panel, 'assets'), { recursive: true });
  writeFileSync(join(dir, 'secret.txt'), 'not for the browser');
  writeFileSync(join(panel, 'index.html'), '<title>Panel</title>');
  writeFileSync(join(panel, 'icon.svg'), '<svg/>');
  writeFileSync(join(panel, 'assets/index-abc_1-2.js'), 'start()');
  writeFileSync(join(panel, 'assets/index-abc.css'), 'body{}');
  return panel;
}

describe('separation of owner and clients', () => {
  it.each(['deploy', 'read'] as const)('refuses a %s token on the panel', async (scope) => {
    const test = testPanel();
    const { token } = new TokenService(test.store, test.clock).create('agent', scope);
    const before = test.store.tokens.list();

    const answers = [
      await test.send('GET', '/server', { session: token }),
      await test.send('GET', '/tokens', { session: token }),
      await test.send('GET', '/audit', { session: token }),
      await test.send('POST', '/tokens', { session: token, body: { name: 'more', scope } }),
      await test.send('DELETE', '/tokens/1', { session: token }),
      await test.send('DELETE', '/session', { session: token }),
    ];

    for (const answer of answers) {
      expect(answer.statusCode).toBe(401);
      expect(answer.json().error.code).toBe('unauthorized');
    }
    expect(test.store.tokens.list()).toEqual(before);
    const records = test.store.audit.list().reverse();
    expect(records.map((r) => [r.source, r.action, r.target, r.outcome, r.status])).toEqual([
      ['panel', 'GET /panel/v1/server', '/panel/v1/server', 'denied', 401],
      ['panel', 'GET /panel/v1/tokens', '/panel/v1/tokens', 'denied', 401],
      ['panel', 'GET /panel/v1/audit', '/panel/v1/audit', 'denied', 401],
      ['panel', 'token.create', '(invalid name)', 'denied', 401],
      ['panel', 'token.revoke', 'agent', 'denied', 401],
      ['panel', 'owner.sign_out', 'owner', 'denied', 401],
    ]);
    expect(JSON.stringify(records)).not.toContain(token);
  });

  it('records no read that is allowed, and gives no answer to a refused one without its record', async () => {
    const test = testPanel();
    const session = await test.signedIn();
    const before = test.store.audit.list();
    for (const path of ['/server', '/tokens', '/audit']) {
      expect((await test.send('GET', path, { session })).statusCode).toBe(200);
    }
    // Failed, but not refused.
    expect((await test.send('GET', '/audit?before=x', { session })).statusCode).toBe(400);
    expect((await test.send('GET', '/unknown', { session })).statusCode).toBe(404);
    expect(test.store.audit.list()).toEqual(before);

    vi.spyOn(test.store.audit, 'append').mockImplementation(() => {
      throw new Error('disk I/O error');
    });
    expect((await test.send('GET', '/server')).statusCode).toBe(500);
  });

  it('has no owner route on the API, and refuses an owner session there', async () => {
    const test = testPanel();
    const session = await test.signedIn();
    const { token } = new TokenService(test.store, test.clock).create('agent', 'deploy');
    const call = (method: 'GET' | 'POST', url: string, value: string) =>
      test.api.inject({ method, url, headers: { authorization: `Bearer ${value}` } });

    for (const value of [token, session]) {
      expect((await call('GET', '/panel/v1/server', value)).statusCode).toBe(404);
      expect((await call('POST', '/panel/v1/session', value)).statusCode).toBe(404);
      expect((await call('POST', '/panel/v1/tokens', value)).statusCode).toBe(404);
    }
    expect((await call('GET', '/v1/server', session)).statusCode).toBe(401);
    expect((await call('GET', '/v1/server', token)).statusCode).toBe(200);
    // The other way round, the API of the clients is not on the panel.
    const onPanel = await test.panel.inject({
      url: '/v1/server',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(onPanel.statusCode).toBe(404);
  });
});

describe('every answer of the panel', () => {
  it('has the security headers and sets no cookie', async () => {
    const test = testPanel({ files: readPanelFiles(builtPanel()) });
    const session = await test.signedIn();
    const answers = [
      await test.panel.inject('/'),
      await test.panel.inject('/assets/index-abc.css'),
      await test.panel.inject('/nothing'),
      await test.panel.inject('/%zz'),
      await test.send('GET', '/server', { session }),
      await test.send('GET', '/server'),
      await test.send('POST', '/session', { body: { password: PASSWORD } }),
      await test.send('POST', '/session', { body: { password: 1 } }),
      await test.send('DELETE', '/session', { session }),
      await test.send('POST', '/unknown'),
    ];

    expect(answers.map((a) => a.statusCode)).toEqual([
      200, 200, 404, 400, 200, 401, 200, 400, 204, 401,
    ]);
    for (const { headers } of answers) {
      expect(headers).toMatchObject(SECURITY_HEADERS);
      expect(headers['set-cookie']).toBeUndefined();
      expect(headers['access-control-allow-origin']).toBeUndefined();
    }
    expect(answers[3]?.body).not.toContain('zz');
    expect(SECURITY_HEADERS).toEqual({
      'content-security-policy':
        "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    });
    // Sessions and tokens are not kept by the browser.
    for (const answer of answers.slice(4)) {
      expect(answer.headers['cache-control']).toBe('no-store');
    }
  });
});

describe('files of the panel', () => {
  it('are served by their exact name with their content type', async () => {
    const { panel } = testPanel({ files: readPanelFiles(builtPanel()) });
    const get = async (url: string) => {
      const { statusCode, headers, body } = await panel.inject(url);
      return [statusCode, headers['content-type'], headers['cache-control'], body];
    };
    const forever = 'public, max-age=31536000, immutable';

    expect(await get('/')).toEqual([
      ...[200, 'text/html; charset=utf-8', 'no-cache', '<title>Panel</title>'],
    ]);
    expect(await get('/icon.svg')).toEqual([200, 'image/svg+xml', 'no-cache', '<svg/>']);
    expect(await get('/assets/index-abc_1-2.js')).toEqual([
      ...[200, 'text/javascript; charset=utf-8', forever, 'start()'],
    ]);
    expect(await get('/assets/index-abc.css')).toEqual([
      ...[200, 'text/css; charset=utf-8', forever, 'body{}'],
    ]);
  });

  it('are the only ones that any path gives', async () => {
    const { panel } = testPanel({ files: readPanelFiles(builtPanel()) });
    // A real connection: `inject` cleans the path before it sends it.
    await panel.listen({ host: '127.0.0.1', port: 0 });
    const { port } = panel.server.address() as AddressInfo;
    const get = async (path: string) => {
      const [answer] = (await once(
        request({ host: '127.0.0.1', port, path, agent: false }).end(),
        'response',
      )) as [IncomingMessage];
      return [path, answer.statusCode, await text(answer)];
    };

    for (const path of [
      '/unknown',
      '/assets',
      '/assets/',
      '/../secret.txt',
      '/%2e%2e/secret.txt',
      '/assets/%2e%2e/%2e%2e/secret.txt',
      '/assets/..%2f..%2fsecret.txt',
      '//etc/passwd',
    ]) {
      expect(await get(path)).toEqual([
        ...[path, 404, '{"error":{"code":"not_found","message":"Not found."}}'],
      ]);
    }
  });

  it('stop the server when they are missing or unexpected', () => {
    expect(() => readPanelFiles(join(tempDir(), 'missing'))).toThrow();
    expect(() => readPanelFiles(tempDir())).toThrow('no index.html');
    const dir = builtPanel();
    writeFileSync(join(dir, 'notes.txt'), '');
    expect(() => readPanelFiles(dir)).toThrow('cannot serve');
  });
});

describe('token routes', () => {
  const create = (test: TestPanel, session: string, body: object) =>
    test.send('POST', '/tokens', { session, body });

  it('create a token that works on the API, list it without its value and revoke it', async () => {
    const test = testPanel();
    const session = await test.signedIn();

    const created = await create(test, session, { name: 'laptop', scope: 'deploy' });
    expect(created.statusCode).toBe(201);
    const { value, token } = CreatedTokenSchema.parse(created.json());
    const call = () =>
      test.api.inject({ url: '/v1/server', headers: { authorization: `Bearer ${value}` } });
    expect((await call()).statusCode).toBe(200);

    const listed = await test.send('GET', '/tokens', { session });
    expect(TokenListSchema.parse(listed.json()).tokens).toMatchObject([
      { id: token.id, name: 'laptop', scope: 'deploy', revokedAt: null },
    ]);
    expect(listed.body).not.toContain(value);
    expect(listed.body).not.toContain('hash');

    expect((await test.send('DELETE', `/tokens/${token.id}`, { session })).statusCode).toBe(204);
    expect((await call()).statusCode).toBe(401);
    const records = test.store.audit.list(2).reverse();
    expect(records).toMatchObject([
      {
        ...{ source: 'panel', tokenName: null, action: 'token.create', target: 'laptop' },
        ...{ outcome: 'succeeded', input: { name: 'laptop', scope: 'deploy' } },
      },
      { source: 'panel', action: 'token.revoke', target: 'laptop', outcome: 'succeeded' },
    ]);
    expect(JSON.stringify(records)).not.toContain(value);
  });

  it('follow the rules of the admin CLI for names and scopes', async () => {
    const test = testPanel();
    const session = await test.signedIn();
    await create(test, session, { name: 'laptop', scope: 'read' });

    const duplicate = await create(test, session, { name: 'laptop', scope: 'deploy' });
    expect([duplicate.statusCode, duplicate.json().error.code]).toEqual([409, 'conflict']);
    for (const body of [{ name: PASSWORD, scope: 'read' }, { name: 'ci', scope: 'admin' }, {}]) {
      expect((await create(test, session, body)).statusCode).toBe(400);
    }
    expect(test.store.tokens.list()).toHaveLength(1);
    const [, , wrongName, taken] = test.store.audit.list();
    expect(taken).toMatchObject({ target: 'laptop', outcome: 'failed', status: 409 });
    // A password typed in the wrong field is not kept.
    expect(wrongName).toMatchObject({ target: '(invalid name)', outcome: 'failed', input: null });
  });

  it('revoke only the token that was shown, not another with its name', async () => {
    const test = testPanel();
    const session = await test.signedIn();
    const tokens = new TokenService(test.store, test.clock);
    const shown = tokens.create('laptop', 'read').record;
    tokens.revoke('laptop');
    const later = tokens.create('laptop', 'deploy').record;

    for (const id of [shown.id, 99, PASSWORD.replaceAll(' ', '-')]) {
      const answer = await test.send('DELETE', `/tokens/${id}`, { session });
      expect(answer.statusCode).toBe(404);
    }

    expect(test.store.tokens.get(later.id)?.revokedAt).toBeNull();
    expect(test.store.audit.list(3).map((r) => [r.target, r.outcome])).toEqual([
      ['(unknown token)', 'failed'],
      ['(unknown token)', 'failed'],
      ['laptop', 'failed'],
    ]);
  });
});

describe('audit route', () => {
  it('gives the newest records first, in pages that stay the same while others arrive', async () => {
    const test = testPanel();
    const session = await test.signedIn();
    const add = (target: string) =>
      test.store.audit.append({
        ...{ time: '2026-01-01T00:00:00.000Z', source: 'api', tokenName: 'agent', status: 403 },
        ...{ action: 'app.deploy', target, outcome: 'denied', input: { note: 'not shown' } },
      });
    for (let i = 1; i <= 99; i++) add(`app-${i}`);
    const page = async (query: string) => {
      const answer = await test.send('GET', `/audit${query}`, { session });
      expect(answer.body).not.toContain('not shown');
      return AuditPageSchema.parse(answer.json());
    };

    const first = await page('');
    add('app-100');
    const second = await page(`?before=${first.older}`);

    expect(first.events).toHaveLength(50);
    expect(first.events[0]).toEqual({
      ...{ id: 100, time: '2026-01-01T00:00:00.000Z', source: 'api', tokenName: 'agent' },
      ...{ action: 'app.deploy', target: 'app-99', outcome: 'denied' },
    });
    expect(second.events[0]?.target).toBe('app-49');
    expect(second.events.at(-1)?.action).toBe('owner.set_password');
    expect(second.older).toBeNull();
    expect((await test.send('GET', '/audit?before=x', { session })).statusCode).toBe(400);
  });
});
