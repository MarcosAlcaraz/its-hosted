import { untilAborted } from '../abort.js';
import type {
  ContainerDetails,
  ContainerEngine,
  ContainerSummary,
  GatewayContainer,
  ImageSummary,
  NetworkSummary,
} from '../engine/engine.js';
import { EngineError, isEngineError } from '../engine/errors.js';
import type { ReleaseRecord, ServiceConfig } from '../store/apps.js';
import type { Store } from '../store/store.js';
import { engineCode, ReleaseError } from './failure.js';
import { serviceSpec } from './plan.js';

/** How long a container of a replaced or stopped release has to end after SIGTERM. */
const STOP_SECONDS = 10;

/** What must stay when the leftovers of an app are removed. */
export interface Keep {
  /** The current release: its recorded containers and network stay. */
  live: ReleaseRecord | undefined;
  /** Images that kept releases use, by id. */
  images: ReadonlySet<string>;
  /** A release that is being built: its images stay, although they are not recorded yet. */
  building: string | undefined;
  /** Releases whose containers get time to end before they are removed. */
  graceful: ReadonlySet<string>;
}

/**
 * The containers, network and images of releases. A release's network and containers are recorded by id as soon as they
 * are created, and only recorded containers are started: labels can be copied, ids cannot. Leftovers are found by
 * label, so what was created right before a crash, and never recorded, is removed too.
 *
 * Every call stops waiting for Docker when `signal` aborts.
 */
export class ReleaseRuntime {
  readonly #engine: ContainerEngine;
  readonly #gateway: GatewayContainer;
  readonly #store: Store;

  constructor(engine: ContainerEngine, gateway: GatewayContainer, store: Store) {
    this.#engine = engine;
    this.#gateway = gateway;
    this.#store = store;
  }

  /** Creates the network of a release and a container for each service. Returns the release with their ids. */
  async create(release: ReleaseRecord, signal: AbortSignal): Promise<ReleaseRecord> {
    const { id, app, name } = release;
    const network = await this.#createNetwork(app, name, signal);
    const containers = new Map<string, string>();
    this.#store.apps.setRuntime(id, network.id, containers);
    for (const service of release.services) {
      const image = release.images.get(service.name);
      if (image === undefined) throw new Error('The release has a service without an image.');
      const created = await forService(service, () =>
        untilAborted(this.#engine.createService(serviceSpec(app, name, service, image)), signal),
      );
      containers.set(service.name, created.id);
      this.#store.apps.setRuntime(id, network.id, containers);
    }
    return this.#store.apps.release(id);
  }

  /** Starts every container of a release. Those that already run stay as they are. */
  async start(release: ReleaseRecord, signal: AbortSignal): Promise<void> {
    await settleAll(
      release.services.map((service) =>
        forService(service, () =>
          untilAborted(this.#engine.startContainer(containerOf(release, service)), signal),
        ),
      ),
    );
  }

  /**
   * Starts the containers of a release that ran before. When its network or a container is gone, or Docker no longer
   * holds them as they were created, all of them are created again from the stored configuration. Returns the release
   * with the network and containers it has now.
   */
  async ensure(release: ReleaseRecord, signal: AbortSignal): Promise<ReleaseRecord> {
    if (await this.#isIntact(release, signal)) {
      try {
        await this.start(release, signal);
        return release;
      } catch (error) {
        if (!(error instanceof ReplacedError)) throw error;
      }
    }
    const scope = { app: release.app, release: release.name };
    const [containers, networks] = await untilAborted(
      Promise.all([this.#engine.listContainers(scope), this.#engine.listNetworks(scope)]),
      signal,
    );
    await settleAll(containers.map((container) => this.#remove(container, false, signal)));
    await this.#removeNetworks(networks, signal);
    this.#store.apps.setRuntime(release.id, null, new Map());
    const created = await this.create(this.#store.apps.release(release.id), signal);
    await this.start(created, signal);
    return created;
  }

  /** Stops every container of a release and keeps them for a later start. Then its memory is free. */
  async halt(release: ReleaseRecord, signal: AbortSignal): Promise<void> {
    await settleAll(
      [...release.containers.values()].map((id) =>
        ignoreMissing(
          this.#engine.stopContainer(id, { timeoutSeconds: STOP_SECONDS, signal }),
          signal,
        ),
      ),
    );
    this.#store.apps.setReserved(release.id, 0);
  }

  /** Removes every container, network and image of an app except those to keep. Tries all of them before it rejects. */
  async clean(app: string, keep: Keep, signal: AbortSignal): Promise<void> {
    const { live } = keep;
    const containerIds = new Set(live?.containers.values() ?? []);
    const containers = await untilAborted(this.#engine.listContainers({ app }), signal);
    await settleAll(
      containers
        .filter((container) => !containerIds.has(container.id))
        .map((container) => this.#remove(container, keep.graceful.has(container.release), signal)),
    );
    const networks = await untilAborted(this.#engine.listNetworks({ app }), signal);
    await this.#removeNetworks(
      networks.filter((network) => live === undefined || network.id !== live.networkId),
      signal,
    );
    const images = await this.images(app, signal);
    await settleAll(
      images
        .filter((image) => !keep.images.has(image.id))
        .filter((image) => keep.building === undefined || image.release !== keep.building)
        .map((image) => ignoreMissing(this.#engine.removeImage(image.id), signal)),
    );
  }

  images(app: string, signal: AbortSignal): Promise<ImageSummary[]> {
    return untilAborted(this.#engine.listImages({ app }), signal);
  }

  inspect(id: string, signal: AbortSignal): Promise<ContainerDetails> {
    return untilAborted(this.#engine.inspectContainer(id, { signal }), signal);
  }

  /** The recent output of a container. Untrusted text. */
  output(id: string, lines: number, signal: AbortSignal): Promise<string> {
    return untilAborted(this.#engine.containerLogs(id, { tail: lines, signal }), signal);
  }

  async #createNetwork(app: string, release: string, signal: AbortSignal): Promise<NetworkSummary> {
    try {
      return await untilAborted(this.#engine.createNetwork({ app, release }), signal);
    } catch (error) {
      if (!isEngineError(error, 'engine_failed')) throw error;
      // Docker's default address pools allow roughly 30 networks. It says so only in text that is not passed on.
      const used = await untilAborted(this.#engine.listNetworks(), signal).catch(() => undefined);
      if (used === undefined) throw error;
      throw new EngineError(
        'engine_failed',
        `Docker could not create the network of the release. This installation has ${used.length} release networks; Docker may have no address range left.`,
        error.hint,
      );
    }
  }

  async #isIntact(release: ReleaseRecord, signal: AbortSignal): Promise<boolean> {
    const scope = { app: release.app, release: release.name };
    const [containers, networks] = await untilAborted(
      Promise.all([this.#engine.listContainers(scope), this.#engine.listNetworks(scope)]),
      signal,
    );
    const present = new Set(containers.map((container) => container.id));
    return (
      networks.some((network) => network.id === release.networkId) &&
      release.services.every((service) => {
        const id = release.containers.get(service.name);
        return id !== undefined && present.has(id);
      })
    );
  }

  async #remove(
    container: ContainerSummary,
    graceful: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    if (graceful && container.state === 'running') {
      await ignoreMissing(
        this.#engine.stopContainer(container.id, { timeoutSeconds: STOP_SECONDS, signal }),
        signal,
      );
    }
    signal.throwIfAborted();
    await ignoreMissing(this.#engine.removeContainer(container.id, { force: true }), signal);
  }

  /** The gateway leaves each network first: Docker keeps a network that a container still uses. */
  async #removeNetworks(networks: readonly NetworkSummary[], signal: AbortSignal): Promise<void> {
    if (networks.length === 0) return;
    await untilAborted(this.#engine.detachGateway(this.#gateway, networks, { signal }), signal);
    await settleAll(
      networks.map((network) => ignoreMissing(this.#engine.removeNetwork(network.id), signal)),
    );
  }
}

/** A container, or its network, is no longer what was created for the service. */
class ReplacedError extends ReleaseError {}

function containerOf(release: ReleaseRecord, service: ServiceConfig): string {
  const id = release.containers.get(service.name);
  if (id === undefined) throw new Error('The release has a service without a container.');
  return id;
}

/** Runs an engine call for one service, whose name goes with the error. */
async function forService<T>(service: ServiceConfig, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (!(error instanceof EngineError)) throw error;
    const replaced = ['conflict', 'not_found', 'unsafe_definition'].includes(error.code);
    if (replaced) throw new ReplacedError(engineCode(error), service.name, error.message);
    throw new ReleaseError(engineCode(error), service.name, error.message);
  }
}

/** Waits for every call, then rejects with the first failure in order. */
async function settleAll(calls: readonly Promise<unknown>[]): Promise<void> {
  for (const outcome of await Promise.allSettled(calls)) {
    if (outcome.status === 'rejected') throw outcome.reason;
  }
}

/** The object may be gone already, for example because an earlier attempt removed it. */
async function ignoreMissing(call: Promise<void>, signal: AbortSignal): Promise<void> {
  try {
    await untilAborted(call, signal);
  } catch (error) {
    if (!isEngineError(error, 'not_found')) throw error;
  }
}
