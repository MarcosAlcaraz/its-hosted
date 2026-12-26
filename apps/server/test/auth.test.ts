import { describe, expect, it } from 'vitest';
import type { RouteModule } from '../src/app.js';
import { testServer } from './helpers.js';

let deployments = 0;
const deployRoute: RouteModule = (v1) => {
  v1.post('/deploy', { config: { scope: 'deploy', action: 'app.deploy' } }, () => {
    deployments += 1;
    return { ok: true };
  });
};

describe('authentication', () => {
  it('answers 401 unauthorized without a token or with a malformed or unknown one', async () => {
    const { app } = testServer();
    const headers = [
      {},
      { authorization: 'Basic abc' },
      { authorization: 'Bearer not-a-token' },
      { authorization: `Bearer ih_${'A'.repeat(43)}` },
    ];

    for (const header of headers) {
      const response = await app.inject({ method: 'GET', url: '/v1/server', headers: header });
      expect(response.statusCode).toBe(401);
      expect(response.json().error.code).toBe('unauthorized');
    }
  });

  it('answers 403 forbidden to a read token on a deploy route, and nothing changes', async () => {
    const { app, store, bearer } = testServer([deployRoute]);
    const before = deployments;

    const response = await app.inject({
      method: 'POST',
      url: '/v1/deploy',
      headers: { authorization: bearer('viewer', 'read') },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe('forbidden');
    expect(deployments).toBe(before);
    expect(store.tokens.list().map((t) => t.lastUsedAt)).toEqual([null]);
  });

  it('lets a deploy token call read and deploy routes', async () => {
    const { app, bearer } = testServer([deployRoute]);
    const authorization = bearer('laptop', 'deploy');

    const read = await app.inject({ method: 'GET', url: '/v1/server', headers: { authorization } });
    const deploy = await app.inject({
      method: 'POST',
      url: '/v1/deploy',
      headers: { authorization },
    });

    expect(read.statusCode).toBe(200);
    expect(deploy.statusCode).toBe(200);
  });
});
