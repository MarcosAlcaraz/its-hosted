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
import { OutputTail, type RecentOutput } from './output.js';
import { serviceSpec } from './plan.js';

/**
 * How long a container of a replaced or stopped release has to end after SIGTERM. Well inside the eight seconds the
 * server gives itself to stop, because it waits for a container that Docker is stopping.
 */
export const STOP_SECONDS = 5;

/** What must stay when the leftovers of an app are removed. */
export interface Keep {
  /** The current release: its recorded containers and network stay. */
  live: ReleaseRecord | undefined;
  /**
   * Waits until no build can add an image any more that does not stay. Called before Docker lists the images, because a
   * cancelled build may still load its image until it has ended.
   */
  built: (signal: AbortSignal) => Promise<void>;
  /**
   * Whether an image stays. Asked after Docker listed the images, because a release can be accepted and built while
   * the containers are being removed.
   */
  image: (image: ImageSummary) => boolean;
  /** Releases whose containers get time to end before they are removed. */
  graceful: ReadonlySet<string>;
}

/**
 * The containers, network and images of releases. A release's network and containers are recorded by id as soon as they
 * are created, and only recorded containers are started: labels can be copied, ids cannot. Leftovers are found by
 * label, so what was created right before a crash, and never recorded, is removed too.
 *
 * When `signal` aborts, reads stop waiting for Docker. A change that was already sent to Docker is waited for, whatever
 * it takes, and no other is sent: the server releases its lock only after that, so nothing changes behind the back of
 * the next server process.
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
        change(signal, () => this.#engine.createService(serviceSpec(app, name, service, image))),
      );
      containers.set(service.name, created.id);
      this.#store.apps.setRuntime(id, network.id, containers);
    }
    return this.#store.apps.release(id);
  }

  /**
   * Starts every container of a release, unless Docker would run it with other limits than the release has. Those that
   * already run stay as they are.
   */
  async start(release: ReleaseRecord, signal: AbortSignal): Promise<void> {
    await settleAll(
      release.services.map((service) =>
        forService(service, () =>
          change(signal, () =>
            this.#engine.startContainer(containerOf(release, service), {
              limits: service.resources,
            }),
          ),
        ),
      ),
    );
  }

  /**
   * Starts the containers of a release that ran before. Returns false when its network or a container is gone, or
   * Docker no longer holds them as they were created: the release then needs new ones, from `recreate`.
   */
  async resume(release: ReleaseRecord, signal: AbortSignal): Promise<boolean> {
    if (!(await this.#isIntact(release, signal))) return false;
    try {
      await this.start(release, signal);
      return true;
    } catch (error) {
      if (error instanceof ReplacedError) return false;
      throw error;
    }
  }

  /**
   * Removes the network and containers of a release and starts new ones from its stored configuration. They answer to
   * the same names as the old ones, so the release must not have any traffic. Returns the release with their ids.
   */
  async recreate(release: ReleaseRecord, signal: AbortSignal): Promise<ReleaseRecord> {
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

  /** Stops every container of a release and keeps them for a later start. */
  async halt(release: ReleaseRecord, signal: AbortSignal): Promise<void> {
    await settleAll(
      [...release.containers.values()].map((id) =>
        ignoreMissing(signal, () =>
          this.#engine.stopContainer(id, { timeoutSeconds: STOP_SECONDS }),
        ),
      ),
    );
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
    await keep.built(signal);
    const images = await this.images(app, signal);
    await settleAll(
      images
        .filter((image) => !keep.image(image))
        .map((image) => ignoreMissing(signal, () => this.#engine.removeImage(image.id))),
    );
  }

  images(app: string, signal: AbortSignal): Promise<ImageSummary[]> {
    return untilAborted(this.#engine.listImages({ app }), signal);
  }

  inspect(id: string, signal: AbortSignal): Promise<ContainerDetails> {
    return untilAborted(this.#engine.inspectContainer(id, { signal }), signal);
  }

  /** The recent output of a container. Untrusted text. */
  async output(id: string, lines: number, signal: AbortSignal): Promise<RecentOutput> {
    const tail = new OutputTail(lines);
    const onOutput = (chunk: Buffer): void => tail.append(chunk);
    await untilAborted(this.#engine.containerLogs(id, { tail: lines, onOutput, signal }), signal);
    return tail.result();
  }

  async #createNetwork(app: string, release: string, signal: AbortSignal): Promise<NetworkSummary> {
    try {
      return await change(signal, () => this.#engine.createNetwork({ app, release }));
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
      await ignoreMissing(signal, () =>
        this.#engine.stopContainer(container.id, { timeoutSeconds: STOP_SECONDS }),
      );
    }
    await ignoreMissing(signal, () => this.#engine.removeContainer(container.id, { force: true }));
  }

  /** The gateway leaves each network first: Docker keeps a network that a container still uses. */
  async #removeNetworks(networks: readonly NetworkSummary[], signal: AbortSignal): Promise<void> {
    if (networks.length === 0) return;
    await change(signal, () => this.#engine.detachGateway(this.#gateway, networks));
    await settleAll(
      networks.map((network) =>
        ignoreMissing(signal, () => this.#engine.removeNetwork(network.id)),
      ),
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

/**
 * Sends a change to Docker, unless `signal` has aborted, and waits until Docker has made or refused it, also when
 * `signal` aborts meanwhile: an abandoned request could still take effect after the next server compared the apps.
 */
async function change<T>(signal: AbortSignal, call: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  return call();
}

/** The object may be gone already, for example because an earlier attempt removed it. */
async function ignoreMissing(signal: AbortSignal, call: () => Promise<void>): Promise<void> {
  try {
    await change(signal, call);
  } catch (error) {
    if (!isEngineError(error, 'not_found')) throw error;
  }
}
