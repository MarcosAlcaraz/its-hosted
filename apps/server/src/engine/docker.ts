import { addAbortSignal, type Readable } from 'node:stream';
import Docker from 'dockerode';
import { untilAborted } from '../abort.js';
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
  isEngineError,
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
  labelSelectors,
  matchesFilter,
  ownLabels,
  type LabelFilter,
  type Labels,
} from './labels.js';
import {
  ContainerPolicy,
  assertBoundToNetwork,
  assertPlainVolume,
  isReleaseNetwork,
  networkName,
  releaseNetworkRefs,
  type ReleaseNetworkRef,
  type PolicyOptions,
} from './policy.js';
import {
  checkStopTimeout,
  parseNetworkScope,
  type ResourceLimits,
  type ServiceSpec,
} from './spec.js';

/**
 * The part of the dockerode client the engine uses. Keeping it narrow lets unit tests stub Docker, and keeps every
 * other dockerode feature (exec, attach, raw options) out of reach.
 */
export interface DockerClient {
  createContainer(options: Docker.ContainerCreateOptions): Promise<{ id: string }>;
  getContainer(id: string): {
    /** `abortSignal` cancels the HTTP request to Docker. */
    inspect(options?: { abortSignal?: AbortSignal }): Promise<Docker.ContainerInspectInfo>;
    start(): Promise<unknown>;
    stop(options?: { t?: number }): Promise<unknown>;
    remove(options?: { force?: boolean }): Promise<unknown>;
  };
  listContainers(options?: Docker.ContainerListOptions): Promise<Docker.ContainerInfo[]>;

  /**
   * Only to read the log of a container as a stream. dockerode's own `logs` streams only a log it follows without end,
   * and otherwise returns the whole answer in one buffer, whatever its size.
   */
  modem: {
    dial(request: LogRequest, callback: (error: unknown, answer: unknown) => void): void;
  };

  createNetwork(options: Docker.NetworkCreateOptions): Promise<{ id: string }>;
  getNetwork(id: string): {
    /** dockerode ignores `abortSignal` here, so the engine also stops waiting when it aborts. */
    inspect(options?: { abortSignal?: AbortSignal }): Promise<Docker.NetworkInspectInfo>;
    remove(): Promise<unknown>;
    /** Only to join the gateway container to a release network. */
    connect(options: { Container: string }): Promise<unknown>;
    /** Only to take the gateway container out of a release network that is being removed. */
    disconnect(options: { Container: string }): Promise<unknown>;
  };
  listNetworks(options?: Docker.NetworkListOptions): Promise<Docker.NetworkInspectInfo[]>;

  /** Only to check the volumes of a container before it starts. The engine creates and deletes none. */
  getVolume(name: string): {
    inspect(): Promise<Docker.VolumeInspectInfo>;
  };

  getImage(name: string): {
    inspect(): Promise<Docker.ImageInspectInfo>;
    /** `noprune` keeps untagged parent images, which may belong to someone else. */
    remove(options: { noprune: true }): Promise<unknown>;
  };
  listImages(options?: Docker.ListImagesOptions): Promise<Docker.ImageInfo[]>;
}

/** A request for the log of a container, as docker-modem takes it. With `isStream`, the answer is a `Readable`. */
export interface LogRequest {
  path: `/containers/${string}/logs?`;
  method: 'GET';
  isStream: true;
  statusCodes: Readonly<Record<number, true | string>>;
  options: { stdout: true; stderr: true; tail: number; follow: false };
  abortSignal?: AbortSignal;
}

export interface DockerEngineOptions extends PolicyOptions {
  instanceId: string;
  /** A Docker client. Defaults to dockerode with its usual connection settings (`DOCKER_HOST` or the local socket). */
  client?: DockerClient;
}

const CONTAINER_STATES = new Set<ContainerState>([
  'created',
  'running',
  'paused',
  'restarting',
  'removing',
  'exited',
  'dead',
]);

/**
 * `ContainerEngine` on a real Docker daemon. Before every change it inspects the object, checks the instance label and
 * then acts on the inspected id, so a name that is reused in between cannot redirect the change.
 */
export class DockerContainerEngine implements ContainerEngine {
  readonly instanceId: string;
  readonly policy: ContainerPolicy;
  private readonly docker: DockerClient;
  /** The changes that Docker has not answered yet. */
  private readonly changes = new Set<Promise<unknown>>();
  private settling = false;

  constructor(options: DockerEngineOptions) {
    assertValidInstanceId(options.instanceId);
    this.instanceId = options.instanceId;
    this.policy = new ContainerPolicy(options.instanceId, options);
    this.docker = options.client ?? new Docker();
  }

  async settle(): Promise<void> {
    this.settling = true;
    await Promise.allSettled(this.changes);
  }

  async createNetwork(scope: NetworkScope): Promise<NetworkSummary> {
    const { app, release } = parseNetworkScope(scope);
    const name = networkName(this.instanceId, app, release);
    const existing = await this.run(`list networks`, () =>
      this.docker.listNetworks({ filters: { name: [name] } }),
    );
    if (existing.some((network) => network.Name === name)) {
      throw new EngineError('conflict', `Network ${name} already exists.`);
    }
    const labels = ownLabels(this.instanceId, { app, release });
    const created = await this.change(`create network ${name}`, () =>
      this.docker.createNetwork({
        Name: name,
        Driver: 'bridge',
        CheckDuplicate: true,
        Attachable: false,
        Labels: labels,
      }),
    );
    return { id: created.id, name, app, release };
  }

  async listNetworks(filter?: LabelFilter): Promise<NetworkSummary[]> {
    const networks = await this.run('list networks', () =>
      this.docker.listNetworks({ filters: { label: labelSelectors(this.instanceId, filter) } }),
    );
    return networks
      .filter((network) => matchesFilter(network.Labels, this.instanceId, filter))
      .map((network) => ({
        id: network.Id,
        name: network.Name,
        app: network.Labels?.[LABELS.app] ?? '',
        release: network.Labels?.[LABELS.release] ?? '',
      }));
  }

  async removeNetwork(idOrName: string): Promise<void> {
    const network = await this.ownedNetwork(idOrName);
    // Running containers show up as endpoints; created ones only name the network in their host config.
    const created = await this.run('list containers', () =>
      this.docker.listContainers({
        all: true,
        filters: { label: labelSelectors(this.instanceId) },
      }),
    );
    const attached = created.some(
      (container) =>
        container.Labels[LABELS.network] === network.Id ||
        [network.Name, network.Id].includes(container.HostConfig?.NetworkMode ?? ''),
    );
    if (attached || Object.keys(network.Containers ?? {}).length > 0) {
      throw new EngineError('conflict', `Network ${network.Name} still has containers attached.`);
    }
    await this.change(`remove network ${network.Name}`, () =>
      this.docker.getNetwork(network.Id).remove(),
    );
  }

  /**
   * The gateway container is found by name and proves it is the gateway by holding its fixed addresses. Each network
   * is inspected by id and must be a release network of this installation; Docker then gets the inspected ids, so a
   * container or network that is replaced in between is never joined: the call fails, and the next one tries again.
   * When `signal` aborts, an inspection is given up at once. A join that was already sent is waited for, because Docker
   * may still make it after the server has given its lock away. No other is sent, and the call rejects with the reason.
   */
  async attachGateway(
    gateway: GatewayContainer,
    networks: readonly ReleaseNetworkRef[],
    options: InspectOptions = {},
  ): Promise<void> {
    const { signal } = options;
    const wanted = releaseNetworkRefs(networks);
    if (wanted.length === 0) return;
    // A new object for each call: dockerode deletes `abortSignal` from the options it is given.
    const request = () => (signal === undefined ? undefined : { abortSignal: signal });
    const info = await this.cancellable('inspect the gateway container', signal, () =>
      this.docker.getContainer(gateway.container).inspect(request()),
    );
    const endpoints = Object.values(info.NetworkSettings?.Networks ?? {});
    const addresses = new Set(endpoints.map((endpoint) => endpoint.IPAddress));
    if (!gateway.addresses.every((address) => addresses.has(address))) throw notGateway();
    const joined = new Set(endpoints.map((endpoint) => endpoint.NetworkID));
    const failures: unknown[] = [];
    for (const scope of wanted) {
      const { id } = scope;
      try {
        // Also a joined network: an upstream must not resolve in another app's or release's network.
        const network = await this.cancellable('inspect a release network', signal, () =>
          this.docker.getNetwork(id).inspect(request()),
        );
        if (
          network.Id !== id ||
          !isReleaseNetwork(this.instanceId, scope, network.Name, network.Labels)
        ) {
          throw notUpstreamNetwork(id);
        }
        if (joined.has(id)) continue;
        signal?.throwIfAborted();
        await this.change('join the gateway to a release network', () =>
          this.docker.getNetwork(id).connect({ Container: info.Id }),
        );
        joined.add(id);
      } catch (error) {
        signal?.throwIfAborted();
        failures.push(error);
      }
    }
    signal?.throwIfAborted();
    const failure = joinFailure(failures);
    if (failure !== undefined) throw failure;
  }

  /**
   * The gateway container and each network are checked as in `attachGateway`, Docker gets the inspected ids, and `signal`
   * does the same. A network that cannot be left does not hold back the others.
   */
  async detachGateway(
    gateway: GatewayContainer,
    networks: readonly ReleaseNetworkRef[],
    options: InspectOptions = {},
  ): Promise<void> {
    const { signal } = options;
    const wanted = releaseNetworkRefs(networks);
    if (wanted.length === 0) return;
    const request = () => (signal === undefined ? undefined : { abortSignal: signal });
    let info: Docker.ContainerInspectInfo;
    try {
      info = await this.cancellable('inspect the gateway container', signal, () =>
        this.docker.getContainer(gateway.container).inspect(request()),
      );
    } catch (error) {
      if (isEngineError(error, 'not_found')) return;
      throw error;
    }
    const endpoints = Object.values(info.NetworkSettings?.Networks ?? {});
    const addresses = new Set(endpoints.map((endpoint) => endpoint.IPAddress));
    if (!gateway.addresses.every((address) => addresses.has(address))) throw notGateway();
    const joined = new Set(endpoints.map((endpoint) => endpoint.NetworkID));
    const failures: unknown[] = [];
    for (const scope of wanted) {
      const { id } = scope;
      if (!joined.has(id)) continue;
      try {
        const network = await this.cancellable('inspect a release network', signal, () =>
          this.docker.getNetwork(id).inspect(request()),
        );
        if (
          network.Id !== id ||
          !isReleaseNetwork(this.instanceId, scope, network.Name, network.Labels)
        ) {
          throw notUpstreamNetwork(id);
        }
        signal?.throwIfAborted();
        await this.change('take the gateway out of a release network', () =>
          this.docker.getNetwork(id).disconnect({ Container: info.Id }),
        );
      } catch (error) {
        signal?.throwIfAborted();
        if (!isEngineError(error, 'not_found')) failures.push(error);
      }
    }
    signal?.throwIfAborted();
    const failure = leaveFailure(failures);
    if (failure !== undefined) throw failure;
  }

  checkService(spec: ServiceSpec): ResourceLimits {
    return this.policy.check(spec);
  }

  async createService(spec: ServiceSpec): Promise<ContainerSummary> {
    const unbound = this.policy.build(spec);
    const name = unbound.HostConfig.NetworkMode;
    const app = unbound.Labels[LABELS.app] ?? '';
    const release = unbound.Labels[LABELS.release] ?? '';
    const network = await this.ownedNetwork(name);
    if (network.Name !== name || !isOwnedByRelease(network.Labels, this.instanceId, app, release)) {
      throw notReleaseNetwork(name, app, release);
    }
    // Docker gets the inspected id, not the reusable name: if the network is replaced after the check, creation fails.
    const definition = this.policy.bindNetwork(unbound, network.Id);
    const created = await this.change(
      `create container ${definition.name}`,
      () => this.docker.createContainer(definition),
      {
        notFound: `Image ${definition.Image} or network ${name} is not on this server.`,
        conflict: `Container ${definition.name} already exists.`,
      },
    );
    return {
      id: created.id,
      name: definition.name,
      app: definition.Labels[LABELS.app] ?? '',
      release: definition.Labels[LABELS.release] ?? '',
      service: definition.Labels[LABELS.service] ?? '',
      image: definition.Image,
      state: 'created',
    };
  }

  async inspectContainer(
    idOrName: string,
    options: InspectOptions = {},
  ): Promise<ContainerDetails> {
    const info = await this.ownedContainer(idOrName, options.signal);
    const state = toState(info.State.Status);
    const host = info.HostConfig;
    return {
      id: info.Id,
      name: info.Name.replace(/^\//, ''),
      app: info.Config.Labels[LABELS.app] ?? '',
      release: info.Config.Labels[LABELS.release] ?? '',
      service: info.Config.Labels[LABELS.service] ?? '',
      image: info.Config.Image,
      state,
      resources: {
        memoryMiB: (host.Memory ?? 0) / (1024 * 1024),
        cpus: (host.NanoCpus ?? 0) / 1_000_000_000,
        pids: host.PidsLimit ?? 0,
      },
      exitCode: state === 'exited' || state === 'dead' ? info.State.ExitCode : null,
      oomKilled: info.State.OOMKilled,
      restartCount: info.RestartCount,
    };
  }

  async listContainers(filter?: LabelFilter): Promise<ContainerSummary[]> {
    const containers = await this.run('list containers', () =>
      this.docker.listContainers({
        all: true,
        filters: { label: labelSelectors(this.instanceId, filter) },
      }),
    );
    return containers
      .filter((container) => matchesFilter(container.Labels, this.instanceId, filter))
      .map((container) => ({
        id: container.Id,
        name: (container.Names[0] ?? '').replace(/^\//, ''),
        app: container.Labels[LABELS.app] ?? '',
        release: container.Labels[LABELS.release] ?? '',
        service: container.Labels[LABELS.service] ?? '',
        image: container.Image,
        state: toState(container.State),
      }));
  }

  async startContainer(idOrName: string, options: StartOptions = {}): Promise<void> {
    const info = await this.ownedContainer(idOrName);
    // The labels say who owns the container, not how it runs: someone with Docker access can create a container with
    // this installation's labels and unsafe options. Docker starts what it stored, so the stored options are checked.
    this.policy.assertStartable(info, idOrName, options.limits);
    await this.assertPlainVolumes(info, idOrName);
    await this.assertOnReleaseNetwork(info, idOrName);
    await this.change(
      `start container ${idOrName}`,
      () => this.docker.getContainer(info.Id).start(),
      {
        alreadyDone: true,
        notFound: `Container ${idOrName} or its release network no longer exists.`,
      },
    );
  }

  async stopContainer(idOrName: string, options: StopOptions = {}): Promise<void> {
    const timeout = options.timeoutSeconds ?? DEFAULT_STOP_TIMEOUT_SECONDS;
    checkStopTimeout(timeout);
    const info = await this.ownedContainer(idOrName);
    await this.change(
      `stop container ${idOrName}`,
      () => this.docker.getContainer(info.Id).stop({ t: timeout }),
      { alreadyDone: true },
    );
  }

  async removeContainer(idOrName: string, options: RemoveOptions = {}): Promise<void> {
    const info = await this.ownedContainer(idOrName);
    if (info.State.Running && !options.force) {
      throw runningConflict(idOrName);
    }
    await this.change(
      `remove container ${idOrName}`,
      () => this.docker.getContainer(info.Id).remove({ force: options.force ?? false }),
      { conflict: runningConflict(idOrName) },
    );
  }

  async containerLogs(idOrName: string, options: LogOptions): Promise<void> {
    const { onOutput, signal, tail } = options;
    if (!Number.isInteger(tail) || tail < 1) {
      throw new EngineError('invalid_spec', 'The number of log lines must be a positive integer.');
    }
    const info = await this.ownedContainer(idOrName, signal);
    await this.cancellable(`read the log of container ${idOrName}`, signal, async () => {
      const answer = await this.openLog(info.Id, tail, signal);
      if (signal !== undefined) addAbortSignal(signal, answer);
      const frames = new LogFrames(onOutput);
      for await (const chunk of answer) frames.write(chunk as Buffer);
    });
  }

  private openLog(id: string, tail: number, signal: AbortSignal | undefined): Promise<Readable> {
    return new Promise((resolve, reject) => {
      this.docker.modem.dial(
        {
          path: `/containers/${id}/logs?`,
          method: 'GET',
          isStream: true,
          statusCodes: { 200: true, 404: 'no such container', 500: 'server error' },
          options: { stdout: true, stderr: true, tail, follow: false },
          ...(signal === undefined ? {} : { abortSignal: signal }),
        },
        (error, answer) => (error ? reject(error) : resolve(answer as Readable)),
      );
    });
  }

  async listImages(filter?: LabelFilter): Promise<ImageSummary[]> {
    const images = await this.run('list images', () =>
      this.docker.listImages({ filters: { label: labelSelectors(this.instanceId, filter) } }),
    );
    return images
      .filter((image) => matchesFilter(image.Labels, this.instanceId, filter))
      .map((image) => ({
        id: image.Id,
        tags: (image.RepoTags ?? []).filter((tag) => tag !== '<none>:<none>'),
        app: labelOrNull(image.Labels, LABELS.app),
        service: labelOrNull(image.Labels, LABELS.service),
        release: labelOrNull(image.Labels, LABELS.release),
      }));
  }

  async removeImage(idOrName: string): Promise<void> {
    const image = await this.run(`inspect image ${idOrName}`, () =>
      this.docker.getImage(idOrName).inspect(),
    );
    this.assertOwned(image.Config?.Labels, 'Image', idOrName);
    // Without `noprune`, Docker also deletes untagged parent images, whose labels were never checked.
    await this.change(
      `remove image ${idOrName}`,
      () => this.docker.getImage(image.Id).remove({ noprune: true }),
      { conflict: `Image ${idOrName} is used by a container or has several tags.` },
    );
  }

  private async ownedContainer(
    idOrName: string,
    signal?: AbortSignal,
  ): Promise<Docker.ContainerInspectInfo> {
    signal?.throwIfAborted();
    const info = await this.run(`inspect container ${idOrName}`, () =>
      this.docker
        .getContainer(idOrName)
        .inspect(signal === undefined ? undefined : { abortSignal: signal }),
    ).catch((error: unknown) => {
      // A cancelled request is not a Docker failure.
      signal?.throwIfAborted();
      throw error;
    });
    this.assertOwned(info.Config?.Labels, 'Container', idOrName);
    return info;
  }

  /**
   * The policy has already refused every mount except volumes the image declares. Those are created by Docker, but a
   * volume driver or the options of the local driver can still expose a host path, so each one is looked up. A volume
   * cannot be replaced afterwards: Docker keeps the volumes of a container, started or not, until it is removed.
   */
  private async assertPlainVolumes(
    info: Docker.ContainerInspectInfo,
    idOrName: string,
  ): Promise<void> {
    for (const { Name: name } of info.Mounts ?? []) {
      const volume = await this.run(`inspect volumes of container ${idOrName}`, () =>
        this.docker.getVolume(name ?? '').inspect(),
      );
      assertPlainVolume(volume, name, idOrName);
    }
  }

  private async ownedNetwork(idOrName: string): Promise<Docker.NetworkInspectInfo> {
    const info = await this.run(`inspect network ${idOrName}`, () =>
      this.docker.getNetwork(idOrName).inspect(),
    );
    this.assertOwned(info.Labels, 'Network', idOrName);
    return info;
  }

  /**
   * Before a start, checks that the container is still bound to the release network it was created on: the network
   * with the recorded id still exists, belongs to the container's release, and is the only one Docker will attach,
   * pinned by its id. A network removed and created again under the same name is refused rather than joined, also when
   * that happens after this check: Docker then looks the network up by the pinned id and fails.
   */
  private async assertOnReleaseNetwork(
    info: Docker.ContainerInspectInfo,
    idOrName: string,
  ): Promise<void> {
    const labels = info.Config.Labels;
    const networkId = labels[LABELS.network];
    const app = labels[LABELS.app];
    const release = labels[LABELS.release];
    if (!networkId || app === undefined || release === undefined) {
      throw releaseNetworkReplaced(idOrName);
    }
    const network = await this.run(`inspect network of container ${idOrName}`, () =>
      this.docker.getNetwork(networkId).inspect(),
    ).catch((error: unknown) => {
      throw isEngineError(error, 'not_found') ? releaseNetworkReplaced(idOrName) : error;
    });
    if (
      network.Id !== networkId ||
      !isOwnedByRelease(network.Labels, this.instanceId, app, release)
    ) {
      throw releaseNetworkReplaced(idOrName);
    }
    assertBoundToNetwork(info, { id: network.Id, name: network.Name }, idOrName);
  }

  private assertOwned(labels: Labels | null | undefined, kind: string, idOrName: string): void {
    if (!isOwned(labels, this.instanceId)) throw notOwned(kind, idOrName);
  }

  /**
   * Runs a Docker call that only reads and that `signal` cancels: it is not sent once the signal has aborted, and the
   * call rejects with the signal's reason as soon as it aborts, even when the client keeps waiting for Docker. Never use
   * it for a change: Docker may still make one that nobody waits for.
   */
  private async cancellable<T>(
    action: string,
    signal: AbortSignal | undefined,
    call: () => Promise<T>,
  ): Promise<T> {
    signal?.throwIfAborted();
    try {
      return await this.run(action, () => untilAborted(call(), signal));
    } catch (error) {
      // A cancelled request is not a Docker failure.
      signal?.throwIfAborted();
      throw error;
    }
  }

  /**
   * Sends a change to Docker. Every call that changes something goes through here, so `settle` knows it. Its checks have
   * been made by then: after `settle` began, nothing is sent any more, however late Docker answers a check.
   */
  private change<T>(
    action: string,
    call: () => Promise<T>,
    on?: { notFound?: string; conflict?: string | EngineError; alreadyDone?: boolean },
  ): Promise<T> {
    return this.run(
      action,
      async () => {
        if (this.settling) throw engineSettled();
        const sent = call();
        this.changes.add(sent);
        try {
          return await sent;
        } finally {
          this.changes.delete(sent);
        }
      },
      on,
    );
  }

  /** Runs a Docker call and turns its failures into engine errors without passing Docker's text through. */
  private async run<T>(
    action: string,
    call: () => Promise<T>,
    on: { notFound?: string; conflict?: string | EngineError; alreadyDone?: boolean } = {},
  ): Promise<T> {
    try {
      return await call();
    } catch (error) {
      const status = statusCode(error);
      if (status === 304 && on.alreadyDone) return undefined as T;
      throw translate(error, status, action, on);
    }
  }
}

/** Bytes before each part of a container's log: the stream, three zeros and the length of the part. */
const LOG_HEADER_BYTES = 8;

/**
 * Takes the output out of a container's log as it comes. App containers have no terminal, so Docker sends their output
 * in frames, each with a header. Headers and frames can be split anywhere between two chunks, and a frame can say it is
 * 4 GiB long, so only the current header is held.
 */
class LogFrames {
  readonly #onOutput: (chunk: Buffer) => void;
  readonly #header = Buffer.alloc(LOG_HEADER_BYTES);
  #headerBytes = 0;
  /** Bytes of the current frame that are still to come. */
  #left = 0;

  constructor(onOutput: (chunk: Buffer) => void) {
    this.#onOutput = onOutput;
  }

  write(chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length) {
      if (this.#left > 0) {
        const part = chunk.subarray(offset, offset + this.#left);
        this.#onOutput(part);
        this.#left -= part.length;
        offset += part.length;
        continue;
      }
      const copied = chunk.copy(this.#header, this.#headerBytes, offset);
      this.#headerBytes += copied;
      offset += copied;
      if (this.#headerBytes < LOG_HEADER_BYTES) return;
      this.#headerBytes = 0;
      this.#left = this.#header.readUInt32BE(4);
    }
  }
}

function runningConflict(idOrName: string): EngineError {
  return new EngineError(
    'conflict',
    `Container ${idOrName} is running.`,
    'Stop it first or remove it with force.',
  );
}

function toState(status: string): ContainerState {
  return CONTAINER_STATES.has(status as ContainerState) ? (status as ContainerState) : 'dead';
}

function statusCode(error: unknown): number | undefined {
  if (typeof error === 'object' && error !== null && 'statusCode' in error) {
    const value = (error as { statusCode: unknown }).statusCode;
    if (typeof value === 'number') return value;
  }
  return undefined;
}

function translate(
  error: unknown,
  status: number | undefined,
  action: string,
  on: { notFound?: string; conflict?: string | EngineError },
): EngineError {
  if (error instanceof EngineError) return error;
  if (status === 404) {
    const subject = action.replace(/^\w+ /, '');
    return new EngineError('not_found', on.notFound ?? `${capitalize(subject)} does not exist.`);
  }
  if (status === 409 || (status === 403 && action.startsWith('remove network'))) {
    if (on.conflict instanceof EngineError) return on.conflict;
    return new EngineError('conflict', on.conflict ?? `Docker could not ${action}: conflict.`);
  }
  if (status === undefined) {
    return new EngineError(
      'engine_failed',
      `Docker could not ${action}: the engine is not reachable.`,
      'Check that Docker is running and that the server can reach its socket.',
    );
  }
  return new EngineError('engine_failed', `Docker could not ${action} (HTTP ${status}).`);
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
