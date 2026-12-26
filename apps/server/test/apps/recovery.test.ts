import type { Operation, ReleaseState } from '@its-hosted/contracts';
import { describe, expect, it } from 'vitest';
import { requestDeletion } from '../../src/apps/deletion.js';
import { RECOVERY_RETRY_MS } from '../../src/apps/service.js';
import { EngineError } from '../../src/engine/errors.js';
import { LABELS } from '../../src/engine/labels.js';
import {
  containers,
  never,
  releases,
  startApps,
  stateOf,
  until,
  type AppsServer,
} from './harness.js';

describe('a restart after a crash', () => {
  /** Makes the server hang in one state of the next deploy, where the test then ends the process. */
  const crashes: { state: ReleaseState; hang: (server: AppsServer) => void }[] = [
    { state: 'building', hang: ({ builder }) => void (builder.onBuild = never) },
    {
      state: 'starting',
      hang: ({ engine }) => {
        // Docker creates the second container, but the server ends before it can record it.
        const create = engine.createService.bind(engine);
        let created = 0;
        engine.createService = async (spec) => {
          const container = await create(spec);
          return ++created === 2 ? never() : container;
        };
      },
    },
    { state: 'probing', hang: ({ prober }) => void (prober.onCheck = never) },
    {
      state: 'switching',
      hang: ({ caddy, store }) => {
        // Caddy runs the new routes, but the server ends before it stores them.
        const run = async (config: unknown): Promise<void> => {
          if (stateOf(store) !== 'switching') return;
          caddy.running = structuredClone(config);
          await never();
        };
        caddy.beforeLoad = run;
      },
    },
  ];

  it.each(crashes)(
    'in state $state fails the release, cleans it up and keeps the previous one',
    async ({ state, hang }) => {
      const first = await startApps();
      await first.live();
      const live = first.caddy.running;
      const before = (await first.engine.listContainers()).map(({ id }) => id);
      hang(first);
      const operation = await first.deploy();
      let steady = 0;
      await until(first.timer, () => stateOf(first.store) === state && ++steady > 50, 0);
      if (state !== 'building') expect(first.host.networks.size).toBe(2);
      first.crash();
      first.caddy.beforeLoad = async () => {};

      const second = await startApps({ world: first.world });

      // The client can read what happened at once.
      const ended = await second.get(`/operations/${operation.id}`);
      expect(ended.json()).toMatchObject({
        operation: { status: 'failed', error: { code: 'interrupted' } },
      });
      expect((await second.get('/apps/shop')).json()).toMatchObject({
        app: {
          state: 'running',
          release: 'r1',
          releases: [{ name: 'r2', state: 'failed', error: { code: 'interrupted' } }, {}],
        },
      });
      await until(second.timer, () => second.store.apps.reservedMiB() === 300);
      expect((await second.engine.listContainers()).map(({ id }) => id)).toEqual(before);
      expect((await second.engine.listNetworks()).map(({ release }) => release)).toEqual(['r1']);
      expect((await second.engine.listImages()).every(({ release }) => release === 'r1')).toBe(
        true,
      );
      expect(second.caddy.running).toEqual(live);
      expect(second.builder.jobs).toEqual([]);
      // The app is not busy any more.
      expect(await second.live()).toBe('r3');
    },
  );

  it('during the drain keeps the new release and removes the old one', async () => {
    const first = await startApps();
    await first.live();
    await first.deploy();
    await until(first.timer, () => first.store.apps.live('shop')?.name === 'r2', 0);
    first.crash();

    const second = await startApps({ world: first.world });
    await until(second.timer, () => second.store.apps.reservedMiB() === 300);
    expect(releases(second.store)).toEqual(['r2 live', 'r1 retired']);
    expect(await containers(second)).toEqual(['r2 api running', 'r2 web running']);
  });

  it('starts the containers of running apps again, and creates those that are gone', async () => {
    const first = await startApps();
    await first.live();
    first.crash();
    for (const container of first.host.containers.values()) {
      if (container.labels[LABELS.app] !== undefined) container.state = 'exited';
    }
    const second = await startApps({ world: first.world });
    await until(second.timer, () =>
      [...second.host.containers.values()].every(({ state }) => state === 'running'),
    );
    expect(second.prober.checks).toEqual([]);
    second.crash();

    // Somebody removed a container with Docker.
    const web = (await second.engine.listContainers({ service: 'web' }))[0];
    await second.engine.removeContainer(web?.id ?? '', { force: true });
    const oldNetwork = second.store.apps.live('shop')?.networkId;
    const third = await startApps({ world: first.world });
    await until(third.timer, () => third.prober.checks.length === 2);
    await until(third.timer, () => {
      const [app] = third.store.routing.listRoutedApps();
      return app?.routes[0]?.upstream.network !== oldNetwork;
    });
    expect(await containers(third)).toEqual(['r1 api running', 'r1 web running']);
    expect(releases(third.store)).toEqual(['r1 live']);
  });

  it('gives a release it had to create again its traffic once it is healthy, however long that takes', async () => {
    const first = await startApps();
    await first.live();
    first.crash();
    const [container] = await first.engine.listContainers({ service: 'web' });
    await first.engine.removeContainer(container?.id ?? '', { force: true });
    const routed = (server: AppsServer): boolean =>
      server.store.routing
        .listRoutedApps()
        .every(({ app, routes }) =>
          routes.every(
            ({ upstream }) => upstream.network === server.store.apps.live(app)?.networkId,
          ),
        );

    // The server ends again after it created them, before it could load the new routes.
    const second = await startApps({
      world: first.world,
      prepare: ({ prober }) => (prober.onCheck = never),
    });
    await until(second.timer, () => second.prober.checks.length === 2);
    expect(routed(second)).toBe(false);
    second.crash();

    // Then a service is not healthy at first, for example because its database starts later.
    const third = await startApps({
      world: first.world,
      prepare: ({ prober }) => void prober.failing.add('api'),
    });
    await until(third.timer, () => third.prober.checks.length === 2);
    third.prober.failing.clear();
    await until(third.timer, () => routed(third));
    expect(await containers(third)).toEqual(['r1 api running', 'r1 web running']);
    expect(third.store.apps.get('shop')?.state).toBe('running');
  });

  it('never starts a container that only carries the labels of the app', async () => {
    const first = await startApps();
    await first.live();
    first.crash();
    const planted = first.host.addContainer({
      state: 'exited',
      labels: {
        [LABELS.instance]: first.engine.instanceId,
        [LABELS.app]: 'shop',
        [LABELS.release]: 'r1',
        [LABELS.service]: 'web',
      },
    });
    const second = await startApps({ world: first.world });
    await until(second.timer, () => !second.host.hasContainer(planted));
    expect(await containers(second)).toEqual(['r1 api running', 'r1 web running']);
  });

  it('keeps a stopped app stopped, with its address', async () => {
    const first = await startApps();
    await first.live();
    const address = 'http://127.0.0.1:20000/';
    const stopped = await first.ended(
      (await first.post('/apps/shop/stop')).json<{ operation: Operation }>().operation,
    );
    expect(stopped).toMatchObject({ status: 'succeeded', result: { release: 'r1' } });
    expect(first.caddy.reaches('r1', 'web')).toBe(false);
    expect(await containers(first)).toEqual(['r1 api exited', 'r1 web exited']);
    expect(first.store.apps.reservedMiB()).toBe(0);
    first.crash();

    const second = await startApps({ world: first.world });
    await until(second.timer, () => second.timer.now().getTime() > Date.parse('2026-01-01T00:02'));
    expect(await containers(second)).toEqual(['r1 api exited', 'r1 web exited']);
    expect((await second.get('/apps')).json()).toEqual({
      apps: [{ name: 'shop', state: 'stopped', address, release: 'r1' }],
    });

    const started = await second.ended(
      (await second.post('/apps/shop/start')).json<{ operation: Operation }>().operation,
    );
    expect(started).toMatchObject({ status: 'succeeded', result: { address } });
    expect(await containers(second)).toEqual(['r1 api running', 'r1 web running']);
    expect(second.prober.checks).toHaveLength(2);
    expect(second.caddy.reaches('r1', 'web')).toBe(true);
    expect(second.store.apps.reservedMiB()).toBe(300);
  });

  it('finishes a deletion that had begun', async () => {
    const first = await startApps();
    await first.live();
    first.engine.removeContainer = never;
    const id = requestDeletion(first.store, first.timer, 'shop');
    await until(first.timer, () => first.store.apps.get('shop')?.state === 'deleting');
    first.crash();
    expect(first.store.operations.get(id)?.status).toBe('running');

    const second = await startApps({ world: first.world });
    await until(second.timer, () => second.store.apps.get('shop') === undefined);
    expect(await containers(second)).toEqual([]);
    expect(second.store.routing.portOf('shop')).toBeUndefined();
    expect(second.store.audit.list().map(({ action, outcome }) => `${action} ${outcome}`)).toEqual(
      expect.arrayContaining(['app.delete succeeded']),
    );
  });

  it('tries again when Docker does not answer', async () => {
    const first = await startApps();
    await first.live();
    first.prober.onCheck = never;
    await first.deploy();
    await until(first.timer, () => stateOf(first.store) === 'probing', 0);
    first.crash();

    const second = await startApps({
      world: first.world,
      prepare: ({ engine }) => {
        const list = engine.listContainers.bind(engine);
        engine.listContainers = async () => {
          engine.listContainers = list;
          throw new EngineError('engine_failed', 'Docker does not answer.');
        };
      },
    });
    await until(second.timer, () => second.store.apps.reservedMiB() === 300);
    expect(second.log.text()).toContain('app work failed');
    expect(await containers(second)).toEqual(['r1 api running', 'r1 web running']);
  });
});

describe('a stop of the server', () => {
  it('does not wait for a recovery that is behind a running deploy', async () => {
    const server = await startApps();
    await server.live();
    server.engine.removeContainer = async () => {
      throw new EngineError('engine_failed', 'Docker is busy.');
    };
    await server.live();
    server.prober.onCheck = never;
    await server.deploy();
    await until(server.timer, () => stateOf(server.store) === 'probing');
    // Time for the server to try the clean-up again, which waits for the deploy.
    const later = server.timer.now().getTime() + 2 * RECOVERY_RETRY_MS;
    await until(server.timer, () => server.timer.now().getTime() > later);

    await server.app.close();

    expect(releases(server.store)[0]).toBe('r3 probing');
  });

  it('ends a running deploy at once and leaves the clean-up to the next start', async () => {
    const first = await startApps();
    await first.live();
    first.prober.onCheck = never;
    const operation = await first.deploy();
    await until(first.timer, () => stateOf(first.store) === 'probing', 0);
    const present = await containers(first);
    const time = first.timer.now();

    await first.app.close();

    expect(first.timer.now()).toEqual(time);
    expect(first.store.operations.get(operation.id)).toMatchObject({
      status: 'failed',
      errorCode: 'interrupted',
    });
    expect(releases(first.store)).toEqual(['r2 probing', 'r1 live']);
    expect(await containers(first)).toEqual(present);
    expect(first.log.text()).toBe('');

    const second = await startApps({ world: first.world });
    await until(second.timer, () => second.store.apps.reservedMiB() === 300);
    expect(releases(second.store)).toEqual(['r2 failed', 'r1 live']);
    expect(await containers(second)).toEqual(['r1 api running', 'r1 web running']);
  });
});
