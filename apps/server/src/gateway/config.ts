import { isIP } from 'node:net';
import { CONTAINER_NAME_PATTERN } from '../engine/policy.js';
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
}

/** A service container. `host` is its container name, which is unique across release networks. */
export interface Upstream {
  host: string;
  port: number;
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
  apps: { http: { servers: Record<string, CaddyServer> } };
}

export interface CaddyServer {
  listen: string[];
  automatic_https: { disable: true };
  routes: CaddyRoute[];
  errors?: { routes: CaddyRoute[] };
}

export interface CaddyRoute {
  match?: { path: string[] }[];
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
 * - The probe listener binds to the control address only. Its own answers carry `GATEWAY_HEADER`.
 * - The admin API stays on its Unix socket: a configuration without `admin` would move it to a TCP port.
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
    if (apps.has(app.app)) throw invalidConfig(`App ${app.app} appears twice.`);
    apps.add(app.app);
    if (!isPort(app.port)) throw invalidConfig(`The private port of app ${app.app} is not valid.`);
    if (ports.has(app.port)) {
      throw invalidConfig(`The private port of app ${app.app} is used by another app.`);
    }
    ports.add(app.port);
    if (app.routes.length === 0) continue;
    servers[APP_SERVER_PREFIX + app.app] = appServer(settings, app);
  }
  servers[PROBE_SERVER] = probeServer(settings, state.probes);
  return {
    admin: { listen: `unix/${settings.adminSocket}`, config: { persist: false } },
    apps: { http: { servers } },
  };
}

function checkSettings(settings: GatewaySettings): void {
  if (!isAdminSocketPath(settings.adminSocket)) {
    throw invalidConfig('The admin socket must be an absolute path of plain characters.');
  }
  if (isIP(settings.edgeAddress) === 0) throw invalidConfig('The edge address is not valid.');
  if (isIP(settings.controlAddress) === 0) throw invalidConfig('The control address is not valid.');
  if (!isPort(settings.probePort)) throw invalidConfig('The probe port is not valid.');
}

function appServer(settings: GatewaySettings, app: AppRoutes): CaddyServer {
  const paths = new Set<string>();
  for (const route of app.routes) {
    if (!isRoutePath(route.path))
      throw invalidConfig(`A route path of app ${app.app} is not valid.`);
    if (paths.has(route.path)) throw invalidConfig(`App ${app.app} has a route path twice.`);
    paths.add(route.path);
    checkUpstream(route.upstream, `a route of app ${app.app}`);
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
    if (keys.has(key)) throw invalidConfig(`Probe target ${key} appears twice.`);
    keys.add(key);
    checkUpstream(probe.upstream, `probe target ${key}`);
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
  // Only container names: never an address, so no route can lead to the server or the host.
  if (!CONTAINER_NAME_PATTERN.test(upstream.host)) {
    throw invalidConfig(`The upstream of ${where} is not a service container.`);
  }
  if (!isPort(upstream.port)) throw invalidConfig(`The upstream port of ${where} is not valid.`);
}

function proxy(upstream: Upstream): CaddyHandler {
  return { handler: 'reverse_proxy', upstreams: [{ dial: `${upstream.host}:${upstream.port}` }] };
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
