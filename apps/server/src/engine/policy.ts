import { createHash } from 'node:crypto';
import { EngineError, releaseNetworkReplaced } from './errors.js';
import { LABELS, assertValidInstanceId, isOwned, isOwnedByRelease, ownLabels } from './labels.js';
import {
  DEFAULT_MAXIMUMS,
  DEFAULT_RESOURCES,
  MIN_CPUS,
  MIN_MEMORY_MIB,
  MIN_PIDS,
  NAME_PATTERN,
  parseServiceSpec,
  type ResourceLimits,
  type ServiceResources,
} from './spec.js';

/** Capabilities kept after dropping all others. Common images need them to start. */
export const ALLOWED_CAPABILITIES = Object.freeze([
  'CHOWN',
  'DAC_OVERRIDE',
  'FOWNER',
  'SETGID',
  'SETUID',
  'NET_BIND_SERVICE',
] as const);

export const NO_NEW_PRIVILEGES = 'no-new-privileges:true';

export const LOG_DRIVER = 'local';
export const LOG_MAX_SIZE = '10m';
export const LOG_MAX_FILES = '3';

const RESTART_POLICY = Object.freeze({ Name: 'on-failure', MaximumRetryCount: 5 } as const);

const MIB = 1024 * 1024;
const NANO = 1_000_000_000;

/** The only container definition shape the engine sends to Docker. Field names follow the Docker Engine API. */
export interface ContainerDefinition {
  name: string;
  Image: string;
  Cmd?: string[];
  Env: string[];
  Labels: Record<string, string>;
  ExposedPorts?: Record<string, Record<string, never>>;
  HostConfig: {
    Memory: number;
    MemorySwap: number;
    NanoCpus: number;
    PidsLimit: number;
    Privileged: false;
    PublishAllPorts: false;
    PortBindings: Record<string, never>;
    IpcMode: 'private';
    CgroupnsMode: 'private';
    CapDrop: ['ALL'];
    CapAdd: string[];
    SecurityOpt: [typeof NO_NEW_PRIVILEGES];
    NetworkMode: string;
    LogConfig: { Type: typeof LOG_DRIVER; Config: { 'max-size': string; 'max-file': string } };
    RestartPolicy: { Name: typeof RESTART_POLICY.Name; MaximumRetryCount: number };
  };
  NetworkingConfig: {
    /** After binding, the endpoint names the network id, which Docker resolves at start instead of the name. */
    EndpointsConfig: Record<string, { Aliases: string[]; NetworkID?: string }>;
  };
}

/**
 * Names join their parts with `_`, which app, release and service names cannot contain (see `NAME_PATTERN`), and the
 * instance id has a fixed length. So two different scopes never get the same name: app `shop-api` with release `r1`
 * and app `shop` with release `api-r1` stay apart.
 */
const NAME_SEPARATOR = '_';

export function networkName(instanceId: string, app: string, release: string): string {
  return ['its-hosted-' + instanceId, app, release].join(NAME_SEPARATOR);
}

export function containerName(
  instanceId: string,
  app: string,
  release: string,
  service: string,
): string {
  return ['its-hosted-' + instanceId, app, release, service].join(NAME_SEPARATOR);
}

/**
 * The host name other containers on the release network, the gateway included, use to reach a service. A container
 * name can be 150 characters long, more than the 63 a DNS label allows, so the alias is the instance id and the first
 * 128 bits of a SHA-256 of app, release and service: always 60 characters, made of letters, digits and dashes only.
 * The parts are joined with `/`, which names cannot contain, so different scopes hash different input; the instance id
 * keeps two installations on one Docker engine apart.
 */
export function serviceAlias(
  instanceId: string,
  app: string,
  release: string,
  service: string,
): string {
  const digest = createHash('sha256').update([app, release, service].join('/')).digest('hex');
  return `its-hosted-${instanceId}-${digest.slice(0, 32)}`;
}

/** Ids of local Docker networks: 64 lowercase hex characters. Names such as `host` or `bridge` never match. */
export const NETWORK_ID_PATTERN = /^[a-f0-9]{64}$/;

/** A release network by id, with the app and release it must belong to. */
export interface ReleaseNetworkRef {
  id: string;
  app: string;
  release: string;
}

/** Checks network ids and scope names, and drops repeated references. */
export function releaseNetworkRefs(networks: readonly ReleaseNetworkRef[]): ReleaseNetworkRef[] {
  const unique = new Map<string, ReleaseNetworkRef>();
  for (const { id, app, release } of networks) {
    if (!NETWORK_ID_PATTERN.test(id)) {
      throw new EngineError('invalid_spec', 'A release network id is not valid.');
    }
    if (!NAME_PATTERN.test(app) || !NAME_PATTERN.test(release)) {
      throw new EngineError(
        'invalid_spec',
        'The app or release of a release network is not valid.',
      );
    }
    unique.set(`${id}/${app}/${release}`, { id, app, release });
  }
  return [...unique.values()];
}

/**
 * Whether a network is the release network of this installation for the given app and release: owned, labelled with
 * that app and release, and named as the engine names that release's network. A network of another app, release or
 * installation, or one that copies the labels under another name, is not.
 */
export function isReleaseNetwork(
  instanceId: string,
  scope: { app: string; release: string },
  name: string,
  labels: Readonly<Record<string, string>> | null | undefined,
): boolean {
  return (
    isOwnedByRelease(labels, instanceId, scope.app, scope.release) &&
    name === networkName(instanceId, scope.app, scope.release)
  );
}

export interface PolicyOptions {
  /** Limits applied when a service does not ask for its own. */
  defaults?: Partial<ResourceLimits>;
  /** The most a single service may ask for. */
  maximums?: Partial<ResourceLimits>;
}

/** Turns service descriptions into safe container definitions for one installation. */
export class ContainerPolicy {
  readonly defaults: Readonly<ResourceLimits>;
  readonly maximums: Readonly<ResourceLimits>;

  constructor(
    readonly instanceId: string,
    options: PolicyOptions = {},
  ) {
    assertValidInstanceId(instanceId);
    this.maximums = Object.freeze({ ...DEFAULT_MAXIMUMS, ...options.maximums });
    this.defaults = Object.freeze({ ...DEFAULT_RESOURCES, ...options.defaults });
    checkLimits('maximums', this.maximums);
    checkLimits('defaults', this.defaults);
    for (const key of RESOURCE_KEYS) {
      if (this.defaults[key] > this.maximums[key]) {
        throw new RangeError(`The default ${key} must not exceed the maximum.`);
      }
    }
  }

  /** Applies defaults and refuses requests above the server maximum with `limit_exceeded`. */
  resolveResources(service: string, requested: ServiceResources = {}): ResourceLimits {
    const resolved: ResourceLimits = {
      memoryMiB: requested.memoryMiB ?? this.defaults.memoryMiB,
      cpus: requested.cpus ?? this.defaults.cpus,
      pids: requested.pids ?? this.defaults.pids,
    };
    for (const key of RESOURCE_KEYS) {
      if (resolved[key] > this.maximums[key]) {
        const { label, unit } = RESOURCE_TEXT[key];
        throw new EngineError(
          'limit_exceeded',
          `Service ${service} asks for ${resolved[key]}${unit} of ${label}; this server allows at most ${this.maximums[key]}${unit} per service.`,
          `Lower resources.${key} to ${this.maximums[key]} or less.`,
        );
      }
    }
    return resolved;
  }

  /** Checks an untrusted service description as `build` does, and returns the limits its container would have. */
  check(input: unknown): ResourceLimits {
    this.build(input);
    const spec = parseServiceSpec(input);
    return this.resolveResources(spec.service, spec.resources);
  }

  /** Validates an untrusted service description and returns the container definition for it. */
  build(input: unknown): ContainerDefinition {
    const spec = parseServiceSpec(input);
    const resources = this.resolveResources(spec.service, spec.resources);
    const network = networkName(this.instanceId, spec.app, spec.release);
    const memory = resources.memoryMiB * MIB;

    const definition: ContainerDefinition = {
      name: containerName(this.instanceId, spec.app, spec.release, spec.service),
      Image: spec.image,
      Env: Object.entries(spec.env ?? {}).map(([key, value]) => `${key}=${value}`),
      Labels: ownLabels(this.instanceId, spec),
      HostConfig: {
        Memory: memory,
        MemorySwap: memory,
        NanoCpus: Math.round(resources.cpus * NANO),
        PidsLimit: resources.pids,
        Privileged: false,
        PublishAllPorts: false,
        PortBindings: {},
        IpcMode: 'private',
        CgroupnsMode: 'private',
        CapDrop: ['ALL'],
        CapAdd: [...ALLOWED_CAPABILITIES],
        SecurityOpt: [NO_NEW_PRIVILEGES],
        NetworkMode: network,
        LogConfig: {
          Type: LOG_DRIVER,
          Config: { 'max-size': LOG_MAX_SIZE, 'max-file': LOG_MAX_FILES },
        },
        RestartPolicy: { ...RESTART_POLICY },
      },
      NetworkingConfig: {
        EndpointsConfig: {
          [network]: {
            Aliases: [
              spec.service,
              serviceAlias(this.instanceId, spec.app, spec.release, spec.service),
            ],
          },
        },
      },
    };
    if (spec.command) definition.Cmd = [...spec.command];
    if (spec.port !== undefined) definition.ExposedPorts = { [`${spec.port}/tcp`]: {} };

    assertSafeDefinition(definition, this.instanceId, this.maximums);
    return definition;
  }

  /**
   * Returns a copy of the definition that joins the release network by the id the engine inspected and checked, and
   * records that id in a label. Docker keys the stored endpoint by the network name, but resolves the endpoint's
   * `NetworkID` first when the container starts, so a network created later under the same name is never joined.
   */
  bindNetwork(definition: ContainerDefinition, networkId: string): ContainerDefinition {
    if (!NETWORK_ID_PATTERN.test(networkId)) unsafe('the release network id is not valid');
    const bound = structuredClone(definition);
    const aliases = Object.values(bound.NetworkingConfig.EndpointsConfig)[0]?.Aliases ?? [];
    bound.Labels[LABELS.network] = networkId;
    bound.HostConfig.NetworkMode = networkId;
    bound.NetworkingConfig = {
      EndpointsConfig: { [networkId]: { Aliases: [...aliases], NetworkID: networkId } },
    };
    assertSafeDefinition(bound, this.instanceId, this.maximums);
    return bound;
  }

  /**
   * Checks a container as Docker reports it (`docker inspect`) before it is started, and refuses it with
   * `unsafe_definition` unless it runs as the policy would have created it. The release network is checked apart,
   * with `assertBoundToNetwork`. With `limits`, it must also have exactly those limits and the restart policy of the
   * policy: `docker update` can change both later, within the maximums.
   */
  assertStartable(info: unknown, idOrName: string, limits?: Readonly<ResourceLimits>): void {
    assertSafeContainer(info, idOrName, this.maximums);
    assertServiceIdentity(info, this.instanceId, idOrName);
    if (limits !== undefined) assertUnchanged(info, limits, idOrName);
  }
}

const RESOURCE_KEYS = ['memoryMiB', 'cpus', 'pids'] as const;

const RESOURCE_TEXT: Record<keyof ResourceLimits, { label: string; unit: string }> = {
  memoryMiB: { label: 'memory', unit: ' MiB' },
  cpus: { label: 'CPU', unit: ' CPU' },
  pids: { label: 'processes', unit: ' PIDs' },
};

const RESOURCE_MINIMUMS: ResourceLimits = {
  memoryMiB: MIN_MEMORY_MIB,
  cpus: MIN_CPUS,
  pids: MIN_PIDS,
};

function checkLimits(kind: string, limits: ResourceLimits): void {
  for (const key of RESOURCE_KEYS) {
    const value = limits[key];
    if (!Number.isFinite(value) || value < RESOURCE_MINIMUMS[key]) {
      throw new RangeError(`The ${kind} ${key} must be at least ${RESOURCE_MINIMUMS[key]}.`);
    }
  }
}

const ALLOWED_TOP_LEVEL = new Set([
  'name',
  'Image',
  'Cmd',
  'Env',
  'Labels',
  'ExposedPorts',
  'HostConfig',
  'NetworkingConfig',
]);

const ALLOWED_HOST_CONFIG = new Set([
  'Memory',
  'MemorySwap',
  'NanoCpus',
  'PidsLimit',
  'Privileged',
  'PublishAllPorts',
  'PortBindings',
  'IpcMode',
  'CgroupnsMode',
  'CapDrop',
  'CapAdd',
  'SecurityOpt',
  'NetworkMode',
  'LogConfig',
  'RestartPolicy',
]);

const ALLOWED_ENDPOINT = new Set(['Aliases', 'NetworkID']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function unsafe(reason: string): never {
  throw new EngineError('unsafe_definition', `Refused an unsafe container definition: ${reason}.`);
}

/**
 * Last check before a definition reaches Docker. It accepts only the options the policy produces and refuses
 * anything else, so a bug elsewhere cannot add privileged mode, host namespaces, mounts, devices or ports.
 */
export function assertSafeDefinition(
  definition: unknown,
  instanceId: string,
  maximums: Readonly<ResourceLimits> = DEFAULT_MAXIMUMS,
): void {
  if (!isRecord(definition)) unsafe('not an object');
  for (const key of Object.keys(definition)) {
    if (!ALLOWED_TOP_LEVEL.has(key)) unsafe(`option ${key} is not allowed`);
  }
  const labels = definition['Labels'];
  if (!isRecord(labels) || !isOwned(labels as Record<string, string>, instanceId)) {
    unsafe('it does not carry this installation label');
  }
  const app = labels[LABELS.app];
  const release = labels[LABELS.release];
  const service = labels[LABELS.service];
  if (typeof app !== 'string' || typeof release !== 'string' || typeof service !== 'string') {
    unsafe('app, release and service labels are required');
  }

  const host = definition['HostConfig'];
  if (!isRecord(host)) unsafe('HostConfig is missing');
  for (const key of Object.keys(host)) {
    if (!ALLOWED_HOST_CONFIG.has(key)) unsafe(`HostConfig.${key} is not allowed`);
  }
  if (!isRecord(host['PortBindings'])) unsafe('published ports');

  // Before binding, the definition names its release network; after binding, it names the network id it was checked
  // against, and the network label must carry that same id.
  const boundId = labels[LABELS.network];
  let network: string;
  if (boundId === undefined) network = networkName(instanceId, app, release);
  else if (typeof boundId === 'string' && NETWORK_ID_PATTERN.test(boundId)) network = boundId;
  else unsafe('the release network id is not valid');
  if (host['NetworkMode'] !== network) unsafe('the container must join its release network only');
  const networking = definition['NetworkingConfig'];
  const endpoints = isRecord(networking) ? networking['EndpointsConfig'] : undefined;
  if (!isRecord(endpoints)) unsafe('the release network endpoint is missing');
  const endpointNames = Object.keys(endpoints);
  if (endpointNames.length !== 1 || endpointNames[0] !== network) {
    unsafe('the container must join its release network only');
  }
  const endpoint = endpoints[network];
  if (!isRecord(endpoint)) unsafe('the release network endpoint is missing');
  for (const key of Object.keys(endpoint)) {
    if (!ALLOWED_ENDPOINT.has(key)) unsafe(`endpoint option ${key} is not allowed`);
  }
  // A bound endpoint pins the network id; an unbound one has nothing to pin yet.
  if (endpoint['NetworkID'] !== (boundId === undefined ? undefined : network)) {
    unsafe('the endpoint must name the release network id');
  }
  // The gateway reaches a service by its alias, so no container may take another service's name or alias.
  const aliases = endpoint['Aliases'];
  const expected = [service, serviceAlias(instanceId, app, release, service)];
  if (
    !Array.isArray(aliases) ||
    aliases.length !== expected.length ||
    aliases.some((alias, index) => alias !== expected[index])
  ) {
    unsafe('the network aliases must be the service name and its alias');
  }

  checkHostConfig(host, maximums, unsafe);
}

type Refuse = (reason: string) => never;

/** Docker reports added capabilities with a `CAP_` prefix; the policy writes them without it. */
function capabilityName(value: unknown): string {
  return typeof value === 'string' ? value.toUpperCase().replace(/^CAP_/, '') : '';
}

function isEmpty(value: unknown): boolean {
  if (value === undefined || value === null || value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  if (isRecord(value)) return Object.keys(value).length === 0;
  return false;
}

/**
 * The host options shared by a definition and an inspected container: no privileged mode or published ports, a
 * private IPC namespace, the reduced capability list, `no-new-privileges`, resource limits within the maximum and
 * rotated logs.
 */
function checkHostConfig(
  host: Record<string, unknown>,
  maximums: Readonly<ResourceLimits>,
  refuse: Refuse,
): void {
  if (host['Privileged'] !== false) refuse('privileged mode');
  if (host['PublishAllPorts'] !== false) refuse('published ports');
  if (!isEmpty(host['PortBindings'])) refuse('published ports');
  if (host['IpcMode'] !== 'private') refuse('the IPC namespace must be private');
  // An empty mode means the daemon default, which is the host cgroup namespace on cgroup v1 hosts.
  if (host['CgroupnsMode'] !== 'private') refuse('the cgroup namespace must be private');

  const capDrop = host['CapDrop'];
  if (!Array.isArray(capDrop) || !capDrop.includes('ALL'))
    refuse('all capabilities must be dropped');
  const capAdd = host['CapAdd'] ?? [];
  if (!Array.isArray(capAdd)) refuse('CapAdd must be a list');
  for (const capability of capAdd) {
    if (!(ALLOWED_CAPABILITIES as readonly string[]).includes(capabilityName(capability))) {
      refuse(`capability ${String(capability)} is not allowed`);
    }
  }
  const securityOpt = host['SecurityOpt'];
  if (
    !Array.isArray(securityOpt) ||
    securityOpt.length !== 1 ||
    securityOpt[0] !== NO_NEW_PRIVILEGES
  ) {
    refuse('security options must be exactly no-new-privileges');
  }

  const memory = host['Memory'];
  const nanoCpus = host['NanoCpus'];
  const pids = host['PidsLimit'];
  if (typeof memory !== 'number' || memory <= 0 || memory > maximums.memoryMiB * MIB) {
    refuse('the memory limit is missing or too high');
  }
  if (host['MemorySwap'] !== memory) refuse('swap must not exceed the memory limit');
  if (typeof nanoCpus !== 'number' || nanoCpus <= 0 || nanoCpus > maximums.cpus * NANO) {
    refuse('the CPU limit is missing or too high');
  }
  if (typeof pids !== 'number' || pids <= 0 || pids > maximums.pids) {
    refuse('the PID limit is missing or too high');
  }

  const log = host['LogConfig'];
  const logConfig = isRecord(log) ? log['Config'] : undefined;
  if (
    !isRecord(log) ||
    log['Type'] !== LOG_DRIVER ||
    !isRecord(logConfig) ||
    logConfig['max-size'] !== LOG_MAX_SIZE ||
    logConfig['max-file'] !== LOG_MAX_FILES
  ) {
    refuse(`logs must be rotated at ${LOG_MAX_SIZE} per file and ${LOG_MAX_FILES} files`);
  }
}

/**
 * Host options the policy never sets. Docker reports them empty for a container the policy created; any value can
 * reach the host (mounts, devices, namespaces) or escape the limits (cgroup parent).
 */
const MUST_BE_EMPTY = [
  ['Binds', 'host mounts'],
  ['Mounts', 'mounts'],
  ['VolumesFrom', 'volumes of other containers'],
  ['Tmpfs', 'tmpfs mounts'],
  ['Devices', 'devices'],
  ['DeviceRequests', 'devices'],
  ['DeviceCgroupRules', 'devices'],
  ['PidMode', 'a shared PID namespace'],
  ['UTSMode', 'a shared UTS namespace'],
  ['UsernsMode', 'a shared user namespace'],
  ['CgroupParent', 'another cgroup parent'],
  ['Sysctls', 'kernel parameters'],
  ['VolumeDriver', 'a volume driver'],
] as const;

/** The names Docker gives to anonymous volumes. */
const ANONYMOUS_VOLUME_PATTERN = /^[a-f0-9]{64}$/;

/**
 * Checks a volume mounted by a container as Docker stored it. Only plain volumes in Docker's own storage are
 * accepted: the options of the local driver can mount a host path, a device or a remote share.
 */
export function assertPlainVolume(volume: unknown, name: unknown, idOrName: string): void {
  if (
    !isRecord(volume) ||
    volume['Name'] !== name ||
    volume['Driver'] !== 'local' ||
    volume['Scope'] !== 'local' ||
    !isEmpty(volume['Options'])
  ) {
    throw new EngineError(
      'unsafe_definition',
      `Refused to start container ${idOrName}: a volume outside Docker's own storage.`,
      'Remove the container and create the service again.',
    );
  }
}

/**
 * Checks a container as Docker stored it before it is started. Ownership labels prove nothing about how a container
 * runs, so this refuses any option the policy would not have produced. The network is checked by the engine, against
 * the network the container was created on.
 */
export function assertSafeContainer(
  info: unknown,
  idOrName: string,
  maximums: Readonly<ResourceLimits> = DEFAULT_MAXIMUMS,
): void {
  const refuse: Refuse = (reason) => {
    throw new EngineError(
      'unsafe_definition',
      `Refused to start container ${idOrName}: ${reason}.`,
      'Remove the container and create the service again.',
    );
  };
  if (!isRecord(info)) refuse('Docker did not describe it');
  const host = info['HostConfig'];
  if (!isRecord(host)) refuse('HostConfig is missing');
  if (host['NetworkMode'] === 'host') refuse('host network');
  for (const [key, reason] of MUST_BE_EMPTY) {
    if (!isEmpty(host[key])) refuse(reason);
  }
  // Mounts as Docker resolved them. With `Binds`, `Mounts` and `VolumesFrom` empty, only the anonymous volumes the
  // image declares may appear. The engine then checks each volume with `assertPlainVolume`.
  const config = info['Config'];
  const declared = isRecord(config) ? config['Volumes'] : undefined;
  const mounts = info['Mounts'] ?? [];
  if (!Array.isArray(mounts)) refuse('mounts');
  for (const mount of mounts) {
    if (!isRecord(mount) || mount['Type'] !== 'volume') refuse('host mounts');
    const target = mount['Destination'];
    if (
      typeof target !== 'string' ||
      !isRecord(declared) ||
      !Object.hasOwn(declared, target) ||
      !ANONYMOUS_VOLUME_PATTERN.test(String(mount['Name'])) ||
      mount['Driver'] !== 'local'
    ) {
      refuse('a volume that is not an anonymous one declared by the image');
    }
  }
  checkHostConfig(host, maximums, refuse);
}

/** Checks what can be changed on an existing container against how it was created. */
function assertUnchanged(info: unknown, limits: Readonly<ResourceLimits>, idOrName: string): void {
  const host = isRecord(info) ? info['HostConfig'] : undefined;
  const restart = isRecord(host) ? host['RestartPolicy'] : undefined;
  if (
    !isRecord(host) ||
    host['Memory'] !== limits.memoryMiB * MIB ||
    host['NanoCpus'] !== Math.round(limits.cpus * NANO) ||
    host['PidsLimit'] !== limits.pids ||
    !isRecord(restart) ||
    restart['Name'] !== RESTART_POLICY.Name ||
    restart['MaximumRetryCount'] !== RESTART_POLICY.MaximumRetryCount
  ) {
    throw new EngineError(
      'unsafe_definition',
      `Refused to start container ${idOrName}: its limits or restart policy were changed after it was created.`,
      'Remove the container and create the service again.',
    );
  }
}

/** Docker's short container id: the first 12 characters of the id. */
const SHORT_ID_LENGTH = 12;

/**
 * Checks the name and network aliases of a stored container before it starts. The gateway dials a service by its
 * alias, and anyone with Docker access can copy this installation's labels, so a container could otherwise answer for
 * another service. The container must have the name the engine gives its service, and each endpoint must carry the
 * service name and its alias. The only other alias accepted is the container's short id, which Docker adds itself to
 * the stored aliases before API 1.45; it names this container only.
 */
export function assertServiceIdentity(info: unknown, instanceId: string, idOrName: string): void {
  const refuse: Refuse = (reason) => {
    throw new EngineError(
      'unsafe_definition',
      `Refused to start container ${idOrName}: ${reason}.`,
      'Remove the container and create the service again.',
    );
  };
  if (!isRecord(info)) refuse('Docker did not describe it');
  const config = info['Config'];
  const labels = isRecord(config) ? config['Labels'] : undefined;
  const app = isRecord(labels) ? labels[LABELS.app] : undefined;
  const release = isRecord(labels) ? labels[LABELS.release] : undefined;
  const service = isRecord(labels) ? labels[LABELS.service] : undefined;
  if (typeof app !== 'string' || typeof release !== 'string' || typeof service !== 'string') {
    refuse('app, release and service labels are required');
  }
  // The labels are copied, not proven: a service label that is another service's 60-character alias would make that
  // alias one of the expected ones. Names the specification refuses never reach the expected identity.
  if (![app, release, service].every((name) => NAME_PATTERN.test(name))) {
    refuse('its app, release and service labels are not valid names');
  }
  if (info['Name'] !== `/${containerName(instanceId, app, release, service)}`) {
    refuse('it does not have the name of its service');
  }
  const id = info['Id'];
  const expected = [service, serviceAlias(instanceId, app, release, service)];
  const allowed = new Set([
    ...expected,
    typeof id === 'string' ? id.slice(0, SHORT_ID_LENGTH) : '',
  ]);
  const settings = info['NetworkSettings'];
  const endpoints = isRecord(settings) ? settings['Networks'] : undefined;
  // How many endpoints there are, and on which network, is checked by `assertBoundToNetwork`.
  for (const endpoint of Object.values(isRecord(endpoints) ? endpoints : {})) {
    const aliases = isRecord(endpoint) ? endpoint['Aliases'] : undefined;
    if (
      !Array.isArray(aliases) ||
      !expected.every((alias) => aliases.includes(alias)) ||
      !aliases.every((alias) => typeof alias === 'string' && alias !== '' && allowed.has(alias))
    ) {
      refuse('the network aliases must be the service name and its alias');
    }
  }
}

/**
 * Checks that a stored container can join only the given network when it starts. Docker resolves each stored
 * endpoint by its `NetworkID` and falls back to the endpoint's key, which is usually the network name, when the id is
 * empty. A name can be taken by a network created after this check, so only an endpoint pinned to the inspected id is
 * accepted, and the network mode must name that id too.
 */
export function assertBoundToNetwork(
  info: unknown,
  network: { id: string; name: string },
  idOrName: string,
): void {
  const replaced: () => never = () => {
    throw releaseNetworkReplaced(idOrName);
  };
  if (!NETWORK_ID_PATTERN.test(network.id) || !isRecord(info)) replaced();
  const host = info['HostConfig'];
  if (!isRecord(host) || host['NetworkMode'] !== network.id) replaced();
  const settings = info['NetworkSettings'];
  const endpoints = isRecord(settings) ? settings['Networks'] : undefined;
  if (!isRecord(endpoints)) replaced();
  const entries = Object.entries(endpoints);
  if (entries.length !== 1) replaced();
  for (const [key, endpoint] of entries) {
    if (![network.id, network.name].includes(key)) replaced();
    if (!isRecord(endpoint) || endpoint['NetworkID'] !== network.id) replaced();
  }
}
