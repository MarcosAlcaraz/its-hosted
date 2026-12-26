import type { LabelFilter } from './labels.js';
import type { ReleaseNetworkRef } from './policy.js';
import type { ResourceLimits, ServiceSpec } from './spec.js';

export type ContainerState =
  'created' | 'running' | 'paused' | 'restarting' | 'removing' | 'exited' | 'dead';

/** A container of this installation. It never includes environment values. */
export interface ContainerSummary {
  id: string;
  name: string;
  app: string;
  release: string;
  service: string;
  image: string;
  state: ContainerState;
}

export interface ContainerDetails extends ContainerSummary {
  resources: ResourceLimits;
  exitCode: number | null;
  oomKilled: boolean;
  /** How often Docker restarted the container after it exited, under its restart policy. */
  restartCount: number;
}

export interface NetworkScope {
  app: string;
  release: string;
}

export interface NetworkSummary {
  id: string;
  name: string;
  app: string;
  release: string;
}

/**
 * Caddy's container, which the deploy file creates, not the engine. It is found by name, and it must hold every one of
 * `addresses` (its fixed addresses on `edge` and `control`, which the server configures) to count as the gateway.
 */
export interface GatewayContainer {
  container: string;
  addresses: readonly string[];
}

export interface ImageSummary {
  id: string;
  tags: string[];
  app: string | null;
  service: string | null;
  release: string | null;
}

export interface StopOptions {
  /** Seconds to wait after SIGTERM before the container is killed. Default 10. */
  timeoutSeconds?: number;
  /** Stops waiting for Docker when it aborts. Docker may still stop the container. */
  signal?: AbortSignal;
}

export interface LogOptions {
  /** How many of the most recent lines to read. */
  tail: number;
  signal?: AbortSignal;
}

export interface RemoveOptions {
  /** Stop a running container before removing it. */
  force?: boolean;
}

/**
 * The only way the server touches Docker. Every method refuses objects without this installation's instance label
 * (`not_owned`), and listings never include them.
 */
export interface ContainerEngine {
  readonly instanceId: string;

  /** Creates the network of one release. Its services find each other by service name. */
  createNetwork(scope: NetworkScope): Promise<NetworkSummary>;
  listNetworks(filter?: LabelFilter): Promise<NetworkSummary[]>;
  removeNetwork(idOrName: string): Promise<void>;
  /**
   * Joins the gateway container to the given release networks (by id) that it has not joined yet. Each network, joined
   * or not, must be the release network of this installation for the app and release it is given with. Other networks
   * are still joined when one fails; the call then rejects. Changes nothing on the gateway container but its network
   * endpoints.
   */
  attachGateway(
    gateway: GatewayContainer,
    networks: readonly ReleaseNetworkRef[],
    options?: InspectOptions,
  ): Promise<void>;

  /**
   * Takes the gateway container out of the given release networks, so they can be removed. The gateway and the networks
   * are checked as in `attachGateway`. A network the gateway has not joined, or that no longer exists, is skipped, and
   * so is a gateway container that no longer exists.
   */
  detachGateway(
    gateway: GatewayContainer,
    networks: readonly ReleaseNetworkRef[],
    options?: InspectOptions,
  ): Promise<void>;

  /**
   * Checks a service against the container policy without creating anything. Returns the limits it would run with, and
   * throws what `createService` would throw for the same description.
   */
  checkService(spec: ServiceSpec): ResourceLimits;
  /** Creates (without starting) a container for a service on its release network, using the container policy. */
  createService(spec: ServiceSpec): Promise<ContainerSummary>;
  /**
   * Reads a container's state. When `signal` aborts, the request to Docker is cancelled and the call rejects with the
   * signal's reason.
   */
  inspectContainer(idOrName: string, options?: InspectOptions): Promise<ContainerDetails>;
  listContainers(filter?: LabelFilter): Promise<ContainerSummary[]>;
  startContainer(idOrName: string): Promise<void>;
  stopContainer(idOrName: string, options?: StopOptions): Promise<void>;
  removeContainer(idOrName: string, options?: RemoveOptions): Promise<void>;
  /** The most recent output of a container, both streams, in order. Untrusted text. */
  containerLogs(idOrName: string, options: LogOptions): Promise<string>;

  listImages(filter?: LabelFilter): Promise<ImageSummary[]>;
  removeImage(idOrName: string): Promise<void>;
}

export interface InspectOptions {
  signal?: AbortSignal;
}

export const DEFAULT_STOP_TIMEOUT_SECONDS = 10;
