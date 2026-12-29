import type { AuditEvent, ClientToken } from '@its-hosted/contracts';
import { vi } from 'vitest';

export interface Call {
  method: string;
  path: string;
  authorization: string | undefined;
  body: unknown;
}

type Answer = [status: number, body?: unknown];
type Handler = (call: Call) => Answer | Promise<Answer>;

export const refusal = (code: string, more: object = {}) => ({
  error: { code, message: 'Text of the server, which the panel does not show.', ...more },
});

export const SESSION = 'ihs_session-one';

export const TOKEN: ClientToken = {
  ...{ id: 7, name: 'laptop', scope: 'deploy', lastUsedAt: null, revokedAt: null },
  createdAt: '2026-01-02T03:04:05.000Z',
};

export const EVENT: AuditEvent = {
  ...{ id: 1, time: '2026-01-02T03:04:05.000Z', source: 'api', tokenName: 'laptop' },
  ...{ action: 'app.deploy', target: 'blog', outcome: 'denied' },
};

/**
 * Stands for the routes of the owner. A test replaces the answers it is about. Requests to routes without an answer fail
 * the test, and so do requests to anything but a path of the panel's own origin.
 */
export function fakeServer(handlers: Record<string, Handler> = {}) {
  const calls: Call[] = [];
  const routes: Record<string, Handler> = {
    'GET /server': () => [
      200,
      {
        ...{ version: '1.2.3', uptimeSeconds: 2 * 86_400 + 3 * 3600 + 59 },
        memory: { freeBytes: 1.5 * 1024 ** 3, totalBytes: 4 * 1024 ** 3 },
        disk: { freeBytes: 10 * 1024 ** 3, totalBytes: 50 * 1024 ** 3 },
      },
    ],
    'GET /tokens': () => [200, { tokens: [] }],
    'GET /audit': () => [200, { events: [], older: null }],
    'DELETE /session': () => [204],
    ...handlers,
  };
  vi.stubGlobal('fetch', async (path: string, init: RequestInit): Promise<Response> => {
    const headers = init.headers as Record<string, string>;
    const call: Call = {
      method: init.method ?? 'GET',
      path: path.replace(/^\/panel\/v1/, ''),
      authorization: headers['authorization'],
      body: init.body === undefined ? undefined : JSON.parse(init.body as string),
    };
    if (!path.startsWith('/panel/v1/')) throw new Error(`Unexpected request to ${path}`);
    calls.push(call);
    const handler = routes[`${call.method} ${call.path.replace(/[?].*/, '')}`];
    if (handler === undefined) throw new Error(`Unexpected request to ${path}`);
    const [status, body] = await handler(call);
    return new Response(body === undefined ? null : JSON.stringify(body), { status });
  });
  return { calls, routes };
}
