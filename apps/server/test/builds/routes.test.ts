import { describe, expect, it } from 'vitest';
import { newBuildId } from '../../src/builds/service.js';
import { DEFAULT_SOURCE_LIMITS } from '../../src/config.js';
import { tempDir, testServer } from '../helpers.js';
import { FakeBuilder, INSTANCE_ID } from './fakes.js';

function setup() {
  const server = testServer([], {
    sources: { dir: tempDir(), limits: DEFAULT_SOURCE_LIMITS },
    builds: {
      builder: new FakeBuilder(),
      instanceId: INSTANCE_ID,
      settings: { concurrency: 1, minFreeDiskBytes: 0 },
    },
  });
  const id = newBuildId();
  const time = server.clock.now().toISOString();
  server.store.builds.insert({
    id,
    app: 'shop',
    release: 'r1',
    service: 'web',
    sourceId: `src_${'0'.repeat(32)}`,
    context: 'web',
    dockerfile: 'Dockerfile',
    image: `its-hosted-${INSTANCE_ID}/shop_web:r1`,
    createdBy: 'laptop',
    createdAt: time,
  });
  server.store.builds.markRunning(id, time);
  server.store.builds.finish(
    id,
    {
      status: 'failed',
      finishedAt: time,
      errorCode: 'build_failed',
      errorMessage: 'The build failed.',
      failure: {
        service: 'web',
        step: '[build 3/5] RUN pnpm build',
        lines: ['x'],
        untrusted: true,
      },
    },
    { text: '#8 [build 3/5] RUN pnpm build\nx\n', omittedBytes: 0 },
  );
  return { ...server, id };
}

describe('build routes', () => {
  it('returns a failed build with its failure and its full log, marked untrusted', async () => {
    const { app, bearer, id } = setup();
    const authorization = bearer('reader', 'read');

    const build = await app.inject({ url: `/v1/builds/${id}`, headers: { authorization } });
    expect(build.statusCode).toBe(200);
    expect(build.json()).toMatchObject({
      build: {
        id,
        service: 'web',
        status: 'failed',
        error: { code: 'build_failed' },
        failure: { step: '[build 3/5] RUN pnpm build', lines: ['x'], untrusted: true },
      },
    });

    const log = await app.inject({ url: `/v1/builds/${id}/log`, headers: { authorization } });
    expect(log.json()).toEqual({
      log: {
        buildId: id,
        status: 'failed',
        untrusted: true,
        text: '#8 [build 3/5] RUN pnpm build\nx\n',
        omittedBytes: 0,
      },
    });
  });

  it('needs a token and answers 404 for unknown or malformed ids', async () => {
    const { app, bearer, id } = setup();
    expect((await app.inject({ url: `/v1/builds/${id}/log` })).statusCode).toBe(401);
    const authorization = bearer('reader', 'read');
    for (const url of [`/v1/builds/${newBuildId()}/log`, '/v1/builds/..%2Fetc/log']) {
      const response = await app.inject({ url, headers: { authorization } });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toEqual({
        error: { code: 'not_found', message: 'There is no build with this id.' },
      });
    }
  });
});
