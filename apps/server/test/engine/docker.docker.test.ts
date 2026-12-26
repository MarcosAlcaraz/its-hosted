import { randomBytes } from 'node:crypto';
import Docker from 'dockerode';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  DockerContainerEngine,
  LABELS,
  containerName,
  generateInstanceId,
  networkName,
  ownLabels,
  serviceAlias,
  type DockerClient,
} from '../../src/engine/index.js';
import { describeEngineContract, expectEngineError, type EngineFixtures } from './contract.js';

// Runs only under `pnpm test:docker`, on a disposable engine (see test/docker/guard.ts).
const IMAGE = 'busybox:1.37';
const COMMAND = ['sleep', '300'];
const docker = new Docker();

async function ensureImage(): Promise<void> {
  try {
    await docker.getImage(IMAGE).inspect();
  } catch {
    const stream = await docker.pull(IMAGE);
    await new Promise<void>((resolve, reject) => {
      docker.modem.followProgress(stream, (error) => (error ? reject(error) : resolve()));
    });
  }
}

async function exists(inspect: () => Promise<unknown>): Promise<boolean> {
  try {
    await inspect();
    return true;
  } catch (error) {
    if ((error as { statusCode?: number }).statusCode === 404) return false;
    throw error;
  }
}

async function ignoreMissing(action: () => Promise<unknown>): Promise<void> {
  try {
    await action();
  } catch (error) {
    if ((error as { statusCode?: number }).statusCode !== 404) throw error;
  }
}

function suffix(): string {
  return randomBytes(4).toString('hex');
}

/** Objects created outside the engine, removed after each test together with the engine's own objects. */
class HostObjects {
  readonly containers = new Set<string>();
  readonly networks = new Set<string>();
  readonly volumes = new Set<string>();
  readonly images = new Set<string>();

  async container(labels: Record<string, string> = {}, name?: string): Promise<string> {
    const container = await docker.createContainer({
      Image: IMAGE,
      Cmd: COMMAND,
      Labels: labels,
      ...(name ? { name } : {}),
    });
    this.containers.add(container.id);
    await container.start();
    return container.id;
  }

  async cleanup(instanceIds: string[]): Promise<void> {
    for (const instanceId of instanceIds) {
      const filters = { label: [`${LABELS.instance}=${instanceId}`] };
      for (const c of await docker.listContainers({ all: true, filters }))
        this.containers.add(c.Id);
      for (const n of await docker.listNetworks({ filters })) this.networks.add(n.Id);
      for (const v of (await docker.listVolumes({ filters })).Volumes ?? [])
        this.volumes.add(v.Name);
      for (const i of await docker.listImages({ filters })) this.images.add(i.Id);
    }
    for (const id of this.containers) {
      await ignoreMissing(() => docker.getContainer(id).remove({ force: true }));
    }
    for (const id of this.networks) await ignoreMissing(() => docker.getNetwork(id).remove());
    for (const name of this.volumes) await ignoreMissing(() => docker.getVolume(name).remove());
    for (const id of this.images) {
      await ignoreMissing(() => docker.getImage(id).remove({ force: true }));
    }
    this.containers.clear();
    this.networks.clear();
    this.volumes.clear();
    this.images.clear();
  }
}

beforeAll(ensureImage);

describeEngineContract('docker', async (): Promise<EngineFixtures> => {
  const instanceId = generateInstanceId();
  const engine = new DockerContainerEngine({ instanceId });
  const host = new HostObjects();

  return {
    engine,
    image: IMAGE,
    command: COMMAND,
    hostContainer: (labels) => host.container(labels),
    containerExists: (id) => exists(() => docker.getContainer(id).inspect()),
    hostNetwork: async (options = {}) => {
      const network = await docker.createNetwork({
        Name: options.name ?? `its-hosted-test-${suffix()}`,
        Labels: options.labels ?? {},
      });
      host.networks.add(network.id);
      return network.id;
    },
    networkExists: (id) => exists(() => docker.getNetwork(id).inspect()),
    removeHostNetwork: async (id) => {
      await docker.getNetwork(id).remove();
    },
    hostImage: async (labels = {}) => {
      // An image with labels, made the way a build would leave it: committed from a base image.
      const container = await docker.createContainer({ Image: IMAGE, Cmd: COMMAND });
      const label = Object.entries(labels)
        .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
        .join(' ');
      const committed = (await container.commit({
        repo: `its-hosted-test-${suffix()}`,
        tag: 'latest',
        ...(label ? { changes: `LABEL ${label}` } : {}),
      })) as { Id: string };
      await container.remove({ force: true });
      host.images.add(committed.Id);
      return committed.Id;
    },
    imageExists: (id) => exists(() => docker.getImage(id).inspect()),
    cleanup: () => host.cleanup([instanceId]),
  };
});

describe('DockerContainerEngine next to unrelated containers', () => {
  const instanceId = generateInstanceId();
  const engine = new DockerContainerEngine({ instanceId });
  const host = new HostObjects();

  afterEach(() => host.cleanup([instanceId]));

  it('never lists, changes or replaces a running container it did not create', async () => {
    // The unrelated container even uses the name the engine would choose for one of its services.
    const name = containerName(instanceId, 'shop', 'r1', 'web');
    const unrelated = await host.container({ 'com.example.owner': 'someone-else' }, name);
    await engine.createNetwork({ app: 'shop', release: 'r1' });

    expect(await engine.listContainers()).toEqual([]);
    await expectEngineError(engine.stopContainer(name), 'not_owned');
    await expectEngineError(engine.removeContainer(name, { force: true }), 'not_owned');
    await expectEngineError(engine.removeContainer(unrelated, { force: true }), 'not_owned');
    await expectEngineError(
      engine.createService({ app: 'shop', release: 'r1', service: 'web', image: IMAGE }),
      'conflict',
    );

    const info = await docker.getContainer(unrelated).inspect();
    expect(info.State.Running).toBe(true);
    expect(info.Config.Labels).toEqual({ 'com.example.owner': 'someone-else' });
  });
});

describe('DockerContainerEngine against changes on the host', () => {
  const instanceId = generateInstanceId();
  const host = new HostObjects();

  afterEach(() => host.cleanup([instanceId]));

  it('joins no network when the release network is replaced right before Docker starts', async () => {
    const release = { app: 'shop', release: 'r1' };
    const name = networkName(instanceId, 'shop', 'r1');
    let replacement = '';
    // The real client, except that the network is replaced after every engine check and before the start request.
    const client = new Proxy(docker, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key);
        if (typeof value !== 'function') return value;
        if (key !== 'getContainer') return value.bind(target) as unknown;
        return (id: string) => {
          const container = target.getContainer(id);
          return {
            inspect: () => container.inspect(),
            start: async () => {
              await target.getNetwork(name).remove();
              const labels = ownLabels(instanceId, release);
              replacement = (await target.createNetwork({ Name: name, Labels: labels })).id;
              return container.start() as Promise<unknown>;
            },
          };
        };
      },
    }) as unknown as DockerClient;
    const engine = new DockerContainerEngine({ instanceId, client });
    await engine.createNetwork(release);
    const { id } = await engine.createService({
      ...release,
      service: 'web',
      image: IMAGE,
      command: COMMAND,
    });

    await expectEngineError(engine.startContainer(id), 'not_found');

    expect(replacement).not.toBe('');
    const info = await docker.getContainer(id).inspect();
    expect(info.State.Running).toBe(false);
    const joined = Object.values(info.NetworkSettings.Networks).map((n) => n.NetworkID);
    expect(joined).not.toContain(replacement);
    const network = (await docker.getNetwork(replacement).inspect()) as { Containers?: object };
    expect(Object.keys(network.Containers ?? {})).toEqual([]);
  });

  it("never starts a container with copied labels that answers to another service's alias", async () => {
    const engine = new DockerContainerEngine({ instanceId });
    const network = await engine.createNetwork({ app: 'shop', release: 'r1' });
    const spec = { app: 'shop', release: 'r1', service: 'web', image: IMAGE, command: COMMAND };
    const definition = engine.policy.bindNetwork(engine.policy.build(spec), network.id);
    // Anyone with Docker access: the policy's own options and labels, plus the alias the gateway dials for `api`.
    const intruding = structuredClone(definition);
    const apiAlias = serviceAlias(instanceId, 'shop', 'r1', 'api');
    intruding.NetworkingConfig.EndpointsConfig[network.id]?.Aliases.push(apiAlias);
    const intruder = await docker.createContainer(intruding as Docker.ContainerCreateOptions);
    host.containers.add(intruder.id);
    const stored = await docker.getContainer(intruder.id).inspect();
    expect(Object.values(stored.NetworkSettings.Networks)[0]?.Aliases).toContain(apiAlias);

    await expectEngineError(engine.startContainer(intruder.id), 'unsafe_definition');
    expect((await docker.getContainer(intruder.id).inspect()).State.Running).toBe(false);

    // The same container with its own aliases starts: whatever Docker adds to the stored aliases is accepted.
    await docker.getContainer(intruder.id).remove({ force: true });
    const own = await docker.createContainer(definition as Docker.ContainerCreateOptions);
    host.containers.add(own.id);
    await engine.startContainer(own.id);
    expect((await docker.getContainer(own.id).inspect()).State.Running).toBe(true);
  });

  it("never starts a container with copied labels whose service label is another service's alias", async () => {
    const engine = new DockerContainerEngine({ instanceId });
    const network = await engine.createNetwork({ app: 'shop', release: 'r1' });
    const spec = { app: 'shop', release: 'r1', service: 'web', image: IMAGE, command: COMMAND };
    const definition = engine.policy.bindNetwork(engine.policy.build(spec), network.id);
    // Labels, name and aliases agree, as for a service named by the 60-character alias the gateway dials for `api`.
    const apiAlias = serviceAlias(instanceId, 'shop', 'r1', 'api');
    const intruding = structuredClone(definition);
    intruding.Labels[LABELS.service] = apiAlias;
    intruding.name = containerName(instanceId, 'shop', 'r1', apiAlias);
    const endpoint = intruding.NetworkingConfig.EndpointsConfig[network.id];
    if (endpoint === undefined) throw new Error('The definition has no endpoint.');
    endpoint.Aliases = [apiAlias, serviceAlias(instanceId, 'shop', 'r1', apiAlias)];
    const intruder = await docker.createContainer(intruding as Docker.ContainerCreateOptions);
    host.containers.add(intruder.id);
    const stored = await docker.getContainer(intruder.id).inspect();
    expect(Object.values(stored.NetworkSettings.Networks)[0]?.Aliases).toContain(apiAlias);

    const error = await expectEngineError(engine.startContainer(intruder.id), 'unsafe_definition');
    expect(error.message).not.toContain(apiAlias);
    expect((await docker.getContainer(intruder.id).inspect()).State.Running).toBe(false);
  });

  it('starts a service whose image declares a volume', async () => {
    const base = await docker.createContainer({ Image: IMAGE, Cmd: COMMAND });
    const image = (await base.commit({
      repo: `its-hosted-test-${suffix()}`,
      tag: 'latest',
      changes: 'VOLUME /data',
    })) as { Id: string };
    await base.remove({ force: true });
    host.images.add(image.Id);
    const engine = new DockerContainerEngine({ instanceId });
    await engine.createNetwork({ app: 'shop', release: 'r1' });
    const { id } = await engine.createService({
      app: 'shop',
      release: 'r1',
      service: 'web',
      image: image.Id,
      command: COMMAND,
    });

    await engine.startContainer(id);

    const info = await docker.getContainer(id).inspect();
    expect(info.State.Running).toBe(true);
    for (const mount of info.Mounts) host.volumes.add(mount.Name ?? '');
    expect(info.Mounts.map((mount) => mount.Destination)).toEqual(['/data']);
  });
});
