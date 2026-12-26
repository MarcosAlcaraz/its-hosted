import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Operation, ReleaseState } from '@its-hosted/contracts';
import { describe, expect, it, onTestFinished } from 'vitest';
import { requestDeletion } from '../../src/apps/deletion.js';
import { RECOVERY_RETRY_MS } from '../../src/apps/service.js';
import { STOP_SECONDS } from '../../src/apps/runtime.js';
import { STOP_TIMEOUT_MS } from '../../src/start.js';
import { EngineError } from '../../src/engine/errors.js';
import { LABELS } from '../../src/engine/labels.js';
import { MIGRATIONS } from '../../src/store/migrations.js';
import { Store } from '../../src/store/store.js';
import {
  before,
  containers,
  isServed,
  never,
  newWorld,
  releases,
  startApps,
  stateOf,
  until,
  type AppsServer,
} from './harness.js';

/** An app that only works in the background. */
const JOBS = `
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
`;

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
    await until(third.timer, () => third.store.routing.listRoutedApps().length === 1);
    const [app] = third.store.routing.listRoutedApps();
    expect(app?.routes[0]?.upstream.network).not.toBe(oldNetwork);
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
      server.store.routing.listRoutedApps().length === 1;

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

  it('takes the traffic from a release before it creates it again, until its checks pass', async () => {
    const first = await startApps();
    await first.live();
    first.crash();
    const [container] = await first.engine.listContainers({ service: 'web' });
    await first.engine.removeContainer(container?.id ?? '', { force: true });
    expect(isServed(first)).toBe(true);

    const served: string[] = [];
    const checked = Promise.withResolvers<void>();
    const second = await startApps({
      world: first.world,
      prepare: ({ engine, prober }) => {
        const note = (step: string) => () => {
          if (JSON.stringify(first.caddy.running).includes('"app-shop"')) served.push(step);
        };
        before(engine, 'removeContainer', note('remove'));
        before(engine, 'createService', note('create'));
        before(engine, 'startContainer', note('start'));
        prober.failing.add('api');
        prober.onCheck = () => checked.promise;
      },
    });
    // The checks have not answered yet: the new containers run, and nobody reaches them.
    await until(second.timer, () => second.prober.checks.length === 2);
    expect(await containers(second)).toEqual(['r1 api running', 'r1 web running']);
    expect(isServed(second)).toBe(false);
    // One of them fails, and they still get no traffic, whatever the gateway loads in the background.
    checked.resolve();
    await until(second.timer, () => second.prober.checks.length === 4);
    expect(isServed(second)).toBe(false);
    expect(second.store.routing.listRoutedApps()).toEqual([]);

    second.prober.failing.clear();
    await until(second.timer, () => isServed(second));
    expect(second.caddy.reaches('r1', 'web')).toBe(true);
    expect(served).toEqual([]);
  });

  it('checks a release it created again also when no service has a route', async () => {
    const first = await startApps();
    await first.live(JOBS);
    first.crash();
    const [container] = await first.engine.listContainers({ service: 'web' });
    await first.engine.removeContainer(container?.id ?? '', { force: true });

    const second = await startApps({
      world: first.world,
      prepare: ({ prober }) => void prober.failing.add('api'),
    });
    // It is not enough to check it once: it stays unchecked until it is healthy.
    await until(second.timer, () => second.prober.checks.length === 4);
    expect([...new Set(second.prober.checks)].sort()).toEqual(['http api/healthz', 'running web']);
    expect(second.store.apps.live('jobs')?.checked).toBe(false);
    second.prober.failing.clear();
    await until(second.timer, () => second.store.apps.live('jobs')?.checked === true);
  });

  it('creates containers again whose limits were changed, instead of starting them', async () => {
    const first = await startApps();
    await first.live();
    first.crash();
    const present = await first.engine.listContainers();
    for (const { id, service } of present) {
      const container = first.host.containers.get(id);
      if (container !== undefined) container.state = 'exited';
      const host = first.host.definitionOf(id)?.HostConfig;
      // Within what one service may have on this server.
      if (service === 'web' && host !== undefined) host.Memory = host.MemorySwap = 2 ** 30;
    }

    const second = await startApps({ world: first.world });
    await until(second.timer, () => second.store.apps.live('shop')?.checked === true);
    await until(second.timer, () => second.prober.checks.length === 2);
    await until(second.timer, () => isServed(second));
    const now = await second.engine.listContainers();
    expect(now.map(({ id }) => id)).not.toEqual(expect.arrayContaining([present[0]?.id]));
    const memory = await Promise.all(
      now.map(async ({ id }) => (await second.engine.inspectContainer(id)).resources.memoryMiB),
    );
    expect(memory.sort()).toEqual([100, 200]);
  });

  it.each([0, 300])(
    'keeps the memory of a start that was accepted during the recovery, with %i MiB reserved before',
    async (reserved) => {
      const first = await startApps();
      await first.live();
      await first.ended(
        (await first.post('/apps/shop/stop')).json<{ operation: Operation }>().operation,
      );
      const { id } = first.store.apps.live('shop') ?? { id: 0 };
      first.store.apps.setReserved(id, reserved);
      first.crash();

      const gate = Promise.withResolvers<void>();
      let stopping = 0;
      const second = await startApps({
        world: first.world,
        prepare: ({ engine }) =>
          before(engine, 'stopContainer', () => {
            stopping += 1;
            return gate.promise;
          }),
      });
      await until(second.timer, () => stopping === 2, 0);
      const response = await second.post('/apps/shop/start');
      expect(response.statusCode).toBe(202);
      gate.resolve();
      const { operation } = response.json<{ operation: Operation }>();
      expect(await second.ended(operation)).toMatchObject({ status: 'succeeded' });
      expect(await containers(second)).toEqual(['r1 api running', 'r1 web running']);
      expect(second.store.apps.reservedMiB()).toBe(300);
    },
  );

  it('keeps the images of a deploy that was accepted during the recovery', async () => {
    const first = await startApps();
    await first.live();
    first.crash();
    first.host.addContainer({
      state: 'exited',
      labels: { [LABELS.instance]: first.engine.instanceId, [LABELS.app]: 'shop' },
    });
    const gate = Promise.withResolvers<void>();
    let removing = false;
    const second = await startApps({
      world: first.world,
      prepare: ({ engine }) =>
        before(engine, 'removeContainer', () => {
          removing = true;
          return gate.promise;
        }),
    });
    await until(second.timer, () => removing, 0);
    const operation = await second.deploy();
    const built = (): boolean =>
      second.store.builds
        .idsOfRelease('shop', 'r2')
        .every((id) => second.store.builds.get(id)?.status === 'succeeded');
    await until(second.timer, built, 0);
    gate.resolve();
    expect(await second.ended(operation)).toMatchObject({ status: 'succeeded' });
  });

  it('undoes what Docker did for a killed process after the apps were compared', async () => {
    const first = await startApps();
    await first.live();
    await first.ended(
      (await first.post('/apps/shop/stop')).json<{ operation: Operation }>().operation,
    );
    const gate = Promise.withResolvers<void>();
    let starting = 0;
    const start = first.engine.startContainer.bind(first.engine);
    first.engine.startContainer = async (...args) => {
      starting += 1;
      await gate.promise;
      await start(...args);
      // Nobody is there any more to get the answer.
      return never();
    };
    await first.post('/apps/shop/start');
    await until(first.timer, () => starting === 2, 0);
    first.crash();

    const second = await startApps({ world: first.world });
    await until(second.timer, () => second.store.apps.reservedMiB() === 0);
    gate.resolve();
    const running = (): boolean =>
      [...second.host.containers.values()].some(
        ({ labels, state }) => labels[LABELS.app] === 'shop' && state === 'running',
      );
    await until(second.timer, running, 0);
    await until(second.timer, () => !running());
    expect(await containers(second)).toEqual(['r1 api exited', 'r1 web exited']);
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

describe('an upgrade of the database', () => {
  /** Copies the data of `source` into a new database with a schema that a server of an earlier version made. */
  function copyToSchema(schema: string, source: string, target: string): void {
    const db = new DatabaseSync(target);
    db.exec(readFileSync(new URL(`./databases/${schema}`, import.meta.url), 'utf8'));
    db.exec('PRAGMA foreign_keys = OFF');
    db.prepare('ATTACH ? AS source').run(source);
    const tables = db
      .prepare(
        "SELECT name FROM main.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      )
      .all() as { name: string }[];
    for (const { name } of tables) {
      const columns = (db.prepare(`PRAGMA main.table_info(${name})`).all() as { name: string }[])
        .map((column) => column.name)
        .join(', ');
      db.exec(`INSERT INTO main.${name} (${columns}) SELECT ${columns} FROM source.${name}`);
    }
    db.close();
  }

  const DIGEST = `sha256:${'d'.repeat(64)}`;

  /**
   * Version 6 exists with and without the columns that version 7 needs. Only a server that had them could store whether
   * the live release passed its checks; one that did not, or that had not checked it yet, leaves it to be checked again.
   */
  it.each([
    { schema: 'version-6.sql', stored: 1, checked: false, digest: null },
    { schema: 'version-6-with-columns.sql', stored: 0, checked: false, digest: DIGEST },
    { schema: 'version-6-with-columns.sql', stored: 1, checked: true, digest: DIGEST },
  ])(
    'from $schema, where checked was $stored, recovers the live release, keeps its traffic and deploys',
    async ({ schema, stored, checked, digest }) => {
      const world = newWorld();
      const current = join(world.dir, 'current.db');
      const earlier = join(world.dir, 'earlier.db');
      const open = (path: string): Store => {
        const store = Store.open(path);
        onTestFinished(() => store.close());
        return store;
      };
      const first = await startApps({ world: { ...world, store: open(current) } });
      await first.live();
      await first.live();
      const present = (await first.engine.listContainers()).map(({ id }) => id);
      await first.app.close();
      // A container that ended meanwhile, so there is something to recover.
      const web = present[0] === undefined ? undefined : world.host.containers.get(present[0]);
      if (web === undefined) throw new Error('No container.');
      web.state = 'exited';
      const db = new DatabaseSync(current);
      db.prepare("UPDATE releases SET checked = ? WHERE state = 'live'").run(stored);
      db.prepare('UPDATE builds SET image_digest = ?').run(DIGEST);
      const builds = db.prepare('SELECT id FROM builds').all() as { id: string }[];
      db.close();
      copyToSchema(schema, current, earlier);

      const store = open(earlier);
      expect(store.schemaVersion).toBe(MIGRATIONS.length);
      expect(store.apps.live('shop')).toMatchObject({ name: 'r2', checked });
      expect(builds).toHaveLength(4);
      for (const { id } of builds) expect(store.builds.get(id)?.imageDigest).toBe(digest);
      const second = await startApps({ world: { ...world, store } });
      await until(second.timer, () => store.apps.live('shop')?.checked === true);
      let turns = 0;
      await until(second.timer, () => ++turns > 200);

      expect(second.prober.checks).toEqual(checked ? [] : ['http web', 'http api/healthz']);
      expect(second.caddy.reaches('r2', 'web')).toBe(true);
      expect((await second.engine.listContainers()).map(({ id }) => id)).toEqual(present);
      expect(await containers(second)).toEqual(['r2 api running', 'r2 web running']);
      expect(await second.live()).toBe('r3');
    },
  );
});

describe('a stop of the server', () => {
  it('waits for a change that Docker is still making, so the next start finds all of it', async () => {
    const first = await startApps();
    await first.live();
    const gate = Promise.withResolvers<void>();
    let creating = 0;
    before(first.engine, 'createService', () => {
      creating += 1;
      return gate.promise;
    });
    await first.deploy();
    await until(first.timer, () => creating === 1, 0);

    let closed = false;
    const closing = first.app.close().then(() => (closed = true));
    let turns = 0;
    await until(first.timer, () => ++turns > 200);
    expect(closed).toBe(false);
    gate.resolve();
    await closing;

    // Nothing else was sent to Docker, and what was created is known.
    expect(creating).toBe(1);
    expect(await containers(first)).toEqual(['r1 api running', 'r1 web running', 'r2 web created']);
    expect(first.store.apps.releases('shop')[0]?.containers.size).toBe(1);
    const second = await startApps({ world: first.world });
    await until(second.timer, () => second.store.apps.reservedMiB() === 300);
    expect(await containers(second)).toEqual(['r1 api running', 'r1 web running']);
    expect((await second.engine.listNetworks()).map(({ release }) => release)).toEqual(['r1']);
  });

  it('has time for a container that takes as long as it may to end', () => {
    expect(STOP_SECONDS * 1000).toBeLessThan(STOP_TIMEOUT_MS);
  });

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
