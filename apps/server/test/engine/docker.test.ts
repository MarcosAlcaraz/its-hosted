import { randomBytes } from 'node:crypto';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import type Docker from 'dockerode';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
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
import { Gateway, engineNetworks } from '../../src/gateway/gateway.js';
import { PortAllocator } from '../../src/gateway/ports.js';
import { Store } from '../../src/store/store.js';
import { fakeTimer } from '../helpers.js';
import { SETTINGS as GATEWAY_SETTINGS } from '../gateway/settings.js';
import { expectEngineError } from './contract.js';

interface StubObject {
  id: string;
  name: string;
  labels: Record<string, string> | null;
  running?: boolean;
  /** For containers: the network named in the host config. For networks: attached running containers. */
  network?: string;
  /** For containers: the stored endpoints, keyed by network name, as `docker inspect` reports them. */
  endpoints?: Record<string, { NetworkID?: string; IPAddress?: string; Aliases?: string[] | null }>;
  containers?: string[];
  /** For containers: the host config Docker stored, as `docker inspect` reports it. */
  hostConfig?: Record<string, unknown>;
  /** For containers: the mounts Docker resolved. */
  mounts?: unknown[];
  /** For volumes: what `docker volume inspect` reports besides the name. */
  volume?: Record<string, unknown>;
  /** For containers: the log as Docker sends it. */
  log?: Buffer;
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
  readonly logOptions: unknown[] = [];
  failWith: unknown = null;
  /** Runs after a network is inspected, to change the host between the engine's check and its next call. */
  afterNetworkInspect: (() => void) | null = null;
  /** Ids of the networks that started containers joined. */
  readonly joined: string[] = [];
  /** Network inspections never get an answer, as when Docker stalls. `stalled` resolves once one was sent. */
  stall = false;
  readonly stalled = Promise.withResolvers<void>();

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
      endpoints: {
        [network.name]: { NetworkID: sent?.NetworkID ?? '', Aliases: sent?.Aliases ?? null },
      },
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
          Config: { Labels: c.labels, Image: 'img', Volumes: { '/data': {} } },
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

  /** Sends the log of a container one byte at a time, so headers, frames and characters are split everywhere. */
  readonly modem: DockerClient['modem'] = {
    dial: ({ path, options }, callback) => {
      this.logOptions.push(options);
      const id = /^\/containers\/([^/]+)\/logs\?$/.exec(path)?.[1] ?? '';
      const log = this.find(this.containers, id).log ?? Buffer.alloc(0);
      callback(null, Readable.from([...log].map((byte) => Buffer.from([byte]))));
    },
  };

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
        if (this.stall) {
          this.stalled.resolve();
          return new Promise<never>(() => {});
        }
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
      connect: async (options: { Container: string }) => {
        this.find(this.networks, idOrName);
        this.changes.push(`connect ${options.Container} to ${idOrName}`);
      },
      disconnect: async (options: { Container: string }) => {
        this.find(this.networks, idOrName);
        this.changes.push(`disconnect ${options.Container} from ${idOrName}`);
      },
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
        return { Name: v.name, ...v.volume } as unknown as Docker.VolumeInspectInfo;
      },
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
    client.images.push({ id: 'sha256:i', name: 'shop-web:1', labels });

    await expectEngineError(engine.removeContainer('c'), 'not_owned');
    await expectEngineError(engine.removeNetwork('n'), 'not_owned');
    await expectEngineError(engine.removeImage('shop-web:1'), 'not_owned');
    expect(client.changes).toEqual([]);
  });

  it('refuses foreign networks and images', async () => {
    const { client, engine } = setup();
    client.networks.push({ id: 'n', name: 'bridge', labels: {} });
    client.images.push({ id: 'sha256:i', name: 'postgres:17', labels: {} });

    await expectEngineError(engine.removeNetwork('bridge'), 'not_owned');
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

    await engine.stopContainer('web');
    await engine.removeContainer('web', { force: true });
    expect(client.changes).toEqual(['stop abc123', 'remove container abc123']);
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
    client.images.push(
      { id: 'i1', name: 'mine:1', labels: mine },
      { id: 'i2', name: 'busybox:1', labels: {} },
    );

    expect((await engine.listContainers()).map((c) => c.id)).toEqual(['mine']);
    expect((await engine.listNetworks()).map((n) => n.id)).toEqual(['n1']);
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

  it('settles once Docker answered the changes it was sent, and sends none whose checks end later', async () => {
    const { client, engine } = setup();
    await engine.createNetwork({ app: 'shop', release: 'r1' });
    const unused = await engine.createNetwork({ app: 'shop', release: 'r2' });
    const change = Promise.withResolvers<void>();
    const check = Promise.withResolvers<void>();
    const create = client.createContainer.bind(client);
    const sent = vi.spyOn(client, 'createContainer').mockImplementation(async (options) => {
      await change.promise;
      return create(options);
    });
    const checked = vi.spyOn(client, 'listContainers').mockImplementation(async () => {
      await check.promise;
      return [];
    });
    client.changes.length = 0;
    const creating = engine.createService(spec);
    const removing = expectEngineError(engine.removeNetwork(unused.id), 'engine_failed');
    await vi.waitFor(() => {
      expect(sent).toHaveBeenCalled();
      expect(checked).toHaveBeenCalled();
    });

    let settled = false;
    const settling = engine.settle().then(() => (settled = true));
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);
    change.resolve();
    await settling;
    const { name } = await creating;
    check.resolve();
    await removing;

    expect(client.changes).toEqual([`create container ${name}`]);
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
    const stored = container.endpoints?.[network.name];
    container.endpoints = { [network.name]: { ...stored, NetworkID: networkId() } };
    client.changes.length = 0;

    await expectEngineError(engine.startContainer(created.id), 'conflict');
    expect(client.changes).toEqual([]);

    container.endpoints = { [network.name]: { ...stored, NetworkID: network.id } };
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
    const stored = container.endpoints?.[network.name];
    client.changes.length = 0;

    // Docker would look up either of these by name at start, and could find a network created after the check.
    for (const [mode, endpointId] of [
      [network.name, network.id],
      [network.id, ''],
      [network.name, ''],
    ] as const) {
      container.network = mode;
      container.endpoints = { [network.name]: { ...stored, NetworkID: endpointId } };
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

const VOLUME = 'f'.repeat(64);

/** Mounts an anonymous volume, as Docker does for a volume the image declares. */
function mountVolume(
  client: StubDocker,
  container: StubObject,
  change: { mount?: Record<string, unknown>; volume?: Record<string, unknown> } = {},
): void {
  const mount = { Type: 'volume', Name: VOLUME, Driver: 'local', Destination: '/data' };
  container.mounts = [{ ...mount, ...change.mount }];
  client.volumes.push({
    id: VOLUME,
    name: VOLUME,
    labels: null,
    volume: { Driver: 'local', Scope: 'local', Options: null, ...change.volume },
  });
}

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

  const changed: Record<string, (host: Record<string, unknown>) => unknown> = {
    'more memory': (host) => (host['Memory'] = host['MemorySwap'] = 1024 * 1024 * 1024),
    'more CPU': (host) => (host['NanoCpus'] = 2_000_000_000),
    'more processes': (host) => (host['PidsLimit'] = 1000),
    'another restart policy': (host) => (host['RestartPolicy'] = { Name: 'always' }),
  };

  for (const [name, change] of Object.entries(changed)) {
    it(`does not start a container that got ${name} within the maximums`, async () => {
      const { client, engine } = setup();
      const limits = engine.checkService(spec);
      await engine.createNetwork({ app: 'shop', release: 'r1' });
      const created = await engine.createService(spec);
      await engine.startContainer(created.id, { limits });
      const container = client.containers.find((c) => c.id === created.id);
      change(container?.hostConfig ?? {});
      client.changes.length = 0;

      await expectEngineError(engine.startContainer(created.id, { limits }), 'unsafe_definition');
      expect(client.changes).toEqual([]);
    });
  }

  const unsafeVolumes: Record<string, Parameters<typeof mountVolume>[2]> = {
    'a named volume': { mount: { Name: 'data' } },
    'a volume the image does not declare': { mount: { Destination: '/other' } },
    'a mount with another driver': { mount: { Driver: 'nfs' } },
    'a volume with another driver': { volume: { Driver: 'nfs' } },
    'a volume backed by a host path': {
      volume: { Options: { type: 'none', o: 'bind', device: '/etc' } },
    },
    'a cluster volume': { volume: { Scope: 'global' } },
    'a volume Docker does not describe': { volume: { Name: 'another' } },
  };

  for (const [name, change] of Object.entries(unsafeVolumes)) {
    it(`never starts an own container with ${name}`, async () => {
      const { client, engine } = setup();
      await engine.createNetwork({ app: 'shop', release: 'r1' });
      const created = await engine.createService(spec);
      const container = client.containers.find((c) => c.id === created.id);
      if (!container) throw new Error('the stub did not store the container');
      mountVolume(client, container, change);
      client.changes.length = 0;

      await expectEngineError(engine.startContainer(created.id), 'unsafe_definition');
      expect(client.changes).toEqual([]);
    });
  }

  const otherAlias = (instanceId: string) => serviceAlias(instanceId, 'shop', 'r1', 'api');
  const wrongIdentity: Record<
    string,
    (c: StubObject, instanceId: string, aliases: string[]) => void
  > = {
    "another service's alias": (c, instanceId, aliases) =>
      setAliases(c, [...aliases, otherAlias(instanceId)]),
    "another service's alias instead of its own": (c, instanceId, aliases) =>
      setAliases(c, [aliases[0] ?? '', otherAlias(instanceId)]),
    "another service's name": (c, _instanceId, aliases) => setAliases(c, [...aliases, 'api']),
    'no alias': (c) => setAliases(c, null),
    'only the service name': (c, _instanceId, aliases) => setAliases(c, aliases.slice(0, 1)),
    'another name': (c) => {
      c.name = 'shop-web';
    },
  };

  function setAliases(c: StubObject, aliases: string[] | null): void {
    for (const endpoint of Object.values(c.endpoints ?? {})) endpoint.Aliases = aliases;
  }

  for (const [name, change] of Object.entries(wrongIdentity)) {
    it(`never starts an own container with ${name}`, async () => {
      const { client, engine, instanceId } = setup();
      await engine.createNetwork({ app: 'shop', release: 'r1' });
      const created = await engine.createService(spec);
      const container = client.containers.find((c) => c.id === created.id);
      const aliases = Object.values(container?.endpoints ?? {})[0]?.Aliases;
      if (!container || !aliases) throw new Error('the stub did not store the aliases');
      change(container, instanceId, aliases);
      client.changes.length = 0;

      const error = await expectEngineError(engine.startContainer(created.id), 'unsafe_definition');
      expect(error.message).not.toContain(otherAlias(instanceId));
      expect(client.changes).toEqual([]);
    });
  }

  it("never starts an own container whose service label is another service's alias", async () => {
    const { client, engine, instanceId } = setup();
    await engine.createNetwork({ app: 'shop', release: 'r1' });
    const created = await engine.createService(spec);
    const container = client.containers.find((c) => c.id === created.id);
    if (!container?.labels) throw new Error('the stub did not store the container');
    // Name, aliases and labels agree with each other, as they would for a service called by the alias.
    const alias = otherAlias(instanceId);
    container.labels = { ...container.labels, [LABELS.service]: alias };
    container.name = containerName(instanceId, 'shop', 'r1', alias);
    setAliases(container, [alias, serviceAlias(instanceId, 'shop', 'r1', alias)]);
    client.changes.length = 0;

    const error = await expectEngineError(engine.startContainer(created.id), 'unsafe_definition');
    expect(error.message).not.toContain(alias);
    expect(client.changes).toEqual([]);
  });

  it('starts an own container whose stored aliases include the short id Docker adds', async () => {
    const { client, engine } = setup();
    await engine.createNetwork({ app: 'shop', release: 'r1' });
    const created = await engine.createService(spec);
    const container = client.containers.find((c) => c.id === created.id);
    const aliases = Object.values(container?.endpoints ?? {})[0]?.Aliases;
    if (!container || !aliases) throw new Error('the stub did not store the aliases');
    container.id = `${'e'.repeat(64)}`;
    setAliases(container, [...aliases, 'e'.repeat(12)]);
    client.changes.length = 0;

    await engine.startContainer(container.id);
    expect(client.changes).toEqual([`start ${container.id}`]);
  });

  it('starts an own container whose stored options match the policy', async () => {
    const { client, engine } = setup();
    await engine.createNetwork({ app: 'shop', release: 'r1' });
    const created = await engine.createService(spec);
    const container = client.containers.find((c) => c.id === created.id);
    // Anonymous volumes declared by the image live in Docker's storage, not in a host path.
    if (!container) throw new Error('the stub did not store the container');
    mountVolume(client, container);
    client.changes.length = 0;

    await engine.startContainer(created.id);
    expect(client.changes).toEqual([`start ${created.id}`]);
  });
});

describe('DockerContainerEngine gateway networks', () => {
  const ADDRESSES = ['10.237.10.2', '10.237.11.2'];

  /** Caddy's container, as the deploy file creates it: on edge and control, with their fixed addresses. */
  function gatewayContainer(client: StubDocker, addresses = ADDRESSES): void {
    client.containers.push({
      id: 'caddy-id',
      name: 'its-hosted-gateway-1',
      labels: { 'com.docker.compose.service': 'gateway' },
      endpoints: Object.fromEntries(
        addresses.map((address, index) => [
          `net-${index}`,
          { NetworkID: networkId(), IPAddress: address },
        ]),
      ),
    });
  }

  const gateway = { container: 'its-hosted-gateway-1', addresses: ADDRESSES };

  /** A network with the app and release that route to it. */
  const ref = (id: string, app = 'shop', release = 'r1') => ({ id, app, release });

  it('joins the release networks it has not joined yet, by the inspected container id', async () => {
    const { client, engine } = setup();
    gatewayContainer(client);
    const first = await engine.createNetwork({ app: 'shop', release: 'r1' });
    const second = await engine.createNetwork({ app: 'blog', release: 'b1' });
    const caddy = client.containers[0];
    if (caddy?.endpoints === undefined) throw new Error('No gateway container.');
    caddy.endpoints[second.name] = { NetworkID: second.id, IPAddress: '172.30.0.3' };
    client.changes.length = 0;

    await engine.attachGateway(gateway, [
      ref(first.id),
      ref(second.id, 'blog', 'b1'),
      ref(first.id),
    ]);

    expect(client.changes).toEqual([`connect caddy-id to ${first.id}`]);
  });

  it('refuses a container that does not hold the gateway addresses and joins nothing', async () => {
    const { client, engine } = setup();
    gatewayContainer(client, ['10.237.10.2']);
    const network = await engine.createNetwork({ app: 'shop', release: 'r1' });
    client.changes.length = 0;

    await expectEngineError(engine.attachGateway(gateway, [ref(network.id)]), 'conflict');
    expect(client.changes).toEqual([]);
  });

  it('never joins a foreign network or one that copies the labels under another name, but joins the others', async () => {
    const { client, engine, instanceId, other } = setup();
    gatewayContainer(client);
    const own = await engine.createNetwork({ app: 'shop', release: 'r1' });
    const foreign = networkId();
    client.networks.push({
      id: foreign,
      name: networkName(other, 'shop', 'r1'),
      labels: ownLabels(other, { app: 'shop', release: 'r1' }),
    });
    const copied = networkId();
    client.networks.push({
      id: copied,
      name: 'host-lan',
      labels: ownLabels(instanceId, { app: 'shop', release: 'r1' }),
    });
    client.changes.length = 0;

    const error = await expectEngineError(
      engine.attachGateway(gateway, [ref(foreign), ref(own.id), ref(copied)]),
      'engine_failed',
    );

    expect(error.message).toBe('The gateway could not join 2 release networks.');
    expect(client.changes).toEqual([`connect caddy-id to ${own.id}`]);
    await expectEngineError(engine.attachGateway(gateway, [ref('host')]), 'invalid_spec');
    await expectEngineError(engine.attachGateway(gateway, [ref(own.id, 'Shop!')]), 'invalid_spec');
  });

  it('never joins, or accepts as joined, the release network of another app or release', async () => {
    const { client, engine } = setup();
    gatewayContainer(client);
    const shop = await engine.createNetwork({ app: 'shop', release: 'r1' });
    const blog = await engine.createNetwork({ app: 'blog', release: 'b1' });
    const caddy = client.containers[0];
    if (caddy?.endpoints === undefined) throw new Error('No gateway container.');
    // Caddy has joined blog's network already, for blog's own routes.
    caddy.endpoints[blog.name] = { NetworkID: blog.id, IPAddress: '172.30.0.3' };
    client.changes.length = 0;

    for (const wrong of [ref(blog.id), ref(shop.id, 'shop', 'r2'), ref(shop.id, 'blog', 'r1')]) {
      const error = await expectEngineError(engine.attachGateway(gateway, [wrong]), 'not_owned');
      expect(error.message).toBe(
        `Network ${wrong.id} is not the release network of the app and release that use it.`,
      );
    }

    expect(client.changes).toEqual([]);
    await engine.attachGateway(gateway, [ref(blog.id, 'blog', 'b1'), ref(shop.id)]);
    expect(client.changes).toEqual([`connect caddy-id to ${shop.id}`]);
  });

  it('leaves only the release networks it has joined, by the inspected container id', async () => {
    const { client, engine } = setup();
    gatewayContainer(client);
    const shop = await engine.createNetwork({ app: 'shop', release: 'r1' });
    const never = await engine.createNetwork({ app: 'shop', release: 'r2' });
    const blog = await engine.createNetwork({ app: 'blog', release: 'b1' });
    const caddy = client.containers[0];
    if (caddy?.endpoints === undefined) throw new Error('No gateway container.');
    for (const { name, id } of [shop, blog]) caddy.endpoints[name] = { NetworkID: id };
    client.changes.length = 0;

    await engine.detachGateway(gateway, [ref(shop.id), ref(never.id, 'shop', 'r2')]);
    expect(client.changes).toEqual([`disconnect caddy-id from ${shop.id}`]);

    // Not the network of the app and release it comes with, or not one of a release at all.
    client.changes.length = 0;
    await expectEngineError(engine.detachGateway(gateway, [ref(blog.id)]), 'not_owned');
    const edge = Object.values(caddy.endpoints)[0]?.NetworkID ?? '';
    client.networks.push({ id: edge, name: 'edge', labels: {} });
    await expectEngineError(engine.detachGateway(gateway, [ref(edge)]), 'not_owned');
    expect(client.changes).toEqual([]);
  });

  it('refuses to take another container out of a network, and skips a gateway that is gone', async () => {
    const { client, engine } = setup();
    const network = await engine.createNetwork({ app: 'shop', release: 'r1' });
    client.changes.length = 0;
    await engine.detachGateway(gateway, [ref(network.id)]);
    gatewayContainer(client, ['10.237.10.2']);
    await expectEngineError(engine.detachGateway(gateway, [ref(network.id)]), 'conflict');
    expect(client.changes).toEqual([]);
  });

  it('lets the gateway stop while Docker does not answer a network inspection, and joins nothing after', async () => {
    const { client, engine, instanceId } = setup();
    gatewayContainer(client);
    const network = await engine.createNetwork({ app: 'shop', release: 'r1' });
    const store = Store.open(':memory:');
    const timer = fakeTimer();
    new PortAllocator(store, timer).assign('shop');
    store.routing.setRoutes('shop', [
      {
        path: '/',
        upstream: { release: 'r1', service: 'web', port: 8080, network: network.id },
      },
    ]);
    const loads: unknown[] = [];
    const gatewayService = new Gateway({
      settings: { ...GATEWAY_SETTINGS, container: gateway.container },
      instanceId,
      prober: {
        http: () => Promise.reject(new Error('Not probed here.')),
        running: () => Promise.reject(new Error('Not probed here.')),
      },
      admin: { load: async (config) => void loads.push(config), config: async () => null },
      networks: engineNetworks(engine, gateway),
      store,
      timer,
    });
    client.changes.length = 0;
    client.stall = true;

    const started = gatewayService.start();
    await client.stalled.promise;
    // What the server does on SIGTERM.
    await gatewayService.stop();
    await started;
    store.close();

    expect(client.changes).toEqual([]);
    expect(loads).toEqual([]);
    expect(timer.sleeping()).toBe(0);
  });
});

describe('DockerContainerEngine logs', () => {
  /** One part of a log, as Docker frames it: 1 is standard output and 2 standard error. */
  const frame = (stream: 1 | 2, bytes: Buffer): Buffer => {
    const header = Buffer.alloc(8);
    header[0] = stream;
    header.writeUInt32BE(bytes.length, 4);
    return Buffer.concat([header, bytes]);
  };

  async function read(engine: DockerContainerEngine, id: string): Promise<string> {
    const chunks: Buffer[] = [];
    await engine.containerLogs(id, { tail: 20, onOutput: (chunk) => void chunks.push(chunk) });
    return Buffer.concat(chunks).toString('utf8');
  }

  it('joins both streams, also when a character is split between two parts', async () => {
    const { client, engine } = setup();
    await engine.createNetwork({ app: 'shop', release: 'r1' });
    const { id } = await engine.createService(spec);
    const text = Buffer.from('señal\n');
    const stored = client.containers[0];
    if (stored === undefined) throw new Error('No container.');
    stored.log = Buffer.concat([
      frame(1, text.subarray(0, 3)),
      frame(1, text.subarray(3)),
      frame(2, Buffer.from('failed\n')),
    ]);

    expect(await read(engine, id)).toBe('señal\nfailed\n');
    expect(client.logOptions).toEqual([{ stdout: true, stderr: true, tail: 20, follow: false }]);

    stored.log = Buffer.alloc(0);
    expect(await read(engine, id)).toBe('');
    await expectEngineError(
      engine.containerLogs(id, { tail: 0, onOutput: () => {} }),
      'invalid_spec',
    );
  });

  /** An engine with its default client, which talks to `answer` instead of Docker for logs. */
  async function overHttp(answer: RequestListener): Promise<DockerContainerEngine> {
    const instanceId = generateInstanceId();
    const docker = createServer((request, response) => {
      if (request.url?.includes('/logs?')) return answer(request, response);
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ Id: 'c1', Config: { Labels: ownLabels(instanceId) } }));
    });
    await new Promise<void>((resolve) => docker.listen(0, '127.0.0.1', resolve));
    const { port } = docker.address() as AddressInfo;
    vi.stubEnv('DOCKER_HOST', `tcp://127.0.0.1:${port}`);
    onTestFinished(() => {
      vi.unstubAllEnvs();
      docker.closeAllConnections();
      docker.close();
    });
    return new DockerContainerEngine({ instanceId });
  }

  it('passes a log on while Docker still sends it, for several readers at once', async () => {
    const readers = 5;
    const part = frame(1, Buffer.alloc(1024 * 1024, 'x'));
    const sending: (() => void)[] = [];
    let received = 0;
    const urls = new Set<string | undefined>();
    const engine = await overHttp((request, response) => {
      urls.add(request.url);
      response.write(part);
      // The answer only ends once every reader got some of it. A client that waits for all of it never would.
      sending.push(() => response.end(part));
    });
    const started = new Set<number>();
    const sizes = await Promise.all(
      Array.from({ length: readers }, async (_, reader) => {
        let size = 0;
        await engine.containerLogs('c1', {
          tail: 5,
          onOutput: (chunk) => {
            size += chunk.length;
            received = Math.max(received, chunk.length);
            started.add(reader);
            if (started.size === readers) for (const end of sending.splice(0)) end();
          },
        });
        return size;
      }),
    );
    expect(sizes).toEqual(Array.from({ length: readers }, () => 2 * 1024 * 1024));
    expect(received).toBeLessThan(1024 * 1024);
    expect([...urls]).toEqual(['/containers/c1/logs?stdout=true&stderr=true&tail=5&follow=false']);
  });

  it('stops reading a log when it is cancelled, and reports a refusal of Docker', async () => {
    const stalled = await overHttp(
      (_, response) => void response.write(frame(1, Buffer.from('x'))),
    );
    const controller = new AbortController();
    const reason = new Error('stopping');
    const reading = stalled.containerLogs('c1', {
      tail: 5,
      onOutput: () => controller.abort(reason),
      signal: controller.signal,
    });
    await expect(reading).rejects.toBe(reason);

    const refusing = await overHttp((_, response) => {
      response.statusCode = 500;
      response.end(JSON.stringify({ message: 'SECRET_VALUE' }));
    });
    const error = await expectEngineError(
      refusing.containerLogs('c1', { tail: 5, onOutput: () => {} }),
      'engine_failed',
    );
    expect(error.message).not.toContain('SECRET_VALUE');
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
    const error = await expectEngineError(engine.removeContainer('c'), 'engine_failed');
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
