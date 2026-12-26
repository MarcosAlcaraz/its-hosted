import { randomBytes } from 'node:crypto';
import {
  DEFAULT_STOP_TIMEOUT_SECONDS,
  type ContainerDetails,
  type ContainerEngine,
  type ContainerState,
  type ContainerSummary,
  type GatewayContainer,
  type ImageSummary,
  type InspectOptions,
  type LogOptions,
  type NetworkScope,
  type NetworkSummary,
  type RemoveOptions,
  type StartOptions,
  type StopOptions,
} from './engine.js';
import {
  EngineError,
  engineSettled,
  joinFailure,
  leaveFailure,
  notGateway,
  notOwned,
  notUpstreamNetwork,
  notReleaseNetwork,
  releaseNetworkReplaced,
} from './errors.js';
import {
  LABELS,
  assertValidInstanceId,
  isOwned,
  isOwnedByRelease,
  labelOrNull,
  matchesFilter,
  ownLabels,
  type LabelFilter,
} from './labels.js';
import {
  ContainerPolicy,
  assertBoundToNetwork,
  isReleaseNetwork,
  networkName,
  releaseNetworkRefs,
  type ReleaseNetworkRef,
  type ContainerDefinition,
  type PolicyOptions,
} from './policy.js';
import { checkStopTimeout, parseNetworkScope, type ResourceLimits } from './spec.js';

interface FakeObject {
  id: string;
  name: string;
  labels: Record<string, string>;
}

interface FakeContainer extends FakeObject {
  image: string;
  /** Id or name of the network the container joins, as Docker keeps it. */
  network: string | null;
  state: ContainerState;
  exitCode: number | null;
  /** Restarts by the restart policy. Tests may raise it to stand for a crash loop. */
  restartCount: number;
  definition: ContainerDefinition | null;
  /** What the container has printed. */
  output: string;
  /** Addresses on its networks, as the deploy file fixes them for the gateway. */
  addresses: string[];
  /** Ids of the networks joined after creation, as the gateway joins release networks. */
  joined: Set<string>;
}

interface FakeImage extends FakeObject {
  tags: string[];
}

function newId(): string {
  return randomBytes(32).toString('hex');
}

export interface HostObjectInput {
  name?: string;
  labels?: Record<string, string>;
}

/**
 * An in-memory Docker host. Several fake engines (installations) can share one host, and tests can add objects that
 * no installation owns, as a real host would have.
 */
export class FakeDockerHost {
  readonly containers = new Map<string, FakeContainer>();
  readonly networks = new Map<string, FakeObject>();
  readonly images = new Map<string, FakeImage>();

  /** Adds a container created outside the engine, for example by another program on the host. */
  addContainer(
    input: HostObjectInput & {
      image?: string;
      state?: ContainerState;
      network?: string;
      addresses?: string[];
    } = {},
  ): string {
    const id = newId();
    this.containers.set(id, {
      id,
      name: input.name ?? `host-container-${id.slice(0, 8)}`,
      labels: { ...input.labels },
      image: input.image ?? 'busybox:latest',
      network: input.network ?? null,
      state: input.state ?? 'running',
      exitCode: null,
      restartCount: 0,
      definition: null,
      output: '',
      addresses: [...(input.addresses ?? [])],
      joined: new Set(),
    });
    return id;
  }

  /** Ids of the networks a container joined after creation. */
  joinedNetworks(idOrName: string): string[] {
    return [...(findIn(this.containers, idOrName)?.joined ?? [])];
  }

  /** Disconnects a container from every network it joined after creation, as recreating it would. */
  leaveNetworks(idOrName: string): void {
    findIn(this.containers, idOrName)?.joined.clear();
  }

  addNetwork(input: HostObjectInput = {}): string {
    const id = newId();
    this.networks.set(id, {
      id,
      name: input.name ?? `host-network-${id.slice(0, 8)}`,
      labels: { ...input.labels },
    });
    return id;
  }

  addImage(input: { tags?: string[]; labels?: Record<string, string> } = {}): string {
    const id = `sha256:${newId()}`;
    this.images.set(id, {
      id,
      name: id,
      tags: [...(input.tags ?? [])],
      labels: { ...input.labels },
    });
    return id;
  }

  /** Makes a container print text, as if its process had. */
  print(idOrName: string, text: string): void {
    const container = findIn(this.containers, idOrName);
    if (container === undefined) throw new Error('There is no such container.');
    container.output += text;
  }

  hasContainer(idOrName: string): boolean {
    return findIn(this.containers, idOrName) !== undefined;
  }

  hasNetwork(idOrName: string): boolean {
    return findIn(this.networks, idOrName) !== undefined;
  }

  hasImage(idOrTag: string): boolean {
    return findImage(this.images, idOrTag) !== undefined;
  }

  /**
   * The definition stored for a container, as `docker inspect` would report it. Tests may change it, as someone with
   * Docker access could change a container, and the engine checks it again before a start.
   */
  definitionOf(idOrName: string): ContainerDefinition | null {
    return findIn(this.containers, idOrName)?.definition ?? null;
  }
}

function findIn<T extends FakeObject>(map: Map<string, T>, idOrName: string): T | undefined {
  const byId = map.get(idOrName);
  if (byId) return byId;
  for (const value of map.values()) {
    if (value.name === idOrName) return value;
  }
  return undefined;
}

function findImage(map: Map<string, FakeImage>, idOrTag: string): FakeImage | undefined {
  const byId = map.get(idOrTag) ?? map.get(`sha256:${idOrTag}`);
  if (byId) return byId;
  for (const value of map.values()) {
    if (value.tags.includes(idOrTag)) return value;
  }
  return undefined;
}

export interface FakeEngineOptions extends PolicyOptions {
  instanceId: string;
  host?: FakeDockerHost;
}

/** A `ContainerEngine` that keeps state in memory and applies the same policy and ownership rules as Docker. */
export class FakeContainerEngine implements ContainerEngine {
  readonly instanceId: string;
  readonly host: FakeDockerHost;
  readonly policy: ContainerPolicy;
  private settling = false;

  constructor(options: FakeEngineOptions) {
    assertValidInstanceId(options.instanceId);
    this.instanceId = options.instanceId;
    this.host = options.host ?? new FakeDockerHost();
    this.policy = new ContainerPolicy(options.instanceId, options);
  }

  /** Every change of the fake is made at once, so there is none to wait for. */
  async settle(): Promise<void> {
    this.settling = true;
  }

  async createNetwork(scope: NetworkScope): Promise<NetworkSummary> {
    this.assertNotSettled();
    const { app, release } = parseNetworkScope(scope);
    const name = networkName(this.instanceId, app, release);
    if (findIn(this.host.networks, name)) {
      throw new EngineError('conflict', `Network ${name} already exists.`);
    }
    const id = newId();
    const network = { id, name, labels: ownLabels(this.instanceId, { app, release }) };
    this.host.networks.set(id, network);
    return toNetworkSummary(network);
  }

  async listNetworks(filter?: LabelFilter): Promise<NetworkSummary[]> {
    return [...this.host.networks.values()]
      .filter((network) => matchesFilter(network.labels, this.instanceId, filter))
      .map(toNetworkSummary);
  }

  async removeNetwork(idOrName: string): Promise<void> {
    this.assertNotSettled();
    const network = this.owned(this.host.networks, idOrName, 'Network');
    const inUse = [...this.host.containers.values()].some(
      (container) =>
        container.network === network.id ||
        container.network === network.name ||
        container.joined.has(network.id),
    );
    if (inUse) {
      throw new EngineError('conflict', `Network ${network.name} still has containers attached.`);
    }
    this.host.networks.delete(network.id);
  }

  async attachGateway(
    gateway: GatewayContainer,
    networks: readonly ReleaseNetworkRef[],
    options: InspectOptions = {},
  ): Promise<void> {
    this.assertNotSettled();
    const wanted = releaseNetworkRefs(networks);
    options.signal?.throwIfAborted();
    const container = findIn(this.host.containers, gateway.container);
    if (container === undefined) {
      throw new EngineError('not_found', 'The gateway container does not exist.');
    }
    if (!gateway.addresses.every((address) => container.addresses.includes(address))) {
      throw notGateway();
    }
    const failures: unknown[] = [];
    for (const scope of wanted) {
      const { id } = scope;
      const network = this.host.networks.get(id);
      if (network === undefined) {
        failures.push(new EngineError('not_found', 'A release network does not exist.'));
      } else if (!isReleaseNetwork(this.instanceId, scope, network.name, network.labels)) {
        failures.push(notUpstreamNetwork(id));
      } else {
        container.joined.add(id);
      }
    }
    const failure = joinFailure(failures);
    if (failure !== undefined) throw failure;
  }

  async detachGateway(
    gateway: GatewayContainer,
    networks: readonly ReleaseNetworkRef[],
    options: InspectOptions = {},
  ): Promise<void> {
    this.assertNotSettled();
    const wanted = releaseNetworkRefs(networks);
    options.signal?.throwIfAborted();
    const container = findIn(this.host.containers, gateway.container);
    if (container === undefined) return;
    if (!gateway.addresses.every((address) => container.addresses.includes(address))) {
      throw notGateway();
    }
    const failures: unknown[] = [];
    for (const scope of wanted) {
      const network = this.host.networks.get(scope.id);
      if (network === undefined || !container.joined.has(scope.id)) continue;
      if (isReleaseNetwork(this.instanceId, scope, network.name, network.labels)) {
        container.joined.delete(scope.id);
      } else {
        failures.push(notUpstreamNetwork(scope.id));
      }
    }
    const failure = leaveFailure(failures);
    if (failure !== undefined) throw failure;
  }

  checkService(spec: Parameters<ContainerEngine['checkService']>[0]): ResourceLimits {
    return this.policy.check(spec);
  }

  async createService(input: Parameters<ContainerEngine['createService']>[0]) {
    this.assertNotSettled();
    const unbound = this.policy.build(input);
    const name = unbound.HostConfig.NetworkMode;
    const app = unbound.Labels[LABELS.app] ?? '';
    const release = unbound.Labels[LABELS.release] ?? '';
    const network = this.owned(this.host.networks, name, 'Network');
    if (network.name !== name || !isOwnedByRelease(network.labels, this.instanceId, app, release)) {
      throw notReleaseNetwork(name, app, release);
    }
    const definition = this.policy.bindNetwork(unbound, network.id);
    if (findIn(this.host.containers, definition.name)) {
      throw new EngineError('conflict', `Container ${definition.name} already exists.`);
    }
    const id = newId();
    const container: FakeContainer = {
      id,
      name: definition.name,
      labels: { ...definition.Labels },
      image: definition.Image,
      network: network.id,
      state: 'created',
      exitCode: null,
      restartCount: 0,
      definition: structuredClone(definition),
      output: '',
      addresses: [],
      joined: new Set(),
    };
    this.host.containers.set(id, container);
    return toContainerSummary(container);
  }

  async inspectContainer(
    idOrName: string,
    options: InspectOptions = {},
  ): Promise<ContainerDetails> {
    options.signal?.throwIfAborted();
    const container = this.owned(this.host.containers, idOrName, 'Container');
    const host = container.definition?.HostConfig;
    return {
      ...toContainerSummary(container),
      resources: {
        memoryMiB: (host?.Memory ?? 0) / (1024 * 1024),
        cpus: (host?.NanoCpus ?? 0) / 1_000_000_000,
        pids: host?.PidsLimit ?? 0,
      },
      exitCode: container.exitCode,
      oomKilled: false,
      restartCount: container.restartCount,
    };
  }

  async listContainers(filter?: LabelFilter): Promise<ContainerSummary[]> {
    return [...this.host.containers.values()]
      .filter((container) => matchesFilter(container.labels, this.instanceId, filter))
      .map(toContainerSummary);
  }

  async startContainer(idOrName: string, options: StartOptions = {}): Promise<void> {
    this.assertNotSettled();
    const container = this.owned(this.host.containers, idOrName, 'Container');
    // Like the Docker engine, which checks the stored options: only containers the policy defined are started.
    if (!container.definition) {
      throw new EngineError(
        'unsafe_definition',
        `Refused to start container ${idOrName}: it was not created by this installation's policy.`,
        'Remove the container and create the service again.',
      );
    }
    const stored = inspectView(container.id, container.definition);
    this.policy.assertStartable(stored, idOrName, options.limits);
    // Like Docker, a container stays bound to the network id it was created on, never to a later one of that name.
    const networkId = container.labels[LABELS.network];
    const network = networkId ? this.host.networks.get(networkId) : undefined;
    const app = container.labels[LABELS.app] ?? '';
    const release = container.labels[LABELS.release] ?? '';
    if (
      !network ||
      container.network !== network.id ||
      !isOwnedByRelease(network.labels, this.instanceId, app, release)
    ) {
      throw releaseNetworkReplaced(idOrName);
    }
    assertBoundToNetwork(stored, network, idOrName);
    container.state = 'running';
    container.exitCode = null;
  }

  async stopContainer(idOrName: string, options: StopOptions = {}): Promise<void> {
    this.assertNotSettled();
    checkStopTimeout(options.timeoutSeconds ?? DEFAULT_STOP_TIMEOUT_SECONDS);
    const container = this.owned(this.host.containers, idOrName, 'Container');
    if (container.state === 'running' || container.state === 'restarting') {
      container.state = 'exited';
      container.exitCode = 0;
    }
  }

  async removeContainer(idOrName: string, options: RemoveOptions = {}): Promise<void> {
    this.assertNotSettled();
    const container = this.owned(this.host.containers, idOrName, 'Container');
    if (container.state === 'running' && !options.force) {
      throw new EngineError(
        'conflict',
        `Container ${container.name} is running.`,
        'Stop it first or remove it with force.',
      );
    }
    this.host.containers.delete(container.id);
  }

  async containerLogs(idOrName: string, options: LogOptions): Promise<void> {
    options.signal?.throwIfAborted();
    const { output } = this.owned(this.host.containers, idOrName, 'Container');
    if (output === '') return;
    const lines = output.split('\n');
    const ended = lines.at(-1) === '';
    if (ended) lines.pop();
    options.onOutput(Buffer.from(lines.slice(-options.tail).join('\n') + (ended ? '\n' : '')));
  }

  async listImages(filter?: LabelFilter): Promise<ImageSummary[]> {
    return [...this.host.images.values()]
      .filter((image) => matchesFilter(image.labels, this.instanceId, filter))
      .map(toImageSummary);
  }

  async removeImage(idOrName: string): Promise<void> {
    this.assertNotSettled();
    const image = findImage(this.host.images, idOrName);
    if (!image) throw new EngineError('not_found', `Image ${idOrName} does not exist.`);
    if (!isOwned(image.labels, this.instanceId)) throw notOwned('Image', idOrName);
    const inUse = [...this.host.containers.values()].some(
      (container) => container.image === image.id || image.tags.includes(container.image),
    );
    if (inUse) throw new EngineError('conflict', `Image ${idOrName} is used by a container.`);
    this.host.images.delete(image.id);
  }

  private assertNotSettled(): void {
    if (this.settling) throw engineSettled();
  }

  private owned<T extends FakeObject>(map: Map<string, T>, idOrName: string, kind: string): T {
    const object = findIn(map, idOrName);
    if (!object) throw new EngineError('not_found', `${kind} ${idOrName} does not exist.`);
    if (!isOwned(object.labels, this.instanceId)) throw notOwned(kind, idOrName);
    return object;
  }
}

/**
 * The stored container as Docker's inspection reports it: its name and labels, the host options as created, no mounts,
 * and endpoints keyed by network name with their aliases and the network id Docker will resolve at start.
 */
function inspectView(id: string, definition: ContainerDefinition): unknown {
  return {
    Id: id,
    Name: `/${definition.name}`,
    Config: { Labels: definition.Labels },
    HostConfig: definition.HostConfig,
    Mounts: [],
    NetworkSettings: {
      Networks: Object.fromEntries(
        Object.entries(definition.NetworkingConfig.EndpointsConfig).map(([key, endpoint]) => [
          key,
          { NetworkID: endpoint.NetworkID ?? '', Aliases: [...endpoint.Aliases] },
        ]),
      ),
    },
  };
}

function toNetworkSummary(network: FakeObject): NetworkSummary {
  return {
    id: network.id,
    name: network.name,
    app: network.labels[LABELS.app] ?? '',
    release: network.labels[LABELS.release] ?? '',
  };
}

function toContainerSummary(container: FakeContainer): ContainerSummary {
  return {
    id: container.id,
    name: container.name,
    app: container.labels[LABELS.app] ?? '',
    release: container.labels[LABELS.release] ?? '',
    service: container.labels[LABELS.service] ?? '',
    image: container.image,
    state: container.state,
  };
}

function toImageSummary(image: FakeImage): ImageSummary {
  return {
    id: image.id,
    tags: [...image.tags],
    app: labelOrNull(image.labels, LABELS.app),
    service: labelOrNull(image.labels, LABELS.service),
    release: labelOrNull(image.labels, LABELS.release),
  };
}
