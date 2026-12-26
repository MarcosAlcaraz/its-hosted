import Docker from 'dockerode';
import {
  DEFAULT_STOP_TIMEOUT_SECONDS,
  type ContainerDetails,
  type ContainerEngine,
  type ContainerState,
  type ContainerSummary,
  type ImageSummary,
  type NetworkScope,
  type NetworkSummary,
  type RemoveOptions,
  type StopOptions,
  type VolumeSummary,
} from './engine.js';
import {
  EngineError,
  isEngineError,
  notOwned,
  notReleaseNetwork,
  releaseNetworkReplaced,
} from './errors.js';
import {
  LABELS,
  assertValidInstanceId,
  isOwned,
  isOwnedByRelease,
  isOwnedVolume,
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
  networkName,
  type PolicyOptions,
} from './policy.js';
import { checkStopTimeout, parseNetworkScope, type ServiceSpec } from './spec.js';

/**
 * The part of the dockerode client the engine uses. Keeping it narrow lets unit tests stub Docker, and keeps every
 * other dockerode feature (exec, attach, raw options) out of reach.
 */
export interface DockerClient {
  createContainer(options: Docker.ContainerCreateOptions): Promise<{ id: string }>;
  getContainer(id: string): {
    inspect(): Promise<Docker.ContainerInspectInfo>;
    start(): Promise<unknown>;
    stop(options?: { t?: number }): Promise<unknown>;
    remove(options?: { force?: boolean }): Promise<unknown>;
  };
  listContainers(options?: Docker.ContainerListOptions): Promise<Docker.ContainerInfo[]>;

  createNetwork(options: Docker.NetworkCreateOptions): Promise<{ id: string }>;
  getNetwork(id: string): {
    inspect(): Promise<Docker.NetworkInspectInfo>;
    remove(): Promise<unknown>;
  };
  listNetworks(options?: Docker.NetworkListOptions): Promise<Docker.NetworkInspectInfo[]>;

  /**
   * Volumes have no id, and deleting one by name would hit whichever volume holds the name at that moment. So there is
   * no plain removal here: volumes are deleted only through a prune that Docker filters on their labels, and only
   * after a listing shows that no other volume carries those labels.
   */
  getVolume(name: string): {
    inspect(): Promise<Docker.VolumeInspectInfo>;
  };
  listVolumes(options?: Docker.VolumeListOptions): Promise<{
    Volumes: Docker.VolumeInspectInfo[] | null;
  }>;
  pruneVolumes(options: {
    filters: { label: string[]; all: ['true'] };
  }): Promise<{ VolumesDeleted?: string[] | null }>;

  getImage(name: string): {
    inspect(): Promise<Docker.ImageInspectInfo>;
    /** `noprune` keeps untagged parent images, which may belong to someone else. */
    remove(options: { noprune: true }): Promise<unknown>;
  };
  listImages(options?: Docker.ListImagesOptions): Promise<Docker.ImageInfo[]>;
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

  constructor(options: DockerEngineOptions) {
    assertValidInstanceId(options.instanceId);
    this.instanceId = options.instanceId;
    this.policy = new ContainerPolicy(options.instanceId, options);
    this.docker = options.client ?? new Docker();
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
    const created = await this.run(`create network ${name}`, () =>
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
    await this.run(`remove network ${network.Name}`, () =>
      this.docker.getNetwork(network.Id).remove(),
    );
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
    const created = await this.run(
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

  async inspectContainer(idOrName: string): Promise<ContainerDetails> {
    const info = await this.ownedContainer(idOrName);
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

  async startContainer(idOrName: string): Promise<void> {
    const info = await this.ownedContainer(idOrName);
    // The labels say who owns the container, not how it runs: someone with Docker access can create a container with
    // this installation's labels and unsafe options. Docker starts what it stored, so the stored options are checked.
    this.policy.assertStartable(info, idOrName);
    await this.assertOnReleaseNetwork(info, idOrName);
    await this.run(`start container ${idOrName}`, () => this.docker.getContainer(info.Id).start(), {
      alreadyDone: true,
      notFound: `Container ${idOrName} or its release network no longer exists.`,
    });
  }

  async stopContainer(idOrName: string, options: StopOptions = {}): Promise<void> {
    const timeout = options.timeoutSeconds ?? DEFAULT_STOP_TIMEOUT_SECONDS;
    checkStopTimeout(timeout);
    const info = await this.ownedContainer(idOrName);
    await this.run(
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
    await this.run(
      `remove container ${idOrName}`,
      () => this.docker.getContainer(info.Id).remove({ force: options.force ?? false }),
      { conflict: runningConflict(idOrName) },
    );
  }

  async listVolumes(filter?: LabelFilter): Promise<VolumeSummary[]> {
    const result = await this.run('list volumes', () =>
      this.docker.listVolumes({ filters: { label: labelSelectors(this.instanceId, filter) } }),
    );
    return (result.Volumes ?? [])
      .filter(
        (volume) =>
          matchesFilter(volume.Labels, this.instanceId, filter) &&
          isOwnedVolume(volume.Labels, this.instanceId, volume.Name),
      )
      .map((volume) => ({ name: volume.Name, app: labelOrNull(volume.Labels, LABELS.app) }));
  }

  /**
   * Volumes have no id to pin, so the deletion itself carries the ownership check: Docker prunes only unused volumes
   * whose labels name this installation and this volume. If the volume is replaced after the inspection, the
   * replacement lacks those labels and is never deleted.
   *
   * The prune cannot filter on the volume name, so it would also delete any other volume that carries the same labels,
   * for example a copy made with its labels. The engine lists the volumes those labels select and prunes only when the
   * checked volume is the only one; otherwise it refuses and deletes nothing.
   */
  async removeVolume(name: string): Promise<void> {
    const volume = await this.ownedVolume(name);
    const selectors = [`${LABELS.instance}=${this.instanceId}`, `${LABELS.volume}=${volume.Name}`];
    const listed = await this.run('list volumes', () =>
      this.docker.listVolumes({ filters: { label: selectors } }),
    );
    // Docker may ignore the filter, so the labels are matched again here.
    const selected = (listed.Volumes ?? []).filter((candidate) =>
      isOwnedVolume(candidate.Labels, this.instanceId, volume.Name),
    );
    if (selected.some((candidate) => candidate.Name !== volume.Name)) {
      throw new EngineError(
        'conflict',
        `Another volume carries the labels of volume ${name}, so it cannot be removed alone.`,
        "Remove the other volume outside It's Hosted first.",
      );
    }
    const report = await this.run(`remove volume ${name}`, () =>
      this.docker.pruneVolumes({ filters: { label: selectors, all: ['true'] } }),
    );
    const deleted = report.VolumesDeleted ?? [];
    if (deleted.some((deletedName) => deletedName !== volume.Name)) {
      // Only possible if a volume with the same labels was created between the listing and the prune.
      throw new EngineError(
        'engine_failed',
        `Docker removed more than volume ${name}: another volume with its labels appeared during the removal.`,
      );
    }
    if (deleted.includes(volume.Name)) return;
    // Docker skipped it: the volume is in use, was removed by someone else, or was replaced by a foreign one.
    await this.ownedVolume(name);
    throw new EngineError('conflict', `Volume ${name} is used by a container.`);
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
    await this.run(
      `remove image ${idOrName}`,
      () => this.docker.getImage(image.Id).remove({ noprune: true }),
      { conflict: `Image ${idOrName} is used by a container or has several tags.` },
    );
  }

  private async ownedContainer(idOrName: string): Promise<Docker.ContainerInspectInfo> {
    const info = await this.run(`inspect container ${idOrName}`, () =>
      this.docker.getContainer(idOrName).inspect(),
    );
    this.assertOwned(info.Config?.Labels, 'Container', idOrName);
    return info;
  }

  private async ownedVolume(name: string): Promise<Docker.VolumeInspectInfo> {
    const volume = await this.run(`inspect volume ${name}`, () =>
      this.docker.getVolume(name).inspect(),
    );
    if (volume.Name !== name || !isOwnedVolume(volume.Labels, this.instanceId, volume.Name)) {
      throw notOwned('Volume', name);
    }
    return volume;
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
