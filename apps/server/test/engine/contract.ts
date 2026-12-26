import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  EngineError,
  LABELS,
  generateInstanceId,
  networkName,
  ownLabels,
  ownVolumeLabels,
  type ContainerEngine,
  type EngineErrorCode,
  type ServiceSpec,
} from '../../src/engine/index.js';

export type VolumeLabels = Record<string, string> | ((name: string) => Record<string, string>);

export function resolveVolumeLabels(
  labels: VolumeLabels | undefined,
  name: string,
): Record<string, string> {
  return typeof labels === 'function' ? labels(name) : (labels ?? {});
}

/** What a contract run needs from an engine implementation and the host it runs on. */
export interface EngineFixtures {
  engine: ContainerEngine;
  /** An image that exists on the host and can run `command`. */
  image: string;
  /** A command that keeps the container running until it is stopped. */
  command: string[];
  /** Creates a container outside the engine and returns its id. */
  hostContainer(labels?: Record<string, string>): Promise<string>;
  containerExists(id: string): Promise<boolean>;
  /** Creates a network outside the engine and returns its id. */
  hostNetwork(options?: { name?: string; labels?: Record<string, string> }): Promise<string>;
  networkExists(id: string): Promise<boolean>;
  /** Removes a network outside the engine, as another program on the host could. */
  removeHostNetwork(id: string): Promise<void>;
  /** Creates a volume outside the engine and returns its name. Labels may depend on the name the fixture picks. */
  hostVolume(labels?: VolumeLabels): Promise<string>;
  volumeExists(name: string): Promise<boolean>;
  /** Creates an image outside the engine (as a build would) and returns its id. */
  hostImage(labels?: Record<string, string>): Promise<string>;
  imageExists(id: string): Promise<boolean>;
  cleanup(): Promise<void>;
}

export async function expectEngineError(
  promise: Promise<unknown>,
  code: EngineErrorCode,
): Promise<EngineError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error, `expected an EngineError with code ${code}`).toBeInstanceOf(EngineError);
  expect((error as EngineError).code).toBe(code);
  return error as EngineError;
}

/** The behaviour every `ContainerEngine` must have. Runs against the fake and, under `test:docker`, real Docker. */
export function describeEngineContract(name: string, setup: () => Promise<EngineFixtures>): void {
  describe(`ContainerEngine contract: ${name}`, () => {
    let f: EngineFixtures;
    let engine: ContainerEngine;
    let otherInstance: string;

    beforeEach(async () => {
      f = await setup();
      engine = f.engine;
      otherInstance = generateInstanceId();
    });

    afterEach(async () => {
      await f.cleanup();
    });

    const service = (overrides: Partial<ServiceSpec> = {}): ServiceSpec => ({
      app: 'shop',
      release: 'r1',
      service: 'web',
      image: f.image,
      command: f.command,
      ...overrides,
    });

    describe('networks', () => {
      it('creates, lists and removes a release network', async () => {
        const network = await engine.createNetwork({ app: 'shop', release: 'r1' });
        expect(network).toMatchObject({
          name: networkName(engine.instanceId, 'shop', 'r1'),
          app: 'shop',
          release: 'r1',
        });
        expect((await engine.listNetworks()).map((n) => n.id)).toEqual([network.id]);
        expect(await engine.listNetworks({ app: 'other' })).toEqual([]);

        await engine.removeNetwork(network.id);
        expect(await engine.listNetworks()).toEqual([]);
      });

      it('refuses to remove a network it does not own', async () => {
        const foreign = await f.hostNetwork();
        const other = await f.hostNetwork({ labels: ownLabels(otherInstance) });

        await expectEngineError(engine.removeNetwork(foreign), 'not_owned');
        await expectEngineError(engine.removeNetwork(other), 'not_owned');
        expect(await f.networkExists(foreign)).toBe(true);
        expect(await f.networkExists(other)).toBe(true);
      });

      it('keeps scopes apart whose parts would join to the same name', async () => {
        const first = await engine.createNetwork({ app: 'shop-api', release: 'r1' });
        await expectEngineError(
          engine.createService(service({ app: 'shop', release: 'api-r1' })),
          'not_found',
        );
        const second = await engine.createNetwork({ app: 'shop', release: 'api-r1' });
        expect(second.name).not.toBe(first.name);

        const a = await engine.createService(service({ app: 'shop-api', release: 'r1' }));
        const b = await engine.createService(service({ app: 'shop', release: 'api-r1' }));
        expect(a.name).not.toBe(b.name);

        await engine.createNetwork({ app: 'shop', release: 'r1' });
        const c = await engine.createService(service({ release: 'r1', service: 'api-web' }));
        await engine.createNetwork({ app: 'shop', release: 'r1-api' });
        const d = await engine.createService(service({ release: 'r1-api', service: 'web' }));
        expect(c.name).not.toBe(d.name);
        expect(await engine.listContainers()).toHaveLength(4);
      });

      it('refuses to remove a network that still has containers', async () => {
        const network = await engine.createNetwork({ app: 'shop', release: 'r1' });
        await engine.createService(service());
        await expectEngineError(engine.removeNetwork(network.id), 'conflict');
      });
    });

    describe('services', () => {
      beforeEach(async () => {
        await engine.createNetwork({ app: 'shop', release: 'r1' });
      });

      it('creates a container with the default limits', async () => {
        const created = await engine.createService(service());
        expect(created).toMatchObject({
          app: 'shop',
          release: 'r1',
          service: 'web',
          image: f.image,
          state: 'created',
        });

        const details = await engine.inspectContainer(created.id);
        expect(details.resources).toEqual({ memoryMiB: 512, cpus: 1, pids: 256 });
        expect(details).not.toHaveProperty('env');
      });

      it('applies requested resources within the maximum', async () => {
        const created = await engine.createService(
          service({ resources: { memoryMiB: 256, cpus: 0.5, pids: 128 } }),
        );
        const details = await engine.inspectContainer(created.id);
        expect(details.resources).toEqual({ memoryMiB: 256, cpus: 0.5, pids: 128 });
      });

      it('refuses more memory than the maximum and creates nothing', async () => {
        await expectEngineError(
          engine.createService(service({ resources: { memoryMiB: 1_000_000 } })),
          'limit_exceeded',
        );
        expect(await engine.listContainers()).toEqual([]);
      });

      it('refuses unsafe options and creates nothing', async () => {
        const unsafe = { ...service(), privileged: true } as unknown as ServiceSpec;
        await expectEngineError(engine.createService(unsafe), 'invalid_spec');
        expect(await engine.listContainers()).toEqual([]);
      });

      it('needs an existing release network', async () => {
        await expectEngineError(engine.createService(service({ release: 'r9' })), 'not_found');
      });

      it('refuses a release network it does not own', async () => {
        await f.hostNetwork({ name: networkName(engine.instanceId, 'shop', 'r2') });
        await expectEngineError(engine.createService(service({ release: 'r2' })), 'not_owned');
        expect(await engine.listContainers()).toEqual([]);
      });

      it('refuses a network under the release name that carries another release', async () => {
        await f.hostNetwork({
          name: networkName(engine.instanceId, 'shop', 'r2'),
          labels: ownLabels(engine.instanceId, { app: 'shop', release: 'r3' }),
        });
        await expectEngineError(engine.createService(service({ release: 'r2' })), 'not_owned');
        expect(await engine.listContainers()).toEqual([]);
      });

      it('refuses to start a container whose release network was replaced', async () => {
        const [original] = await engine.listNetworks({ app: 'shop', release: 'r1' });
        if (!original) throw new Error('the release network is missing');
        const created = await engine.createService(service());
        // Removed and created again under the same name, even with this release's labels.
        await f.removeHostNetwork(original.id);
        await f.hostNetwork({
          name: original.name,
          labels: ownLabels(engine.instanceId, { app: 'shop', release: 'r1' }),
        });

        await expectEngineError(engine.startContainer(created.id), 'conflict');
        expect((await engine.inspectContainer(created.id)).state).toBe('created');
      });

      it('starts, stops and removes a container', async () => {
        const created = await engine.createService(service());

        await engine.startContainer(created.id);
        expect((await engine.inspectContainer(created.id)).state).toBe('running');

        await engine.stopContainer(created.id, { timeoutSeconds: 1 });
        expect((await engine.inspectContainer(created.id)).state).toBe('exited');

        await engine.removeContainer(created.id);
        expect(await engine.listContainers()).toEqual([]);
        await expectEngineError(engine.inspectContainer(created.id), 'not_found');
      });

      it('removes a running container only with force', async () => {
        const created = await engine.createService(service());
        await engine.startContainer(created.id);

        await expectEngineError(engine.removeContainer(created.id), 'conflict');
        await engine.removeContainer(created.id, { force: true });
        expect(await engine.listContainers()).toEqual([]);
      });

      it('filters containers by app, release and service', async () => {
        const web = await engine.createService(service());
        await engine.createService(service({ service: 'api' }));

        expect((await engine.listContainers({ service: 'web' })).map((c) => c.id)).toEqual([
          web.id,
        ]);
        expect(await engine.listContainers({ app: 'shop' })).toHaveLength(2);
        expect(await engine.listContainers({ release: 'r2' })).toEqual([]);
      });

      it('reports unknown containers as not found', async () => {
        await expectEngineError(engine.removeContainer('does-not-exist'), 'not_found');
      });
    });

    describe('objects it does not own', () => {
      it('refuses every change to a container without the label and leaves it untouched', async () => {
        const foreign = await f.hostContainer();

        await expectEngineError(engine.removeContainer(foreign, { force: true }), 'not_owned');
        await expectEngineError(engine.stopContainer(foreign), 'not_owned');
        await expectEngineError(engine.startContainer(foreign), 'not_owned');
        await expectEngineError(engine.inspectContainer(foreign), 'not_owned');
        expect(await f.containerExists(foreign)).toBe(true);
      });

      it('treats a container of another installation as foreign', async () => {
        const other = await f.hostContainer(
          ownLabels(otherInstance, { app: 'shop', release: 'r1', service: 'web' }),
        );

        await expectEngineError(engine.removeContainer(other, { force: true }), 'not_owned');
        await expectEngineError(engine.stopContainer(other), 'not_owned');
        expect(await f.containerExists(other)).toBe(true);
        expect(await engine.listContainers()).toEqual([]);
      });

      it('never lists unrelated objects', async () => {
        await engine.createNetwork({ app: 'shop', release: 'r1' });
        const own = await engine.createService(service());
        const ownVolume = await f.hostVolume((name) =>
          ownVolumeLabels(engine.instanceId, name, { app: 'shop' }),
        );
        const ownImage = await f.hostImage(
          ownLabels(engine.instanceId, { app: 'shop', release: 'r1', service: 'web' }),
        );

        await f.hostContainer();
        await f.hostContainer({ [LABELS.instance]: otherInstance });
        await f.hostNetwork();
        await f.hostNetwork({ labels: ownLabels(otherInstance, { app: 'shop', release: 'r1' }) });
        await f.hostVolume();
        await f.hostVolume(ownLabels(otherInstance));
        await f.hostVolume(ownLabels(engine.instanceId, { app: 'shop' }));
        await f.hostImage(ownLabels(otherInstance));

        expect((await engine.listContainers()).map((c) => c.id)).toEqual([own.id]);
        expect((await engine.listNetworks()).map((n) => n.app)).toEqual(['shop']);
        expect(await engine.listVolumes()).toEqual([{ name: ownVolume, app: 'shop' }]);
        const images = await engine.listImages();
        expect(images.map((i) => i.id)).toEqual([ownImage]);
        expect(images[0]).toMatchObject({ app: 'shop', release: 'r1', service: 'web' });
      });
    });

    describe('volumes and images', () => {
      it('removes own volumes and refuses foreign ones', async () => {
        const own = await f.hostVolume((name) => ownVolumeLabels(engine.instanceId, name));
        const foreign = await f.hostVolume();
        const other = await f.hostVolume((name) => ownVolumeLabels(otherInstance, name));
        // The instance label alone is not enough: Docker could not filter the deletion on this volume's name.
        const unnamed = await f.hostVolume(ownLabels(engine.instanceId, { app: 'shop' }));
        const misnamed = await f.hostVolume(ownVolumeLabels(engine.instanceId, 'another-volume'));

        await engine.removeVolume(own);
        expect(await f.volumeExists(own)).toBe(false);
        for (const name of [foreign, other, unnamed, misnamed]) {
          await expectEngineError(engine.removeVolume(name), 'not_owned');
          expect(await f.volumeExists(name)).toBe(true);
        }
      });

      it('removes no volume while another volume carries the same labels', async () => {
        const own = await f.hostVolume((name) => ownVolumeLabels(engine.instanceId, name));
        // A copy made with the labels of the first volume: one deletion filtered on them would take both.
        const copy = await f.hostVolume(ownVolumeLabels(engine.instanceId, own));

        await expectEngineError(engine.removeVolume(own), 'conflict');
        await expectEngineError(engine.removeVolume(copy), 'not_owned');
        expect(await f.volumeExists(own)).toBe(true);
        expect(await f.volumeExists(copy)).toBe(true);
      });

      it('removes own images and refuses foreign ones', async () => {
        const own = await f.hostImage(ownLabels(engine.instanceId, { app: 'shop' }));
        const foreign = await f.hostImage();
        const other = await f.hostImage(ownLabels(otherInstance));

        await engine.removeImage(own);
        expect(await f.imageExists(own)).toBe(false);
        await expectEngineError(engine.removeImage(foreign), 'not_owned');
        await expectEngineError(engine.removeImage(other), 'not_owned');
        expect(await f.imageExists(foreign)).toBe(true);
        expect(await f.imageExists(other)).toBe(true);
      });
    });
  });
}
