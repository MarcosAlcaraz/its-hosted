import {
  AppStatusSchema,
  EPHEMERAL_DATA_NOTICE,
  ReleaseFailedResultSchema,
  ReleaseResultSchema,
  type ReleaseFailedResult,
  type Operation,
  type ReleaseState,
} from '@its-hosted/contracts';
import { describe, expect, it } from 'vitest';
import { requestDeletion } from '../../src/apps/deletion.js';
import { DEFAULT_DRAIN_MS, RECOVERY_RETRY_MS } from '../../src/apps/service.js';
import { EngineError } from '../../src/engine/errors.js';
import { GatewayError } from '../../src/gateway/errors.js';
import {
  before,
  containers,
  failing,
  MANIFEST,
  never,
  releases,
  startApps,
  stateOf,
  until,
  type AppsServer,
} from './harness.js';

/** The networks of an app, by release. */
async function networks(server: AppsServer): Promise<string[]> {
  return (await server.engine.listNetworks({ app: 'shop' })).map(({ release }) => release).sort();
}

/** The images of an app, by release and service. */
async function images(server: AppsServer): Promise<string[]> {
  return (await server.engine.listImages({ app: 'shop' }))
    .map(({ release, service }) => `${release} ${service}`)
    .sort();
}

describe('a deploy', () => {
  it('builds, starts, probes and switches, and gives the private address', async () => {
    const server = await startApps();
    const seen = new Set<ReleaseState | undefined>();
    const load = server.caddy.beforeLoad;
    server.builder.onBuild = async () => void seen.add(stateOf(server.store));
    server.prober.onCheck = async () => {
      seen.add(stateOf(server.store));
      // The candidate gets no traffic while it is checked.
      expect(server.store.routing.listRoutedApps()).toEqual([]);
    };
    server.caddy.beforeLoad = async (config) => {
      seen.add(stateOf(server.store));
      await load(config);
    };

    const operation = await server.ended(await server.deploy());

    expect(operation).toMatchObject({ kind: 'app.deploy', target: 'shop', status: 'succeeded' });
    expect(ReleaseResultSchema.parse(operation.result)).toEqual({
      app: 'shop',
      release: 'r1',
      address: 'http://127.0.0.1:20000/',
      notices: [EPHEMERAL_DATA_NOTICE],
    });
    expect([...seen]).toEqual(['building', 'probing', 'switching', 'live']);
    expect(server.prober.checks.sort()).toEqual(['http api/healthz', 'http web']);
    expect(server.caddy.reaches('r1', 'web')).toBe(true);

    const response = await server.get('/apps/shop');
    const status = AppStatusSchema.parse(response.json<{ app: unknown }>().app);
    expect(status).toMatchObject({
      name: 'shop',
      state: 'running',
      release: 'r1',
      address: 'http://127.0.0.1:20000/',
      operation: null,
      services: [
        { name: 'web', route: '/', port: 8080, state: 'running', resources: { memoryMiB: 100 } },
        { name: 'api', route: '/api', port: 9000, state: 'running', resources: { memoryMiB: 200 } },
      ],
    });
    // The configuration of a service is not repeated, not even the public part.
    expect(response.body).not.toContain('production');
  });

  it('keeps the previous release for the drain, then removes its containers and network', async () => {
    const server = await startApps();
    await server.live();
    const operation = await server.deploy();
    await until(server.timer, () => server.store.apps.live('shop')?.name === 'r2', 0);
    const switched = server.timer.now().getTime();
    expect(await containers(server)).toEqual([
      'r1 api running',
      'r1 web running',
      'r2 api running',
      'r2 web running',
    ]);

    expect(await server.ended(operation)).toMatchObject({ status: 'succeeded' });
    expect(server.timer.now().getTime() - switched).toBeGreaterThanOrEqual(DEFAULT_DRAIN_MS);
    expect(await containers(server)).toEqual(['r2 api running', 'r2 web running']);
    expect(await networks(server)).toEqual(['r2']);
    // Its images stay for a rollback.
    expect(await images(server)).toEqual(['r1 api', 'r1 web', 'r2 api', 'r2 web']);
    expect(releases(server.store)).toEqual(['r2 live', 'r1 retired']);
  });

  it('keeps a worker without a port running and gives an app without routes no address', async () => {
    const server = await startApps();
    const operation = await server.ended(
      await server.deploy(`
name: jobs
services:
  api:
    path: api
    dockerfile: Dockerfile
    port: 9000
    health: /healthz
  web:
    path: web
    dockerfile: Dockerfile
`),
    );
    expect(operation).toMatchObject({ status: 'succeeded', result: { address: null } });
    expect(server.prober.checks.sort()).toEqual(['http api/healthz', 'running web']);
  });
});

describe('the image of a build', () => {
  /** Gives the tag and labels of the image that was just built to another one. Returns the id of that one. */
  const moveTag = (server: AppsServer, id: string): string => {
    const { tags = [], labels = {} } = server.host.images.get(id) ?? {};
    return server.host.addImage({ tags: tags.splice(0), labels });
  };

  it('is used by its own id, also when its tag was moved to another image after the build', async () => {
    const server = await startApps();
    const built: string[] = [];
    const planted: string[] = [];
    server.builder.onBuilt = (id) => {
      built.push(id);
      planted.push(moveTag(server, id));
    };
    await server.live();
    const images = [...(server.store.apps.live('shop')?.images.values() ?? [])];
    expect(images.sort()).toEqual(built.sort());
    const used = (await server.engine.listContainers()).map(({ image }) => image);
    expect(used.sort()).toEqual(built);
    expect(planted.some((id) => used.includes(id))).toBe(false);
  });

  it('is found by the digest of its manifest, which is its id in the containerd image store', async () => {
    const server = await startApps();
    const build = server.builder.build.bind(server.builder);
    server.builder.build = async (...args) => {
      const { imageId } = await build(...args);
      return { imageId: `sha256:${'c'.repeat(64)}`, imageDigest: imageId };
    };
    await server.live();
  });

  it.each([
    [
      'is gone, although another one has its tag and labels',
      (server: AppsServer, id: string) => {
        moveTag(server, id);
        server.host.images.delete(id);
      },
      'The image was built, but Docker does not have it.',
    ],
    [
      'does not carry the labels of the release',
      (server: AppsServer, id: string) => {
        const image = server.host.images.get(id);
        if (image !== undefined) image.labels['its-hosted.release'] = 'r1';
      },
      'The image that was built does not carry the labels of this release.',
    ],
  ])('is refused when it %s', async (_, change, reason) => {
    const server = await startApps();
    await server.live();
    const present = await containers(server);
    server.builder.onBuilt = (id) => change(server, id);
    const operation = await server.ended(await server.deploy());
    expect(operation).toMatchObject({
      status: 'failed',
      error: { code: 'engine_failed' },
      result: { failure: { reason } },
    });
    expect(await containers(server)).toEqual(present);
    expect(releases(server.store)).toEqual(['r2 failed', 'r1 live']);
  });
});

describe('a release that fails', () => {
  /** Makes the next release fail in one state. */
  const failures: {
    state: ReleaseState;
    fail: (server: AppsServer) => void;
    code: string;
    failure: Partial<ReleaseFailedResult['failure']>;
  }[] = [
    {
      state: 'building',
      fail: ({ builder }) => void builder.failing.add('api'),
      code: 'build_failed',
      failure: {
        service: 'api',
        reason: 'The build failed.',
        step: '[build 2/2] RUN pnpm build',
        lines: ['#5 [build 2/2] RUN pnpm build', 'compile error', '#5 ERROR: x'],
      },
    },
    {
      state: 'starting',
      fail: ({ engine }) => {
        const start = engine.startContainer.bind(engine);
        engine.startContainer = async (id) => {
          const { service } = await engine.inspectContainer(id);
          if (service === 'api') throw new EngineError('engine_failed', 'Docker refused.');
          return start(id);
        };
      },
      code: 'engine_failed',
      failure: { service: 'api', reason: 'Docker refused.', lines: [] },
    },
    {
      state: 'probing',
      fail: ({ prober, engine, host }) => {
        prober.failing.add('api');
        prober.onCheck = async (service) => {
          if (service !== 'api') return;
          const [container] = (await engine.listContainers({ service })).slice(-1);
          host.print(container?.id ?? '', 'listening\nError: no database\n');
        };
      },
      code: 'unhealthy',
      failure: {
        service: 'api',
        reason: 'The service did not become healthy. Last answer: HTTP 503.',
        lines: ['listening', 'Error: no database'],
      },
    },
    {
      state: 'switching',
      fail: ({ caddy, store }) => {
        caddy.beforeLoad = async () => {
          if (stateOf(store) !== 'switching') return;
          caddy.beforeLoad = async () => {};
          throw new GatewayError('GATEWAY_REJECTED', 'Caddy refused the configuration.');
        };
      },
      code: 'gateway_failed',
      failure: { service: null, reason: 'Caddy refused the configuration.', lines: [] },
    },
  ];

  it.each(failures)(
    'in state $state leaves the previous one serving, and only that',
    async ({ state, fail, code, failure }) => {
      const server = await startApps();
      await server.live();
      const before = {
        caddy: structuredClone(server.caddy.running),
        routes: server.store.routing.listRoutedApps(),
        containers: (await server.engine.listContainers()).map(({ id }) => id),
      };
      let reached: ReleaseState | undefined;
      const setFailed = server.store.apps.fail.bind(server.store.apps);
      server.store.apps.fail = (...args) => {
        reached = stateOf(server.store);
        return setFailed(...args);
      };
      fail(server);

      const operation = await server.ended(await server.deploy());

      expect(reached).toBe(state);
      expect(operation).toMatchObject({ status: 'failed', error: { code } });
      const result = ReleaseFailedResultSchema.parse(operation.result);
      expect(result).toMatchObject({ app: 'shop', release: 'r2', failure });
      if (failure.service) expect(operation.error?.message).toContain(`Service ${failure.service}`);

      expect(server.caddy.running).toEqual(before.caddy);
      expect(server.store.routing.listRoutedApps()).toEqual(before.routes);
      expect((await server.engine.listContainers()).map(({ id }) => id)).toEqual(before.containers);
      expect(await containers(server)).toEqual(['r1 api running', 'r1 web running']);
      expect(await networks(server)).toEqual(['r1']);
      expect(await images(server)).toEqual(['r1 api', 'r1 web']);
      expect(releases(server.store)).toEqual(['r2 failed', 'r1 live']);
      // Its memory is free again.
      expect(server.store.apps.reservedMiB()).toBe(300);
      // The status keeps the reason after the operation is forgotten.
      const status = await server.get('/apps/shop');
      expect(status.json()).toMatchObject({
        app: { state: 'running', releases: [{ name: 'r2', error: { code }, failure }, {}] },
      });
    },
  );

  it('leaves an app that was never live without an address, ready for another deploy', async () => {
    const server = await startApps();
    server.prober.failing.add('web');
    const operation = await server.ended(await server.deploy());
    expect(operation).toMatchObject({ status: 'failed', error: { code: 'unhealthy' } });
    expect((await server.get('/apps')).json()).toEqual({
      apps: [{ name: 'shop', state: 'not_deployed', address: null, release: null }],
    });
    expect(await containers(server)).toEqual([]);

    server.prober.failing.clear();
    await server.live();
  });

  it('says that a service ran out of memory or stopped, which the probe cannot see', async () => {
    const server = await startApps();
    server.prober.failing.add('api');
    server.prober.onCheck = async () => {
      for (const container of server.host.containers.values()) {
        if (container.labels['its-hosted.service'] === undefined) continue;
        container.state = 'exited';
        container.exitCode = 1;
      }
    };
    const operation = await server.ended(await server.deploy());
    expect(operation.error?.message).toContain(
      'Its container is not running (exited, exit code 1).',
    );
  });

  it('says how many networks are in use when Docker cannot create another one', async () => {
    const server = await startApps();
    await server.live();
    server.engine.createNetwork = async () => {
      throw new EngineError('engine_failed', 'Docker could not create a network.');
    };
    const operation = await server.ended(await server.deploy());
    expect(operation).toMatchObject({ status: 'failed', error: { code: 'engine_failed' } });
    expect(operation.error?.message).toContain('This installation has 1 release networks');
  });

  it('hides an error nobody expected and logs only its kind', async () => {
    const server = await startApps();
    server.engine.createNetwork = async () => {
      throw new Error('hunter2-do-not-repeat');
    };
    const operation = await server.ended(await server.deploy());
    expect(operation).toMatchObject({
      status: 'failed',
      error: { code: 'internal', message: 'The operation failed.' },
    });
    expect(releases(server.store)).toEqual(['r1 failed']);
    expect(server.log.text()).toContain('app work failed');
    expect(server.log.text()).not.toContain('hunter2');
    expect(JSON.stringify(operation)).not.toContain('hunter2');
  });

  it('keeps the new release live when the clean-up fails, says so, and tries again', async () => {
    const server = await startApps();
    await server.live();
    const remove = server.engine.removeContainer.bind(server.engine);
    server.engine.removeContainer = async () => {
      throw new EngineError('engine_failed', 'Docker is busy.');
    };
    const operation = await server.ended(await server.deploy());
    expect(operation).toMatchObject({ status: 'succeeded', result: { release: 'r2' } });
    expect((operation.result as { notices: string[] }).notices).toHaveLength(2);
    // Containers that may still run keep their memory.
    expect(server.store.apps.reservedMiB()).toBe(600);

    server.engine.removeContainer = remove;
    await until(server.timer, () => server.store.apps.reservedMiB() === 300);
    expect(await containers(server)).toEqual(['r2 api running', 'r2 web running']);
  });
});

describe('a store that fails for a while', () => {
  /** A server that has finished everything it does after a start. */
  const settled = async (): Promise<AppsServer> => {
    const server = await startApps();
    const later = server.timer.now().getTime() + 2 * RECOVERY_RETRY_MS;
    await until(server.timer, () => server.timer.now().getTime() > later);
    return server;
  };

  it('gives a failed release up later, with its reason, without a restart', async () => {
    const server = await settled();
    await server.live();
    const refusals = failing(3);
    before(server.store.apps, 'fail', refusals.step);
    server.prober.failing.add('api');

    const operation = await server.ended(await server.deploy());

    expect(operation).toMatchObject({ status: 'failed', error: { code: 'unhealthy' } });
    expect(releases(server.store)).toEqual(['r2 probing', 'r1 live']);
    server.prober.failing.clear();
    const early = await server.post('/apps/shop/deploy', { sourceId: server.source() });
    expect(early.statusCode).toBe(409);
    expect(early.json()).toMatchObject({ error: { code: 'conflict' } });

    await until(server.timer, () => server.store.apps.reservedMiB() === 300);
    expect(refusals.count()).toBe(4);
    expect(server.store.apps.releases('shop')[0]).toMatchObject({
      state: 'failed',
      errorCode: 'unhealthy',
      failure: { service: 'api' },
    });
    expect(await containers(server)).toEqual(['r1 api running', 'r1 web running']);
    expect(server.log.text()).not.toContain('hunter2');
    expect(await server.live()).toBe('r3');
  });

  it('gives up a release whose operation could not begin, and cancels its builds', async () => {
    const server = await settled();
    before(server.store.operations, 'claim', failing(1).step);
    server.builder.onBuild = never;

    const operation = await server.ended(await server.deploy());

    expect(operation).toMatchObject({ status: 'failed', error: { code: 'internal' } });
    await until(server.timer, () => server.store.apps.reservedMiB() === 0);
    expect(releases(server.store)).toEqual(['r1 failed']);
    await until(server.timer, () => server.store.builds.unfinishedInRelease('shop', 'r1') === 0);
    server.builder.onBuild = async () => {};
    expect(await server.live()).toBe('r2');
  });

  it.each(['clean-up', 'deletion'])(
    'waits for cancelled builds that still load their images before a %s ends',
    async (kind) => {
      const server = await settled();
      const { store, engine, host, builder, timer } = server;
      const unfinished = (): number => store.builds.unfinishedInRelease('shop', 'r1');
      const loading = Promise.withResolvers<void>();
      let building = 0;
      let cancelled = 0;
      builder.build = async (job, { signal }) => {
        building += 1;
        signal.addEventListener('abort', () => (cancelled += 1));
        await loading.promise;
        return { imageId: host.addImage({ tags: [job.image], labels: { ...job.labels } }) };
      };
      // The images load after Docker listed those of the app, unless the builds had ended by then.
      const list = engine.listImages.bind(engine);
      engine.listImages = async (filter) => {
        const images = await list(filter);
        await until(timer, () => unfinished() === 0, 0);
        return images;
      };
      before(store.operations, 'claim', failing(1).step);
      const { id } = await server.deploy();
      await until(timer, () => building === 2 && store.operations.get(id)?.status === 'failed', 0);
      if (kind === 'deletion') requestDeletion(store, timer, 'shop');

      await until(timer, () => cancelled === 2);
      // Time to list the images, for a clean-up that does not wait.
      let turns = 0;
      await until(timer, () => ++turns > 100, 0);
      loading.resolve();
      if (kind === 'deletion') await until(timer, () => store.apps.get('shop') === undefined);
      else await until(timer, () => store.apps.reservedMiB() === 0);

      expect(host.images.size).toBe(0);
      expect(store.builds.idsOfRelease('shop', 'r1')).toHaveLength(kind === 'deletion' ? 0 : 2);
    },
  );

  it('frees the memory of a start that could not begin', async () => {
    const server = await settled();
    await server.live();
    await server.ended(
      (await server.post('/apps/shop/stop')).json<{ operation: Operation }>().operation,
    );
    before(server.store.operations, 'claim', failing(1).step);
    const start = await server.post('/apps/shop/start');
    expect(server.store.apps.reservedMiB()).toBe(300);
    const { operation } = start.json<{ operation: Operation }>();
    expect(await server.ended(operation)).toMatchObject({ status: 'failed' });
    await until(server.timer, () => server.store.apps.reservedMiB() === 0);
    expect(await containers(server)).toEqual(['r1 api exited', 'r1 web exited']);
  });
});

describe('limits checked before anything changes', () => {
  it('refuses a second operation on an app, and names the running one', async () => {
    const server = await startApps();
    let finish = (): void => {};
    server.builder.onBuild = () => new Promise((resolve) => (finish = resolve));
    const running = await server.deploy();
    const sourceId = server.source();
    for (const [path, body] of [
      ['/apps/shop/deploy', { sourceId }],
      ['/apps/shop/rollback', {}],
      ['/apps/shop/stop', undefined],
      ['/apps/shop/start', undefined],
    ] as const) {
      const response = await server.post(path, body);
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({
        error: { code: 'app_busy', operationId: running.id },
      });
    }
    expect(releases(server.store)).toEqual(['r1 building']);
    expect((await server.get('/apps/shop')).json()).toMatchObject({
      app: { operation: { id: running.id, kind: 'app.deploy' } },
    });

    // Another app does not wait.
    const other = await server.post('/apps/blog/deploy', {
      sourceId: server.source(MANIFEST.replace('shop', 'blog')),
    });
    expect(other.statusCode).toBe(202);
    server.builder.onBuild = async () => {};
    await until(server.timer, () => server.builder.jobs.length >= 2);
    finish();
  });

  it('refuses a release that does not fit in the memory budget', async () => {
    const server = await startApps({ memoryBudgetMiB: 599 });
    await server.live();
    const jobs = server.builder.jobs.length;

    const response = await server.post('/apps/shop/deploy', { sourceId: server.source() });

    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({
      error: {
        code: 'insufficient_memory',
        message:
          'The release needs 300 MiB of memory, and 299 MiB of the 599 MiB for apps are free.',
      },
    });
    expect(releases(server.store)).toEqual(['r1 live']);
    expect(await containers(server)).toEqual(['r1 api running', 'r1 web running']);
    expect(server.builder.jobs).toHaveLength(jobs);
    // Nothing of a refused first deploy stays, not even the app and its port.
    const blog = await server.post('/apps/blog/deploy', {
      sourceId: server.source(MANIFEST.replace('shop', 'blog').replace('100', '400')),
    });
    expect(blog.json()).toMatchObject({ error: { code: 'insufficient_memory' } });
    expect(server.store.apps.get('blog')).toBeUndefined();
    expect(server.store.routing.portOf('blog')).toBeUndefined();
  });

  it('refuses a manifest that the engine or the gateway would refuse later', async () => {
    const server = await startApps();
    for (const [from, to, code] of [
      ['route: /api', 'route: /a/../b', 'invalid_manifest'],
      ['memoryMiB: 200', 'memoryMiB: 900000', 'limit_exceeded'],
      ['name: shop', 'name: other', 'invalid_manifest'],
    ] as const) {
      const response = await server.post('/apps/shop/deploy', {
        sourceId: server.source(MANIFEST.replace(from, to)),
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: { code } });
    }
    expect(server.store.apps.list()).toEqual([]);
  });
});
