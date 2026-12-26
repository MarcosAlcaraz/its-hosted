import { BlockList, isIP } from 'node:net';
import { NETWORK_ID_PATTERN, SERVICE_ALIAS_PATTERN } from '../engine/policy.js';
import { NAME_PATTERN } from '../engine/spec.js';
import { invalidConfig } from './errors.js';

/**
 * Marks answers that the gateway made itself on the probe listener, so a probe never takes them for an answer of the
 * service. The gateway removes this header from the services' own answers.
 */
export const GATEWAY_HEADER = 'X-Its-Hosted-Gateway';
/** The probe listener has no route for the release and service. */
export const GATEWAY_NO_ROUTE = 'no-route';
/** The gateway could not get an answer from the service. */
export const GATEWAY_FAILED = 'failed';

export const PROBE_PREFIX = '/probe';
export const PROBE_SERVER = 'probe';
const APP_SERVER_PREFIX = 'app-';

/** Where the gateway listens. Fixed per installation. */
export interface GatewaySettings {
  /** Absolute path of the Unix socket of Caddy's admin API, shared only by Caddy and the server. */
  adminSocket: string;
  /** Caddy's address on the `edge` network. Private listeners bind to it. */
  edgeAddress: string;
  /** Caddy's address on the `control` network. The probe listener binds to it. */
  controlAddress: string;
  probePort: number;
  /**
   * The host address where Docker publishes the private ports (`ITS_HOSTED_PRIVATE_BIND`). Apps cannot reach the
   * host's loopback, but they can reach any other host address.
   */
  privateBind: string;
  /** Subnet of the `edge` network, in CIDR notation. It contains `edgeAddress`. */
  edgeSubnet: string;
  /**
   * Name of Caddy's container (`ITS_HOSTED_GATEWAY_CONTAINER`), so the server can join it to release networks again
   * after it was recreated. Not part of Caddy's configuration.
   */
  container?: string;
}

/**
 * A service container. `host` is its network alias (`serviceAlias`): unique across the release networks the gateway
 * joins, and short enough for DNS, unlike a container name. `network` is the id of its release network, where the
 * alias resolves: the gateway joins it before it routes or probes the service, also after Caddy was recreated.
 */
export interface Upstream {
  host: string;
  port: number;
  network: string;
}

/** Requests under `path` go to `upstream`, with the path unchanged. */
export interface Route {
  path: string;
  upstream: Upstream;
}

/** An app that serves traffic on its private port. */
export interface AppRoutes {
  app: string;
  port: number;
  routes: readonly Route[];
}

/** A service of a release being checked, reached as `/probe/<release>/<service>/<path>`. */
export interface ProbeTarget {
  release: string;
  service: string;
  upstream: Upstream;
}

export interface GatewayState {
  apps: readonly AppRoutes[];
  probes: readonly ProbeTarget[];
}

/** The parts of Caddy's JSON configuration this module writes. */
export interface CaddyConfig {
  admin: { listen: string; config: { persist: false } };
  logging: { logs: { default: { exclude: string[] } } };
  apps: { http: { servers: Record<string, CaddyServer> } };
}

/**
 * Caddy loggers that write request data: `http.log.error` logs each failed request with its URI (query string
 * included) and headers, and the reverse proxy logs the request and the upstream's error with it. Requests come from
 * clients and apps, so their URIs and headers can carry secrets. The gateway's log leaves these loggers out; Caddy's
 * other logs (start, listeners, configuration loads) stay. Access logs are off, because no server sets `logs`.
 */
export const UNTRUSTED_LOGGERS = Object.freeze(['http.log.error', 'http.handlers.reverse_proxy']);

export interface CaddyServer {
  listen: string[];
  automatic_https: { disable: true };
  routes: CaddyRoute[];
  errors?: { routes: CaddyRoute[] };
}

export interface CaddyMatcher {
  path?: string[];
  remote_ip?: { ranges: string[] };
}

export interface CaddyRoute {
  match?: CaddyMatcher[];
  handle: CaddyHandler[];
  terminal?: true;
}

export type CaddyHandler = Record<string, unknown> & { handler: string };

const MAX_PATH_LENGTH = 200;
const PATH_SEGMENT = '[A-Za-z0-9._~-]+';
/**
 * Route and health paths: `/` or slash-separated segments of unreserved URL characters, without a trailing slash.
 * Caddy expands `{placeholders}` in matchers, so braces and every other special character are refused.
 */
export const ROUTE_PATH_PATTERN = new RegExp(`^/(?:${PATH_SEGMENT}(?:/${PATH_SEGMENT})*)?$`);
const SOCKET_PATTERN = /^\/[A-Za-z0-9._/-]+$/;

export function isRoutePath(path: string): boolean {
  return (
    path.length <= MAX_PATH_LENGTH &&
    ROUTE_PATH_PATTERN.test(path) &&
    !path.split('/').some((segment) => segment === '.' || segment === '..')
  );
}

/** An absolute path of plain characters: Caddy reads a `|` suffix as file permissions. */
export function isAdminSocketPath(path: string): boolean {
  return SOCKET_PATTERN.test(path) && !path.split('/').some((part) => part === '..');
}

const UNSPECIFIED = new BlockList();
UNSPECIFIED.addAddress('0.0.0.0', 'ipv4');
UNSPECIFIED.addAddress('::', 'ipv6');
UNSPECIFIED.addAddress('::ffff:0.0.0.0', 'ipv6');

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK.addAddress('::1', 'ipv6');
LOOPBACK.addSubnet('::ffff:127.0.0.0', 104, 'ipv6');

function family(address: string): 'ipv4' | 'ipv6' | undefined {
  const version = isIP(address);
  return version === 4 ? 'ipv4' : version === 6 ? 'ipv6' : undefined;
}

/**
 * An address a listener can bind to: a valid IP address that is not unspecified. `0.0.0.0` and `::` mean every
 * interface, which would include the app networks the gateway joins.
 */
export function isListenerAddress(address: string): boolean {
  const type = family(address);
  return type !== undefined && !UNSPECIFIED.check(address, type);
}

export function isLoopback(address: string): boolean {
  const type = family(address);
  return type !== undefined && LOOPBACK.check(address, type);
}

/**
 * A private bind the gateway can serve clients on: a specific IPv4 address, or IPv6 loopback. Docker publishes other
 * IPv6 addresses through its proxy, which connects from the edge address, so the rule that closes connections from
 * apps would close every client's too.
 */
export function isPrivateBindAddress(address: string): boolean {
  return isListenerAddress(address) && (family(address) === 'ipv4' || isLoopback(address));
}

/** Reads `address/prefix`. Returns undefined for anything else. */
export function parseSubnet(
  text: string,
): { address: string; prefix: number; type: 'ipv4' | 'ipv6' } | undefined {
  const match = /^([0-9A-Fa-f.:]+)\/(\d{1,3})$/.exec(text);
  if (match === null) return undefined;
  const address = match[1] ?? '';
  const prefix = Number(match[2]);
  const type = family(address);
  if (type === undefined || prefix > (type === 'ipv4' ? 32 : 128)) return undefined;
  return { address, prefix, type };
}

export function inSubnet(address: string, subnet: string): boolean {
  const parsed = parseSubnet(subnet);
  const type = family(address);
  if (parsed === undefined || type !== parsed.type) return false;
  const list = new BlockList();
  list.addSubnet(parsed.address, parsed.prefix, parsed.type);
  return list.check(address, type);
}

function isPort(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= 65_535;
}

function hostPort(address: string, port: number): string {
  return isIP(address) === 6 ? `[${address}]:${port}` : `${address}:${port}`;
}

/**
 * Builds Caddy's whole configuration from the gateway state. It is a pure function: the same state always gives the
 * same configuration, which is loaded in one piece, so a restart rebuilds exactly what was running.
 *
 * - Each app with routes gets a listener on its private port, bound to the edge address only. Routes are tried from
 *   the longest path to the shortest, and the path is forwarded unchanged. Without a `/` route, other paths get 404.
 * - When the private ports are published on an address other than loopback, apps can reach that address. Docker
 *   masquerades their traffic behind the edge network's own address, so connections from the edge subnet are closed
 *   without an answer. Clients on the LAN or the tailnet keep their own address and are served.
 * - The probe listener binds to the control address only. Its own answers carry `GATEWAY_HEADER`.
 * - The admin API stays on its Unix socket: a configuration without `admin` would move it to a TCP port.
 * - Caddy's log leaves out the loggers that write request URIs and headers (`UNTRUSTED_LOGGERS`).
 *
 * Every value is checked, and an invalid state throws `GATEWAY_INVALID_CONFIG` naming only declared fields.
 */
export function buildCaddyConfig(settings: GatewaySettings, state: GatewayState): CaddyConfig {
  checkSettings(settings);
  const servers: Record<string, CaddyServer> = {};
  const apps = new Set<string>();
  const ports = new Set<number>();
  for (const app of [...state.apps].sort((a, b) => compare(a.app, b.app))) {
    if (!NAME_PATTERN.test(app.app)) throw invalidConfig('An app name is not valid.');
    if (apps.has(app.app)) throw invalidConfig('An app appears twice.');
    apps.add(app.app);
    if (!isPort(app.port)) throw invalidConfig('The private port of an app is not valid.');
    if (ports.has(app.port)) throw invalidConfig('Two apps have the same private port.');
    ports.add(app.port);
    if (app.routes.length === 0) continue;
    servers[APP_SERVER_PREFIX + app.app] = appServer(settings, app);
  }
  servers[PROBE_SERVER] = probeServer(settings, state.probes);
  return {
    admin: { listen: `unix/${settings.adminSocket}`, config: { persist: false } },
    logging: { logs: { default: { exclude: [...UNTRUSTED_LOGGERS] } } },
    apps: { http: { servers } },
  };
}

function checkSettings(settings: GatewaySettings): void {
  if (!isAdminSocketPath(settings.adminSocket)) {
    throw invalidConfig('The admin socket must be an absolute path of plain characters.');
  }
  // An unspecified address would make Caddy listen on every interface, the app networks included.
  if (!isListenerAddress(settings.edgeAddress)) {
    throw invalidConfig('The edge address must be a specific IP address.');
  }
  if (!isListenerAddress(settings.controlAddress)) {
    throw invalidConfig('The control address must be a specific IP address.');
  }
  if (!isPort(settings.probePort)) throw invalidConfig('The probe port is not valid.');
  if (!isListenerAddress(settings.privateBind)) {
    throw invalidConfig('The private bind address must be a specific IP address.');
  }
  if (!isPrivateBindAddress(settings.privateBind)) {
    throw invalidConfig('The private bind address must be an IPv4 address or IPv6 loopback.');
  }
  if (!inSubnet(settings.edgeAddress, settings.edgeSubnet)) {
    throw invalidConfig('The edge address must be inside the edge subnet.');
  }
}

function appServer(settings: GatewaySettings, app: AppRoutes): CaddyServer {
  const paths = new Set<string>();
  for (const route of app.routes) {
    if (!isRoutePath(route.path)) throw invalidConfig('A route path is not valid.');
    if (paths.has(route.path)) throw invalidConfig('An app has the same route path twice.');
    paths.add(route.path);
    checkUpstream(route.upstream, 'a route');
  }
  // Longest prefix first: `/api/users` reaches `/api` before `/`.
  const sorted = [...app.routes].sort(
    (a, b) => b.path.length - a.path.length || compare(a.path, b.path),
  );
  const routes: CaddyRoute[] = sorted.map((route) => ({
    ...(route.path === '/' ? {} : { match: [{ path: [route.path, `${route.path}/*`] }] }),
    handle: [proxy(route.upstream)],
    terminal: true,
  }));
  if (!paths.has('/')) {
    routes.push({ handle: [{ handler: 'static_response', status_code: 404 }], terminal: true });
  }
  if (!isLoopback(settings.privateBind)) {
    // Apps reach the published address through Docker's NAT, which gives them the edge network's address.
    routes.unshift({
      match: [{ remote_ip: { ranges: [settings.edgeSubnet] } }],
      handle: [{ handler: 'static_response', abort: true }],
      terminal: true,
    });
  }
  return {
    listen: [hostPort(settings.edgeAddress, app.port)],
    automatic_https: { disable: true },
    routes,
  };
}

function probeServer(settings: GatewaySettings, probes: readonly ProbeTarget[]): CaddyServer {
  const keys = new Set<string>();
  for (const probe of probes) {
    if (!NAME_PATTERN.test(probe.release) || !NAME_PATTERN.test(probe.service)) {
      throw invalidConfig('A probe target names a release or service that is not valid.');
    }
    const key = `${probe.release}/${probe.service}`;
    if (keys.has(key)) throw invalidConfig('Two probe targets have the same release and service.');
    keys.add(key);
    checkUpstream(probe.upstream, 'a probe target');
  }
  const sorted = [...probes].sort(
    (a, b) => compare(a.release, b.release) || compare(a.service, b.service),
  );
  const routes: CaddyRoute[] = sorted.map((probe) => {
    const prefix = `${PROBE_PREFIX}/${probe.release}/${probe.service}`;
    return {
      match: [{ path: [`${prefix}/*`] }],
      handle: [
        { handler: 'rewrite', strip_path_prefix: prefix },
        // A service cannot make its own answer look like one of the gateway's.
        { ...proxy(probe.upstream), headers: { response: { delete: [GATEWAY_HEADER] } } },
      ],
      terminal: true,
    };
  });
  routes.push({ handle: [gatewayAnswer(404, GATEWAY_NO_ROUTE)], terminal: true });
  return {
    listen: [hostPort(settings.controlAddress, settings.probePort)],
    automatic_https: { disable: true },
    routes,
    // Errors such as a refused connection to the service.
    errors: { routes: [{ handle: [gatewayAnswer('{http.error.status_code}', GATEWAY_FAILED)] }] },
  };
}

function gatewayAnswer(status: number | string, marker: string): CaddyHandler {
  return {
    handler: 'static_response',
    status_code: status,
    headers: { [GATEWAY_HEADER]: [marker] },
  };
}

function checkUpstream(upstream: Upstream, where: string): void {
  // Only service aliases: never an address, so no route can lead to the server or the host.
  if (!SERVICE_ALIAS_PATTERN.test(upstream.host)) {
    throw invalidConfig(`The upstream of ${where} is not a service container.`);
  }
  if (!isPort(upstream.port)) throw invalidConfig(`The upstream port of ${where} is not valid.`);
  if (!NETWORK_ID_PATTERN.test(upstream.network)) {
    throw invalidConfig(`The release network of ${where} is not valid.`);
  }
}

function proxy(upstream: Upstream): CaddyHandler {
  return { handler: 'reverse_proxy', upstreams: [{ dial: `${upstream.host}:${upstream.port}` }] };
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
