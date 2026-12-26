import { randomBytes } from 'node:crypto';
import type Docker from 'dockerode';
import { describe, expect, it } from 'vitest';
import {
  DockerContainerEngine,
  LABELS,
  generateInstanceId,
  networkName,
  ownLabels,
  ownVolumeLabels,
  type DockerClient,
} from '../../src/engine/index.js';
import { expectEngineError } from './contract.js';

interface StubObject {
  id: string;
  name: string;
  labels: Record<string, string> | null;
  running?: boolean;
  /** For containers: the network named in the host config. For networks: attached running containers. */
  network?: string;
  /** For containers: the stored endpoints, keyed by network name, as `docker inspect` reports them. */
  endpoints?: Record<string, { NetworkID?: string }>;
  containers?: string[];
  /** For containers: the host config Docker stored, as `docker inspect` reports it. */
  hostConfig?: Record<string, unknown>;
  /** For containers: the mounts Docker resolved. */
  mounts?: unknown[];
  /** For volumes: a container uses it, so a prune skips it. */
  inUse?: boolean;
}

/** What Docker stores for a created container: the options sent, defaults for the rest, normalized capabilities. */
function storedHostConfig(options: Docker.ContainerCreateOptions): Record<string, unknown> {
  const sent = options.HostConfig ?? {};
  return {
    Binds: null,
    VolumesFrom: null,
    Devices: [],
    DeviceRequests: null,
    DeviceCgroupRules: null,
    PidMode: '',
    UTSMode: '',
    UsernsMode: '',
    CgroupParent: '',
    VolumeDriver: '',
    ...sent,
    CapAdd: (sent.CapAdd ?? []).map((capability: string) => `CAP_${capability}`),
  };
}

function networkId(): string {
  return randomBytes(32).toString('hex');
}

class HttpError extends Error {
  constructor(readonly statusCode: number) {
    super(`(HTTP code ${statusCode}) docker says something with a SECRET_VALUE`);
  }
}

/**
 * A Docker client that keeps objects in maps and records every call that changes something. Listings ignore filters,
 * like a daemon that does not understand them, so the engine's own label check is what the tests see.
 */
class StubDocker implements DockerClient {
  readonly containers: StubObject[] = [];
  readonly networks: StubObject[] = [];
  readonly volumes: StubObject[] = [];
  readonly images: StubObject[] = [];
  readonly changes: string[] = [];
  readonly listOptions: unknown[] = [];
  readonly created: Docker.ContainerCreateOptions[] = [];
  readonly imageRemoveOptions: unknown[] = [];
  failWith: unknown = null;
  /** Runs after a network is inspected, to change the host between the engine's check and its next call. */
  afterNetworkInspect: (() => void) | null = null;
  /** Runs after a volume is inspected, to change the host between the engine's check and its next call. */
  afterVolumeInspect: (() => void) | null = null;
  readonly pruneOptions: unknown[] = [];
  /** Ids of the networks that started containers joined. */
  readonly joined: string[] = [];

  private find(list: StubObject[], idOrName: string): StubObject {
    if (this.failWith) throw this.failWith;
    const found = list.find((o) => o.id === idOrName || o.name === idOrName);
    if (!found) throw new HttpError(404);
    return found;
  }

  async createContainer(options: Docker.ContainerCreateOptions) {
    this.created.push(options);
    // Like Docker, the network is resolved by id or name when the container is created.
    const mode = options.HostConfig?.NetworkMode ?? 'default';
    const network = this.networks.find((n) => n.id === mode || n.name === mode);
    if (!network) throw new HttpError(404);
    this.changes.push(`create container ${options.name}`);
    const id = `c${this.containers.length}`;
    // Like Docker, the endpoint is stored under the network name, keeping the NetworkID that was sent (if any).
    const sent = Object.values(options.NetworkingConfig?.EndpointsConfig ?? {})[0];
    this.containers.push({
      id,
      name: options.name ?? id,
      labels: options.Labels ?? {},
      network: mode,
      endpoints: { [network.name]: { NetworkID: sent?.NetworkID ?? '' } },
      hostConfig: storedHostConfig(options),
      mounts: [],
    });
    return { id };
  }

  getContainer(idOrName: string) {
    return {
      inspect: async () => {
        const c = this.find(this.containers, idOrName);
        return {
          Id: c.id,
          Name: `/${c.name}`,
          State: { Status: c.running ? 'running' : 'created', Running: !!c.running },
          Config: { Labels: c.labels, Image: 'img' },
          HostConfig: { ...c.hostConfig, NetworkMode: c.network ?? 'default' },
          Mounts: c.mounts ?? [],
          NetworkSettings: { Networks: c.endpoints ?? {} },
        } as unknown as Docker.ContainerInspectInfo;
      },
      start: async () => {
        // Like Docker: each endpoint is looked up by its NetworkID, or by its key (the name) when the id is empty.
        const c = this.find(this.containers, idOrName);
        const joined = Object.entries(c.endpoints ?? {}).map(([key, endpoint]) => {
          const target = endpoint.NetworkID || key;
          const network = this.networks.find((n) => n.id === target || n.name === target);
          if (!network) throw new HttpError(404);
          return network.id;
        });
        this.changes.push(`start ${idOrName}`);
        this.joined.push(...joined);
      },
      stop: async () => void this.changes.push(`stop ${idOrName}`),
      remove: async () => void this.changes.push(`remove container ${idOrName}`),
    };
  }

  async listContainers(options?: Docker.ContainerListOptions) {
    this.listOptions.push(options);
    return this.containers.map(
      (c) =>
        ({
          Id: c.id,
          Names: [`/${c.name}`],
          Image: 'img',
          State: 'running',
          Labels: c.labels ?? {},
          HostConfig: { NetworkMode: c.network ?? 'default' },
        }) as unknown as Docker.ContainerInfo,
    );
  }

  async createNetwork(options: Docker.NetworkCreateOptions) {
    this.changes.push(`create network ${options.Name}`);
    const id = networkId();
    this.networks.push({ id, name: options.Name, labels: options.Labels ?? {} });
    return { id };
  }

  getNetwork(idOrName: string) {
    return {
      inspect: async () => {
        const n = this.find(this.networks, idOrName);
        const containers = Object.fromEntries((n.containers ?? []).map((c) => [c, {}]));
        this.afterNetworkInspect?.();
        return {
          Id: n.id,
          Name: n.name,
          Labels: n.labels,
          Containers: containers,
        } as unknown as Docker.NetworkInspectInfo;
      },
      remove: async () => void this.changes.push(`remove network ${idOrName}`),
    };
  }

  async listNetworks(options?: Docker.NetworkListOptions) {
    this.listOptions.push(options);
    return this.networks.map(
      (n) => ({ Id: n.id, Name: n.name, Labels: n.labels }) as unknown as Docker.NetworkInspectInfo,
    );
  }

  getVolume(name: string) {
    return {
      inspect: async () => {
        const v = this.find(this.volumes, name);
        this.afterVolumeInspect?.();
        return { Name: v.name, Labels: v.labels } as unknown as Docker.VolumeInspectInfo;
      },
    };
  }

  /** Like Docker: deletes every unused volume whose labels match all `label` filters, and reports their names. */
  async pruneVolumes(options: { filters: { label: string[]; all: ['true'] } }) {
    if (this.failWith) throw this.failWith;
    this.pruneOptions.push(options);
    const matches = (v: StubObject) =>
      options.filters.label.every((selector) => {
        const [key = '', value] = selector.split('=');
        return v.labels?.[key] === value;
      });
    const deleted = this.volumes.filter((v) => !v.inUse && matches(v));
    for (const v of deleted) {
      this.volumes.splice(this.volumes.indexOf(v), 1);
      this.changes.push(`remove volume ${v.name}`);
    }
    return { VolumesDeleted: deleted.map((v) => v.name) };
  }

  async listVolumes(options?: Docker.VolumeListOptions) {
    this.listOptions.push(options);
    return {
      Volumes: this.volumes.map(
        (v) => ({ Name: v.name, Labels: v.labels }) as unknown as Docker.VolumeInspectInfo,
      ),
    };
  }

  getImage(name: string) {
    return {
      inspect: async () => {
        const i = this.find(this.images, name);
        return { Id: i.id, Config: { Labels: i.labels } } as unknown as Docker.ImageInspectInfo;
      },
      remove: async (options: unknown) => {
        this.imageRemoveOptions.push(options);
        this.changes.push(`remove image ${name}`);
      },
    };
  }

  async listImages(options?: Docker.ListImagesOptions) {
    this.listOptions.push(options);
    return this.images.map(
      (i) => ({ Id: i.id, RepoTags: [i.name], Labels: i.labels }) as unknown as Docker.ImageInfo,
    );
  }
}

function setup() {
  const client = new StubDocker();
  const instanceId = generateInstanceId();
  const engine = new DockerContainerEngine({ instanceId, client });
  const other = generateInstanceId();
  return { client, engine, instanceId, other };
}

const spec = { app: 'shop', release: 'r1', service: 'web', image: 'shop-web:1' };

describe('DockerContainerEngine ownership', () => {
  it('refuses every change to a container without the label and sends no change', async () => {
    const { client, engine } = setup();
    client.containers.push({ id: 'foreign', name: 'db', labels: null, running: true });

    await expectEngineError(engine.removeContainer('foreign', { force: true }), 'not_owned');
    await expectEngineError(engine.removeContainer('db'), 'not_owned');
    await expectEngineError(engine.stopContainer('foreign'), 'not_owned');
    await expectEngineError(engine.startContainer('foreign'), 'not_owned');
    await expectEngineError(engine.inspectContainer('foreign'), 'not_owned');
    expect(client.changes).toEqual([]);
  });

  it('treats objects of another installation as foreign', async () => {
    const { client, engine, other } = setup();
    const labels = ownLabels(other, { app: 'shop', release: 'r1', service: 'web' });
    client.containers.push({ id: 'c', name: 'c', labels, running: false });
    client.networks.push({ id: 'n', name: networkName(other, 'shop', 'r1'), labels });
    client.volumes.push({ id: 'v', name: 'v', labels });
    client.images.push({ id: 'sha256:i', name: 'shop-web:1', labels });

    await expectEngineError(engine.removeContainer('c'), 'not_owned');
    await expectEngineError(engine.removeNetwork('n'), 'not_owned');
    await expectEngineError(engine.removeVolume('v'), 'not_owned');
    await expectEngineError(engine.removeImage('shop-web:1'), 'not_owned');
    expect(client.changes).toEqual([]);
  });

  it('refuses foreign networks, volumes and images', async () => {
    const { client, engine } = setup();
    client.networks.push({ id: 'n', name: 'bridge', labels: {} });
    client.volumes.push({ id: 'v', name: 'data', labels: null });
    client.images.push({ id: 'sha256:i', name: 'postgres:17', labels: {} });

    await expectEngineError(engine.removeNetwork('bridge'), 'not_owned');
    await expectEngineError(engine.removeVolume('data'), 'not_owned');
    await expectEngineError(engine.removeImage('postgres:17'), 'not_owned');
    expect(client.changes).toEqual([]);
  });

  it('refuses to create a service on a release network it does not own', async () => {
    const { client, engine, instanceId } = setup();
    client.networks.push({ id: 'n', name: networkName(instanceId, 'shop', 'r1'), labels: {} });

    await expectEngineError(engine.createService(spec), 'not_owned');
    expect(client.changes).toEqual([]);
  });

  it('acts on the inspected id, not on the name it was given', async () => {
    const { client, engine, instanceId } = setup();
    const labels = ownLabels(instanceId, { app: 'shop', release: 'r1', service: 'web' });
    client.containers.push({ id: 'abc123', name: 'web', labels, running: true });
    client.volumes.push({ id: 'v', name: 'data', labels: ownVolumeLabels(instanceId, 'data') });

    await engine.stopContainer('web');
    await engine.removeContainer('web', { force: true });
    await engine.removeVolume('data');
    expect(client.changes).toEqual([
      'stop abc123',
      'remove container abc123',
      'remove volume data',
    ]);
  });

  it('drops foreign objects from listings even when Docker ignores the label filter', async () => {
    const { client, engine, instanceId, other } = setup();
    const mine = ownLabels(instanceId, { app: 'shop', release: 'r1', service: 'web' });
    client.containers.push(
      { id: 'mine', name: 'mine', labels: mine },
      { id: 'foreign', name: 'foreign', labels: null },
      { id: 'other', name: 'other', labels: ownLabels(other, { app: 'shop' }) },
    );
    client.networks.push(
      { id: 'n1', name: 'mine', labels: mine },
      { id: 'n2', name: 'bridge', labels: {} },
    );
    client.volumes.push(
      { id: 'v1', name: 'mine', labels: ownVolumeLabels(instanceId, 'mine') },
      { id: 'v2', name: 'x', labels: null },
      { id: 'v3', name: 'unnamed', labels: mine },
    );
    client.images.push(
      { id: 'i1', name: 'mine:1', labels: mine },
      { id: 'i2', name: 'busybox:1', labels: {} },
    );

    expect((await engine.listContainers()).map((c) => c.id)).toEqual(['mine']);
    expect((await engine.listNetworks()).map((n) => n.id)).toEqual(['n1']);
    expect((await engine.listVolumes()).map((v) => v.name)).toEqual(['mine']);
    expect((await engine.listImages()).map((i) => i.id)).toEqual(['i1']);
    for (const options of client.listOptions) {
      expect(options).toMatchObject({
        filters: { label: expect.arrayContaining([`its-hosted.instance=${instanceId}`]) },
      });
    }
  });
});

describe('DockerContainerEngine requests', () => {
  it('creates the release network with the ownership labels', async () => {
    const { client, engine, instanceId } = setup();
    const network = await engine.createNetwork({ app: 'shop', release: 'r1' });

    expect(network.name).toBe(networkName(instanceId, 'shop', 'r1'));
    expect(client.networks[0]?.labels).toEqual(
      ownLabels(instanceId, { app: 'shop', release: 'r1' }),
    );
    await expectEngineError(engine.createNetwork({ app: 'shop', release: 'r1' }), 'conflict');
  });

  it('sends the policy definition and nothing when the policy refuses', async () => {
    const { client, engine } = setup();
    await engine.createNetwork({ app: 'shop', release: 'r1' });
    client.changes.length = 0;

    await expectEngineError(
      engine.createService({ ...spec, resources: { memoryMiB: 100_000 } }),
      'limit_exceeded',
    );
    expect(client.changes).toEqual([]);

    const created = await engine.createService(spec);
    expect(created).toMatchObject({ app: 'shop', service: 'web', state: 'created' });
    expect(client.changes).toEqual([`create container ${created.name}`]);
  });

  it('removes an image without pruning its untagged parents', async () => {
    const { client, engine, instanceId } = setup();
    client.images.push({ id: 'sha256:i', name: 'shop-web:1', labels: ownLabels(instanceId) });

    await engine.removeImage('shop-web:1');
    expect(client.changes).toEqual(['remove image sha256:i']);
    expect(client.imageRemoveOptions).toEqual([{ noprune: true }]);
  });

  it('creates the container on the inspected network id, not on its name', async () => {
    const { client, engine, instanceId } = setup();
    const network = await engine.createNetwork({ app: 'shop', release: 'r1' });

    await engine.createService(spec);
    const sent = client.created[0];
    expect(sent?.HostConfig?.NetworkMode).toBe(network.id);
    expect(Object.keys(sent?.NetworkingConfig?.EndpointsConfig ?? {})).toEqual([network.id]);
    expect(sent?.Labels).toMatchObject({
      ...ownLabels(instanceId, { app: 'shop', release: 'r1', service: 'web' }),
      [LABELS.network]: network.id,
    });
  });

  it('fails safely when the network is replaced between its check and the creation', async () => {
    const { client, engine } = setup();
    const original = await engine.createNetwork({ app: 'shop', release: 'r1' });
    client.afterNetworkInspect = () => {
      client.networks.splice(0, client.networks.length, {
        id: networkId(),
        name: original.name,
        labels: {},
      });
      client.afterNetworkInspect = null;
    };
    client.changes.length = 0;

    await expectEngineError(engine.createService(spec), 'not_found');
    expect(client.created.map((options) => options.HostConfig?.NetworkMode)).toEqual([original.id]);
    expect(client.changes).toEqual([]);
    expect(client.containers).toEqual([]);
  });

  it('refuses to start a container whose release network was replaced', async () => {
    const { client, engine, instanceId } = setup();
    const original = await engine.createNetwork({ app: 'shop', release: 'r1' });
    const created = await engine.createService(spec);
    // The network is removed and created again under the same name, even with this release's labels.
    client.networks.splice(0, client.networks.length, {
      id: networkId(),
      name: original.name,
      labels: ownLabels(instanceId, { app: 'shop', release: 'r1' }),
    });
    client.changes.length = 0;

    await expectEngineError(engine.startContainer(created.id), 'conflict');
    expect(client.changes).toEqual([]);
  });

  it('refuses to start a container that Docker would attach to another network', async () => {
    const { client, engine } = setup();
    const network = await engine.createNetwork({ app: 'shop', release: 'r1' });
    const created = await engine.createService(spec);
    const container = client.containers.find((c) => c.id === created.id);
    if (!container) throw new Error('the stub did not store the container');
    container.endpoints = { [network.name]: { NetworkID: networkId() } };
    client.changes.length = 0;

    await expectEngineError(engine.startContainer(created.id), 'conflict');
    expect(client.changes).toEqual([]);

    container.endpoints = { [network.name]: { NetworkID: network.id } };
    await engine.startContainer(created.id);
    expect(client.changes).toEqual([`start ${created.id}`]);
    expect(client.joined).toEqual([network.id]);
  });

  it('refuses a container bound to its release network by name only', async () => {
    const { client, engine } = setup();
    const network = await engine.createNetwork({ app: 'shop', release: 'r1' });
    const created = await engine.createService(spec);
    const container = client.containers.find((c) => c.id === created.id);
    if (!container) throw new Error('the stub did not store the container');
    client.changes.length = 0;

    // Docker would look up either of these by name at start, and could find a network created after the check.
    for (const [mode, endpointId] of [
      [network.name, network.id],
      [network.id, ''],
      [network.name, ''],
    ] as const) {
      container.network = mode;
      container.endpoints = { [network.name]: { NetworkID: endpointId } };
      await expectEngineError(engine.startContainer(created.id), 'conflict');
    }
    container.endpoints = {};
    container.network = network.id;
    await expectEngineError(engine.startContainer(created.id), 'conflict');
    expect(client.changes).toEqual([]);
  });

  it('never joins a network that replaces the release network after its check', async () => {
    const { client, engine, instanceId } = setup();
    const original = await engine.createNetwork({ app: 'shop', release: 'r1' });
    const created = await engine.createService(spec);
    const replacement = networkId();
    client.afterNetworkInspect = () => {
      client.networks.splice(0, client.networks.length, {
        id: replacement,
        name: original.name,
        labels: ownLabels(instanceId, { app: 'shop', release: 'r1' }),
      });
      client.afterNetworkInspect = null;
    };
    client.changes.length = 0;

    // The check passes on the original network; Docker then looks up the pinned id, which no longer exists.
    await expectEngineError(engine.startContainer(created.id), 'not_found');
    expect(client.changes).toEqual([]);
    expect(client.joined).toEqual([]);
  });

  it('refuses to remove a running container without force, or a network with containers', async () => {
    const { client, engine, instanceId } = setup();
    const labels = ownLabels(instanceId, { app: 'shop', release: 'r1', service: 'web' });
    client.containers.push({ id: 'c', name: 'c', labels, running: true });
    client.networks.push({ id: 'n', name: 'n', labels, containers: ['c'] });

    client.containers.push({ id: 'd', name: 'd', labels, running: false, network: 'm' });
    client.networks.push({ id: 'm', name: 'm', labels });

    await expectEngineError(engine.removeContainer('c'), 'conflict');
    await expectEngineError(engine.removeNetwork('n'), 'conflict');
    await expectEngineError(engine.removeNetwork('m'), 'conflict');
    expect(client.changes).toEqual([]);
  });
});

describe('DockerContainerEngine volume removal', () => {
  it('lets Docker delete only the unused volume carrying this installation and volume name', async () => {
    const { client, engine, instanceId } = setup();
    client.volumes.push(
      { id: 'data', name: 'data', labels: ownVolumeLabels(instanceId, 'data') },
      { id: 'logs', name: 'logs', labels: ownVolumeLabels(instanceId, 'logs') },
    );

    await engine.removeVolume('data');
    expect(client.pruneOptions).toEqual([
      {
        filters: {
          label: [`${LABELS.instance}=${instanceId}`, `${LABELS.volume}=data`],
          all: ['true'],
        },
      },
    ]);
    expect(client.changes).toEqual(['remove volume data']);
    expect(client.volumes.map((v) => v.name)).toEqual(['logs']);
  });

  it('keeps a foreign volume that replaced the checked one before the removal', async () => {
    const { client, engine, instanceId } = setup();
    client.volumes.push({ id: 'data', name: 'data', labels: ownVolumeLabels(instanceId, 'data') });
    const replacement = { id: 'data', name: 'data', labels: { owner: 'someone-else' } };
    client.afterVolumeInspect = () => {
      client.volumes.splice(0, client.volumes.length, replacement);
      client.afterVolumeInspect = null;
    };

    await expectEngineError(engine.removeVolume('data'), 'not_owned');
    expect(client.pruneOptions).toHaveLength(1);
    expect(client.changes).toEqual([]);
    expect(client.volumes).toEqual([replacement]);
  });

  it('deletes nothing when another volume carries the same labels under another name', async () => {
    const { client, engine, instanceId } = setup();
    client.volumes.push(
      { id: 'data', name: 'data', labels: ownVolumeLabels(instanceId, 'data') },
      { id: 'backup', name: 'backup', labels: ownVolumeLabels(instanceId, 'data') },
    );

    await expectEngineError(engine.removeVolume('data'), 'conflict');
    await expectEngineError(engine.removeVolume('backup'), 'not_owned');
    expect(client.pruneOptions).toEqual([]);
    expect(client.changes).toEqual([]);
    expect(client.volumes.map((v) => v.name)).toEqual(['data', 'backup']);
  });

  it('reports a volume with the same labels created during the removal', async () => {
    const { client, engine, instanceId } = setup();
    client.volumes.push({ id: 'data', name: 'data', labels: ownVolumeLabels(instanceId, 'data') });
    const listVolumes = client.listVolumes.bind(client);
    client.listVolumes = async (options) => {
      const listed = await listVolumes(options);
      client.volumes.push({
        id: 'late',
        name: 'late',
        labels: ownVolumeLabels(instanceId, 'data'),
      });
      return listed;
    };

    await expectEngineError(engine.removeVolume('data'), 'engine_failed');
  });

  it('reports a volume in use as a conflict and keeps it', async () => {
    const { client, engine, instanceId } = setup();
    client.volumes.push({
      id: 'data',
      name: 'data',
      labels: ownVolumeLabels(instanceId, 'data'),
      inUse: true,
    });

    await expectEngineError(engine.removeVolume('data'), 'conflict');
    expect(client.changes).toEqual([]);
  });
});

describe('DockerContainerEngine start safety', () => {
  const unsafe: Record<string, (host: Record<string, unknown>, c: StubObject) => void> = {
    'privileged mode': (host) => (host['Privileged'] = true),
    'host network': (host, c) => {
      c.network = 'host';
    },
    'a host bind mount': (host) => (host['Binds'] = ['/:/host']),
    'the Docker socket': (host) =>
      (host['Mounts'] = [
        { Type: 'bind', Source: '/var/run/docker.sock', Target: '/var/run/docker.sock' },
      ]),
    'a resolved bind mount': (_host, c) => {
      c.mounts = [{ Type: 'bind', Source: '/etc', Destination: '/host-etc' }];
    },
    'volumes of another container': (host) => (host['VolumesFrom'] = ['db']),
    'a device': (host) => (host['Devices'] = [{ PathOnHost: '/dev/sda' }]),
    'published ports': (host) => (host['PortBindings'] = { '80/tcp': [{ HostPort: '80' }] }),
    'all ports published': (host) => (host['PublishAllPorts'] = true),
    'the host PID namespace': (host) => (host['PidMode'] = 'host'),
    'the host IPC namespace': (host) => (host['IpcMode'] = 'host'),
    'the host cgroup namespace': (host) => (host['CgroupnsMode'] = 'host'),
    'the default cgroup namespace': (host) => delete host['CgroupnsMode'],
    'the host user namespace': (host) => (host['UsernsMode'] = 'host'),
    'an added capability': (host) =>
      (host['CapAdd'] = [...(host['CapAdd'] as string[]), 'CAP_SYS_ADMIN']),
    'kept capabilities': (host) => (host['CapDrop'] = []),
    'an unconfined seccomp profile': (host) =>
      (host['SecurityOpt'] = ['no-new-privileges:true', 'seccomp=unconfined']),
    'no memory limit': (host) => {
      host['Memory'] = 0;
      host['MemorySwap'] = 0;
    },
    'unlimited swap': (host) => (host['MemorySwap'] = -1),
    'no CPU limit': (host) => (host['NanoCpus'] = 0),
    'no PID limit': (host) => (host['PidsLimit'] = null),
    'limits above the maximum': (host) => (host['PidsLimit'] = 1_000_000),
    'another cgroup parent': (host) => (host['CgroupParent'] = '/'),
    'unrotated logs': (host) => (host['LogConfig'] = { Type: 'json-file', Config: {} }),
    'oversized log files': (host) =>
      (host['LogConfig'] = { Type: 'local', Config: { 'max-size': '100g', 'max-file': '3' } }),
    'too many log files': (host) =>
      (host['LogConfig'] = { Type: 'local', Config: { 'max-size': '10m', 'max-file': '1000' } }),
  };

  for (const [name, change] of Object.entries(unsafe)) {
    it(`never starts an own container with ${name}`, async () => {
      const { client, engine } = setup();
      await engine.createNetwork({ app: 'shop', release: 'r1' });
      const created = await engine.createService(spec);
      const container = client.containers.find((c) => c.id === created.id);
      if (!container?.hostConfig) throw new Error('the stub did not store the container');
      change(container.hostConfig, container);
      client.changes.length = 0;

      await expectEngineError(engine.startContainer(created.id), 'unsafe_definition');
      expect(client.changes).toEqual([]);
    });
  }

  it('starts an own container whose stored options match the policy', async () => {
    const { client, engine } = setup();
    await engine.createNetwork({ app: 'shop', release: 'r1' });
    const created = await engine.createService(spec);
    const container = client.containers.find((c) => c.id === created.id);
    // Anonymous volumes declared by the image live in Docker's storage, not in a host path.
    if (container) container.mounts = [{ Type: 'volume', Name: 'anonymous', Driver: 'local' }];
    client.changes.length = 0;

    await engine.startContainer(created.id);
    expect(client.changes).toEqual([`start ${created.id}`]);
  });
});

describe('DockerContainerEngine errors', () => {
  it('reports unknown objects as not_found', async () => {
    const { engine } = setup();
    const error = await expectEngineError(engine.removeContainer('missing'), 'not_found');
    expect(error.message).toBe('Container missing does not exist.');
  });

  it('keeps Docker error text out of engine errors', async () => {
    const { client, engine } = setup();
    client.failWith = new HttpError(500);
    const error = await expectEngineError(engine.removeVolume('v'), 'engine_failed');
    expect(error.message).not.toContain('SECRET_VALUE');
  });

  it('reports an unreachable daemon as engine_failed', async () => {
    const { client, engine } = setup();
    client.failWith = Object.assign(new Error('connect ENOENT /var/run/docker.sock'), {
      code: 'ENOENT',
    });
    const error = await expectEngineError(engine.stopContainer('c'), 'engine_failed');
    expect(error.message).toMatch(/not reachable/);
  });

  it('treats an already started or stopped container as done', async () => {
    const { client, engine, instanceId } = setup();
    client.containers.push({ id: 'c', name: 'c', labels: ownLabels(instanceId) });
    const container = client.getContainer('c');
    client.getContainer = () => ({
      ...container,
      stop: async () => {
        throw new HttpError(304);
      },
    });
    await expect(engine.stopContainer('c')).resolves.toBeUndefined();
  });
});
