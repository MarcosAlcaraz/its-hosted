import { dirname } from 'node:path';
import { loadConfig } from '../../src/config.js';
import { STOP_TIMEOUT_MS } from '../../src/start.js';

/** The parts of `docker compose config --format json` that the checks read. */
export interface ComposeModel {
  /** The project name. Compose names containers `<project>-<service>-<number>`. */
  name?: string;
  services: Record<string, ComposeService>;
  networks?: Record<string, ComposeNetwork>;
}

export interface ComposeService {
  image?: string;
  command?: string[] | null;
  environment?: Record<string, string | null>;
  ports?: { host_ip?: string; target: number; published?: string; protocol?: string }[];
  volumes?: { type: string; source?: string; target: string }[];
  networks?: Record<string, { ipv4_address?: string; gw_priority?: number } | null>;
  network_mode?: string;
  privileged?: boolean;
  pid?: string;
  ipc?: string;
  cap_add?: string[];
  cap_drop?: string[];
  security_opt?: string[];
  read_only?: boolean;
  /** Go duration, such as `2m0s`. */
  stop_grace_period?: string;
}

export interface ComposeNetwork {
  internal?: boolean;
  ipam?: { config?: { subnet?: string }[] };
}

export const DOCKER_SOCKET = '/var/run/docker.sock';
const UNIX_PREFIX = 'unix/';
const ANY_ADDRESS = new Set(['', '0.0.0.0', '::']);

/**
 * Checks the guarantees `deploy/compose.yaml` must keep, on the model Docker Compose produced from it. Returns the
 * problems found; an empty list means the file is safe.
 */
export function checkCompose(model: ComposeModel): string[] {
  const problems: string[] = [];
  const fail = (problem: string): void => void problems.push(problem);
  const { gateway, server } = model.services;
  if (gateway === undefined || server === undefined)
    return ['services gateway and server are required'];

  for (const [name, service] of Object.entries(model.services)) {
    if (service.privileged === true) fail(`${name} is privileged`);
    if (service.network_mode !== undefined) fail(`${name} sets a network mode`);
    if (service.pid === 'host' || service.ipc === 'host') fail(`${name} shares a host namespace`);
    const socket = (service.volumes ?? []).some((volume) => volume.source === DOCKER_SOCKET);
    if (socket && name !== 'server') fail(`${name} mounts the Docker socket`);
  }

  // Docker kills a container that has not ended by then, and with it the lock that waits for changes in Docker.
  const [, minutes = '0', seconds = '0'] =
    /^(?:(\d+)m)?(?:(\d+)s)?$/.exec(server.stop_grace_period ?? '') ?? [];
  if (Number(minutes) * 60 + Number(seconds) < (2 * STOP_TIMEOUT_MS) / 1000) {
    fail('the server needs time to wait for Docker when it stops');
  }

  // Networks: the gateway has a fixed address on each of its two, and control has no outside access.
  const networks = model.networks ?? {};
  if (networks['control']?.internal !== true) fail('control must be internal');
  if (networks['edge']?.internal === true)
    fail('edge must not be internal, or ports cannot be published');
  const gatewayNetworks = gateway.networks ?? {};
  if (Object.keys(gatewayNetworks).sort().join() !== 'control,edge') {
    fail('the gateway must join exactly edge and control');
  }
  const edge = gatewayNetworks['edge'];
  const control = gatewayNetworks['control'];
  if (!edge?.ipv4_address || !control?.ipv4_address) fail('the gateway needs fixed addresses');
  if ((edge?.gw_priority ?? 0) <= 0) fail('edge must keep the default route of the gateway');
  if (Object.hasOwn(server.networks ?? {}, 'edge')) fail('the server must not join edge');
  if (!Object.hasOwn(server.networks ?? {}, 'control')) fail('the server must join control');

  // Admin API: a Unix socket in a volume that only the gateway and the server mount.
  const admin = gateway.environment?.['CADDY_ADMIN'] ?? '';
  const socketPath = admin.startsWith(UNIX_PREFIX) ? admin.slice(UNIX_PREFIX.length) : '';
  if (socketPath === '') fail('the admin API must listen on a Unix socket');
  const adminVolume = (gateway.volumes ?? []).find(
    (volume) => socketPath !== '' && volume.target === dirname(socketPath),
  );
  if (adminVolume === undefined || adminVolume.type !== 'volume') {
    fail('the admin socket must be in a named volume');
  } else {
    for (const [name, service] of Object.entries(model.services)) {
      const mounts = (service.volumes ?? []).some((volume) => volume.source === adminVolume.source);
      if (mounts && name !== 'gateway' && name !== 'server')
        fail(`${name} mounts the admin socket`);
    }
  }
  if ((gateway.volumes ?? []).some((volume) => volume.type === 'bind')) {
    fail('the gateway must not mount host paths');
  }

  // Hardening of the gateway container.
  if (!(gateway.cap_drop ?? []).includes('ALL')) fail('the gateway must drop all capabilities');
  if ((gateway.cap_add ?? []).some((cap) => cap !== 'NET_BIND_SERVICE')) {
    fail('the gateway may only keep NET_BIND_SERVICE');
  }
  if (!(gateway.security_opt ?? []).includes('no-new-privileges:true')) {
    fail('the gateway needs no-new-privileges');
  }
  if (gateway.read_only !== true) fail('the gateway file system must be read-only');

  // Published ports: private ports on one chosen address, the API on loopback only.
  const hosts = new Set((gateway.ports ?? []).map((port) => port.host_ip ?? ''));
  if (hosts.size !== 1 || [...hosts].some((host) => ANY_ADDRESS.has(host))) {
    fail('private ports must be published on one address, never on all of them');
  }
  for (const port of gateway.ports ?? []) {
    if (port.published !== String(port.target) || port.protocol !== 'tcp') {
      fail('private ports must be published as they are, over TCP');
      break;
    }
  }
  for (const port of server.ports ?? []) {
    if (port.host_ip !== '127.0.0.1') fail('the API must be published on 127.0.0.1 only');
    if (port.target !== 8470) fail('the server must publish nothing but the API');
  }

  // The server's settings must describe this gateway.
  let config;
  try {
    config = loadConfig(stringValues(server.environment ?? {}));
  } catch {
    return [...problems, 'the server environment is not a valid configuration'];
  }
  const settings = config.gateway;
  if (settings === null) return [...problems, 'the server must use the gateway'];
  if (settings.adminSocket !== socketPath) fail('the server must use the gateway admin socket');
  if (settings.edgeAddress !== edge?.ipv4_address) fail('the edge address must be the gateway one');
  if (settings.controlAddress !== control?.ipv4_address) {
    fail('the control address must be the gateway one');
  }
  // The panel: only on the server's fixed address on control, and published by the gateway.
  if (config.panel === null) fail('the server must have the panel');
  else if (config.panel.host !== server.networks?.['control']?.ipv4_address) {
    fail('the panel must listen on the address of the server on control');
  }
  // The server joins this container to release networks, also after it was recreated.
  if (settings.container !== `${model.name ?? ''}-gateway-1`) {
    fail('the server must name the gateway container');
  }
  // The gateway refuses connections from the edge subnet when the bind is not loopback.
  if (!hosts.has(settings.privateBind)) fail('the private bind must be the published address');
  if (settings.edgeSubnet !== networks['edge']?.ipam?.config?.[0]?.subnet) {
    fail('the edge subnet must be the one of the edge network');
  }
  const published = (gateway.ports ?? []).map((port) => port.target).sort((a, b) => a - b);
  const expected: number[] = config.panel === null ? [] : [config.panel.port];
  for (let port = config.privatePorts.first; port <= config.privatePorts.last; port++) {
    expected.push(port);
  }
  expected.sort((a, b) => a - b);
  if (published.join() !== expected.join())
    fail('the gateway must publish exactly the panel and the private ports');
  return problems;
}

function stringValues(environment: Record<string, string | null>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(environment).filter((entry): entry is [string, string] => entry[1] !== null),
  );
}
