import { isDeepStrictEqual } from 'node:util';
import type { Timer } from '../clock.js';
import type { ContainerEngine, GatewayContainer } from '../engine/engine.js';
import { isValidInstanceId } from '../engine/labels.js';
import type { Store } from '../store/store.js';
import type { GatewayAdmin } from './admin.js';
import {
  buildCaddyConfig,
  checkRoutes,
  isRoutePath,
  upstreamNetworks,
  type CaddyConfig,
  type GatewaySettings,
  type GatewayState,
  type ProbeTarget,
  type Route,
  type Upstream,
  type UpstreamNetwork,
} from './config.js';
import { GatewayError, invalidConfig } from './errors.js';
import type { HttpCheck, ProbeResult, RunningCheck } from './probe.js';

/** How often the server checks that Caddy still runs its configuration, for example after Caddy restarted. */
export const DEFAULT_CHECK_INTERVAL_MS = 10_000;

/**
 * How long the gateway waits for Caddy to load the committed configuration again after a change failed. It has its
 * own deadline, well inside the eight seconds the server gives itself to stop: a stop aborts the change at once, and a
 * restoration that stalls then cannot hold the stop past that budget.
 */
export const DEFAULT_RESTORE_TIMEOUT_MS = 3_000;

/**
 * Joins Caddy to the release networks where the upstreams' aliases resolve. Caddy's deploy file gives it only `edge`
 * and `control`, so a recreated Caddy (after the private port range changed, for example) has lost every release
 * network it had joined.
 */
export interface GatewayNetworks {
  /**
   * Joins the networks Caddy has not joined yet. Each network, joined or not, must be the release network of the app
   * and release it comes with. Rejects when one could not be joined or checked, after trying the others. When `signal`
   * aborts, it joins no other and rejects once the join that Docker is making has ended.
   */
  attach(networks: readonly UpstreamNetwork[], signal: AbortSignal): Promise<void>;
}

/**
 * Joins the gateway container through the engine, which only joins the release network of this installation for the
 * app and release that use it.
 */
export function engineNetworks(
  engine: ContainerEngine,
  gateway: GatewayContainer,
): GatewayNetworks {
  const target: GatewayContainer = {
    container: gateway.container,
    addresses: [...gateway.addresses],
  };
  return { attach: (networks, signal) => engine.attachGateway(target, networks, { signal }) };
}

/** For a server without Docker access or without `ITS_HOSTED_GATEWAY_CONTAINER`: it can serve no upstream. */
export const NO_NETWORKS: GatewayNetworks = {
  attach: async (networks) => {
    if (networks.length > 0) {
      throw new GatewayError(
        'GATEWAY_NO_NETWORKS',
        'The server cannot join the gateway to release networks.',
      );
    }
  },
};

/** Checks a release through the gateway's probe listener. `Prober` is the implementation. */
export interface ReleaseProber {
  http(check: HttpCheck, signal?: AbortSignal): Promise<ProbeResult>;
  running(check: RunningCheck, signal?: AbortSignal): Promise<ProbeResult>;
}

export interface GatewayOptions {
  settings: GatewaySettings;
  /** The installation's stored instance id. Upstream aliases are derived from it. */
  instanceId: string;
  admin: GatewayAdmin;
  networks: GatewayNetworks;
  store: Store;
  timer: Timer;
  /** Checks a candidate release before `activate` gives it traffic. */
  prober: ReleaseProber;
  checkIntervalMs?: number;
  /** Time limit of loading the committed configuration again after a failed change. */
  restoreTimeoutMs?: number;
  /** Called with a failed background check. Log only `describeError(error)`. */
  onError?: (error: unknown) => void;
}

/** A release that should receive an app's traffic once it passed its checks. */
export interface ReleaseActivation {
  /** The routes the app serves once every check passed. */
  routes: readonly Route[];
  /**
   * Health paths of routed services, by service name. A routed service with one must answer it with 2xx or 3xx;
   * without one, any answer of the service is enough.
   */
  health?: Readonly<Record<string, string>>;
  /** Services of the release that are not probed over HTTP: each must keep running. */
  running?: readonly RunningCheck[];
  /** Services without a route that must answer their health path. They are probed like routed ones and get no traffic. */
  internal?: readonly Upstream[];
  /** Called once every check passed, before the routes are loaded. Throwing cancels the activation. */
  onPassed?: () => void;
  /**
   * Changes stored in the same transaction as the routes, so a crash never leaves one without the other. Throwing
   * cancels the activation, and Caddy gets the committed routes back.
   */
  onCommit?: () => void;
}

/** Whether the release received the traffic, and the result of each check. */
export interface ActivationResult {
  activated: boolean;
  results: ProbeResult[];
}

/**
 * The Caddy gateway. Its whole configuration is built from the stored routes and the current probe targets and loaded
 * in one request, so switching versions is atomic and a restart rebuilds the same state. Loads and changes run one at
 * a time, in call order, and each one reads the state when it runs, so the last change always wins. A change is
 * committed only after Caddy has loaded it. When the answer to a change is lost, Caddy may run it anyway, so the
 * committed configuration is loaded again before the change fails. A route to a service the app does not serve yet is
 * only loaded by `activate`, once that service passed its probe through the gateway.
 *
 * The operations of one app (`activate`, `setRoutes`, `releaseApp`) run one after another, in call order. An older
 * activation can therefore never replace a newer one, or give traffic to an app that was deleted and created again
 * while its probes ran. Other apps do not wait for those probes.
 */
export class Gateway {
  readonly settings: Readonly<GatewaySettings>;
  readonly #instanceId: string;
  readonly #admin: GatewayAdmin;
  readonly #networks: GatewayNetworks;
  readonly #store: Store;
  readonly #timer: Timer;
  readonly #prober: ReleaseProber;
  readonly #checkIntervalMs: number;
  readonly #restoreTimeoutMs: number;
  readonly #onError: (error: unknown) => void;
  readonly #stopping = new AbortController();
  /**
   * The probe targets Caddy should have, by release and service. Each belongs to one running activation. Only
   * serialized steps change it.
   */
  readonly #probes = new Map<string, ProbeTarget>();
  #queue: Promise<unknown> = Promise.resolve();
  #watcher: Promise<void> | undefined;
  /** The last operation of each app that has one running or waiting. */
  readonly #appQueues = new Map<string, Promise<unknown>>();

  constructor(options: GatewayOptions) {
    if (!isValidInstanceId(options.instanceId))
      throw invalidConfig('The instance id is not valid.');
    // Refuses invalid settings now rather than at the first load.
    buildCaddyConfig(options.settings, options.instanceId, { apps: [], probes: [] });
    this.settings = Object.freeze({
      ...options.settings,
      ...(options.settings.panel === undefined ? {} : { panel: { ...options.settings.panel } }),
    });
    this.#instanceId = options.instanceId;
    this.#admin = options.admin;
    this.#networks = options.networks;
    this.#store = options.store;
    this.#timer = options.timer;
    this.#prober = options.prober;
    this.#checkIntervalMs = options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
    this.#restoreTimeoutMs = options.restoreTimeoutMs ?? DEFAULT_RESTORE_TIMEOUT_MS;
    this.#onError = options.onError ?? (() => {});
  }

  /** The stored routes of every app that serves traffic, and the probe targets. Changing it changes nothing. */
  state(): GatewayState {
    return { apps: this.#store.routing.listRoutedApps(), probes: this.#probeList() };
  }

  configuration(): CaddyConfig {
    return this.#build(this.state());
  }

  /**
   * Joins Caddy to the release networks of the current state and loads its configuration. A network that cannot be
   * joined does not hold back the others' traffic: the configuration is still loaded, and the call then rejects with
   * the join failure.
   */
  load(): Promise<void> {
    return this.#serial(async (signal) => {
      const state = this.state();
      const joined = await this.#joinAll(upstreamNetworks(state), signal);
      await this.#admin.load(this.#build(state), signal);
      if (joined !== undefined) throw joined.error;
    });
  }

  /**
   * Joins Caddy to the release networks of the stored routes and probe targets, then loads the configuration unless
   * Caddy already runs exactly this one, for example after Caddy was recreated empty. Returns whether it loaded. A
   * network that cannot be joined does not hold back the others' traffic: the configuration is still loaded, and the
   * call then rejects with the join failure. An empty Caddy gets the panel first, so the owner reaches it whatever
   * happens to the networks and routes of the apps.
   */
  ensureLoaded(): Promise<boolean> {
    return this.#serial(async (signal) => {
      const opened = await this.#openPanel(signal);
      const state = this.state();
      const desired = this.#build(state);
      const joined = await this.#joinAll(upstreamNetworks(state), signal);
      const running = await this.#admin.config(signal);
      const loaded = !isDeepStrictEqual(running, desired);
      if (loaded) await this.#admin.load(desired, signal);
      if (joined !== undefined) throw joined.error;
      return loaded || opened;
    });
  }

  /** Loads the panel alone when Caddy runs nothing. Otherwise apps are served, and they keep their routes. */
  async #openPanel(signal: AbortSignal): Promise<boolean> {
    if (this.settings.panel === undefined || (await this.#admin.config(signal)) !== null) {
      return false;
    }
    await this.#admin.load(this.#build({ apps: [], probes: [] }), signal);
    return true;
  }

  /**
   * Gives an app's traffic to a candidate release once it passed its checks. Each routed service becomes a probe
   * target and is probed through the gateway, as real traffic will reach it; each service without a port must keep
   * running. Only when every check passed are the routes loaded and stored, in one step, as `setRoutes` does. A failed
   * or timed-out check, a cancellation, a stop or a failed load leaves the previous release with the traffic. The probe
   * targets are removed again in every case. Invalid routes and health paths, networks of another scope and a release
   * and service that another activation is probing are refused before anything is loaded.
   */
  activate(
    app: string,
    activation: ReleaseActivation,
    signal?: AbortSignal,
  ): Promise<ActivationResult> {
    const wanted = activation.routes.map(copyRoute);
    const health = new Map(Object.entries(activation.health ?? {}));
    const running = [...(activation.running ?? [])];
    const internal = (activation.internal ?? []).map(copyUpstream);
    const { onPassed, onCommit } = activation;
    return this.#forApp(app, async () => {
      if (this.#store.routing.portOf(app) === undefined) {
        throw invalidConfig('The app has no private port.');
      }
      checkRoutes(wanted);
      for (const path of health.values()) {
        if (!isRoutePath(path)) throw invalidConfig('A health path is not valid.');
      }
      const targets = probeTargets(app, [...wanted.map((route) => route.upstream), ...internal]);
      const stop = this.#stopping.signal;
      return this.#activate(
        app,
        wanted,
        targets,
        health,
        running,
        signal === undefined ? stop : AbortSignal.any([stop, signal]),
        { onPassed, onCommit },
      );
    });
  }

  /**
   * Loads the routes an app serves from now on and stores them once Caddy runs them. The app must have a private port.
   * Every route must lead to a service the app already serves: fewer routes, other paths, or an empty list, which
   * stops its traffic. A route to any other service is refused (`GATEWAY_NOT_PROBED`): a new release receives traffic
   * only through `activate`. Invalid routes are refused before anything is loaded, and Caddy joins the routes' release
   * networks first. When a network cannot be joined, Caddy refuses the configuration or cannot be reached, the stored
   * routes stay as they were, so neither the background check nor a restart can activate the failed change. `onCommit`
   * stores its changes in the same transaction as the routes.
   */
  setRoutes(app: string, routes: readonly Route[], onCommit?: () => void): Promise<void> {
    const wanted = routes.map(copyRoute);
    return this.#forApp(app, () =>
      this.#serial((signal) => this.#switchRoutes(app, wanted, new Set(), signal, onCommit)),
    );
  }

  /**
   * Stops an app's traffic and frees its private port and routes, for an app that is being deleted. The port stays
   * with the app until Caddy has removed its listener, so the next app to get the port can never reach the deleted
   * app's services. When Caddy refuses the change or cannot be reached, the app keeps its port and routes. Returns
   * whether the app had a port. `onCommit` stores its changes in the transaction that frees the port, and is not called
   * when there was none.
   */
  releaseApp(app: string, onCommit?: () => void): Promise<boolean> {
    return this.#forApp(app, () =>
      this.#serial((signal) => this.#releaseApp(app, signal, onCommit)),
    );
  }

  async #releaseApp(app: string, signal: AbortSignal, onCommit?: () => void): Promise<boolean> {
    const port = this.#store.routing.portOf(app);
    if (port === undefined) return false;
    const committed = this.state();
    const next = {
      apps: committed.apps.filter((entry) => entry.app !== app),
      probes: committed.probes,
    };
    const candidate = this.#build(next);
    await this.#prepare([], [next, committed], signal);
    await this.#apply(candidate, signal);
    await this.#commit(() => {
      this.#store.routing.deleteApp(app);
      onCommit?.();
    }, signal);
    return true;
  }

  /**
   * Loads the configuration if Caddy does not run it yet, then keeps checking until `stop`. The first check is
   * returned; it never rejects; failures go to `onError` and the next check tries again.
   */
  start(): Promise<void> {
    if (this.#watcher !== undefined) throw new Error('The gateway is already started.');
    const first = this.#check();
    this.#watcher = first.then(() => this.#watch());
    return first;
  }

  /**
   * Stops checking, cancels requests to Caddy and probes, and waits until all of them have ended. A configuration
   * that is loaded again after a cancelled change is bounded by the restoration's own deadline. A network that Docker is
   * joining is waited for, however long it takes, so nothing changes in Docker once the server has released its lock.
   */
  async stop(): Promise<void> {
    this.#stopping.abort(new GatewayError('GATEWAY_STOPPED', 'The server is stopping.'));
    await this.#watcher;
    await Promise.allSettled([...this.#appQueues.values()]);
    await this.#queue;
  }

  async #check(): Promise<void> {
    try {
      await this.ensureLoaded();
    } catch (error) {
      if (!this.#stopping.signal.aborted) this.#onError(error);
    }
  }

  async #watch(): Promise<void> {
    const signal = this.#stopping.signal;
    while (!signal.aborted) {
      try {
        await this.#timer.sleep(this.#checkIntervalMs, signal);
      } catch {
        return;
      }
      await this.#check();
    }
  }

  #build(state: GatewayState): CaddyConfig {
    return buildCaddyConfig(this.settings, this.#instanceId, state);
  }

  /**
   * Probes the candidate's services through the gateway and switches the traffic only when every check passed. Its
   * probe targets are removed afterwards, whatever happened.
   */
  async #activate(
    app: string,
    wanted: Route[],
    targets: ProbeTarget[],
    health: ReadonlyMap<string, string>,
    running: readonly RunningCheck[],
    signal: AbortSignal,
    hooks: { onPassed: (() => void) | undefined; onCommit: (() => void) | undefined },
  ): Promise<ActivationResult> {
    await this.#serial((queued) => this.#addProbeTargets(targets, queued), signal);
    try {
      const results = await this.#runChecks(targets, health, running, signal);
      if (!results.every((result) => result.healthy)) return { activated: false, results };
      signal.throwIfAborted();
      hooks.onPassed?.();
      const passed = new Set(targets.map((target) => upstreamKey(target.upstream)));
      await this.#serial(
        (queued) => this.#switchRoutes(app, wanted, passed, queued, hooks.onCommit),
        signal,
      );
      return { activated: true, results };
    } finally {
      // Without the caller's signal: a cancelled activation is cleaned up too.
      await this.#serial((queued) => this.#removeProbeTargets(targets, queued)).catch(
        (error: unknown) => {
          if (!this.#stopping.signal.aborted) this.#onError(error);
        },
      );
    }
  }

  /** Runs every check at once. When one throws, the others are cancelled and awaited before the error is passed on. */
  async #runChecks(
    targets: readonly ProbeTarget[],
    health: ReadonlyMap<string, string>,
    running: readonly RunningCheck[],
    signal: AbortSignal,
  ): Promise<ProbeResult[]> {
    const checks = new AbortController();
    const linked = AbortSignal.any([signal, checks.signal]);
    const fail = (error: unknown): never => {
      checks.abort(error);
      throw error;
    };
    const settled = await Promise.allSettled([
      ...targets.map(({ upstream }) => {
        const path = health.get(upstream.service);
        const check: HttpCheck = {
          release: upstream.release,
          service: upstream.service,
          ...(path === undefined ? {} : { health: path }),
        };
        return this.#prober.http(check, linked).catch(fail);
      }),
      ...running.map((check) => this.#prober.running(check, linked).catch(fail)),
    ]);
    const results: ProbeResult[] = [];
    for (const outcome of settled) {
      if (outcome.status === 'rejected') throw outcome.reason;
      results.push(outcome.value);
    }
    return results;
  }

  /**
   * One serialized change of an app's routes. Each route must lead to a service the app already serves, or to one in
   * `passed`, which passed its probe in this activation.
   */
  async #switchRoutes(
    app: string,
    wanted: Route[],
    passed: ReadonlySet<string>,
    signal: AbortSignal,
    onCommit?: () => void,
  ): Promise<void> {
    const port = this.#store.routing.portOf(app);
    if (port === undefined) throw invalidConfig('The app has no private port.');
    const committed = this.state();
    const served = new Set(
      committed.apps
        .filter((entry) => entry.app === app)
        .flatMap((entry) => entry.routes.map((route) => upstreamKey(route.upstream))),
    );
    const apps = committed.apps.filter((entry) => entry.app !== app);
    if (wanted.length > 0) apps.push({ app, port, routes: wanted });
    const next = { apps, probes: committed.probes };
    const candidate = this.#build(next);
    const unchecked = wanted.some(({ upstream }) => {
      const key = upstreamKey(upstream);
      return !served.has(key) && !passed.has(key);
    });
    if (unchecked) {
      throw new GatewayError(
        'GATEWAY_NOT_PROBED',
        'A route leads to a service that has not passed its probe through the gateway.',
      );
    }
    const required = upstreamNetworks({ apps: [{ app, port, routes: wanted }], probes: [] });
    await this.#prepare(required, [next, committed], signal);
    await this.#apply(candidate, signal);
    await this.#commit(() => {
      // The app may have been deleted, and its port given away, while Caddy loaded.
      if (this.#store.routing.portOf(app) !== port) {
        throw new GatewayError('GATEWAY_CONFLICT', 'The app changed while its routes loaded.');
      }
      this.#store.routing.setRoutes(app, wanted);
      onCommit?.();
    }, signal);
  }

  /**
   * Adds an activation's probe targets in one load, or none of them. A release and service that another activation is
   * probing are refused, so a probe can never reach another container than the one it was meant for. Every release
   * network is checked and joined before the load.
   */
  async #addProbeTargets(targets: readonly ProbeTarget[], signal: AbortSignal): Promise<void> {
    if (targets.length === 0) return;
    if (targets.some((target) => this.#probes.has(probeKey(target)))) {
      throw invalidConfig('Another activation is probing this release and service.');
    }
    const committed = this.state();
    const next = { apps: committed.apps, probes: [...committed.probes, ...targets] };
    const candidate = this.#build(next);
    const required = upstreamNetworks({ apps: [], probes: targets });
    await this.#prepare(required, [next, committed], signal);
    await this.#apply(candidate, signal);
    for (const target of targets) this.#probes.set(probeKey(target), target);
  }

  /**
   * Removes an activation's probe targets. They leave the wanted state before Caddy is asked, so when it refuses or
   * cannot be reached, every later load and the background check remove them.
   */
  async #removeProbeTargets(targets: readonly ProbeTarget[], signal: AbortSignal): Promise<void> {
    if (targets.length === 0) return;
    for (const target of targets) this.#probes.delete(probeKey(target));
    const state = this.state();
    await this.#prepare([], [state], signal);
    await this.#apply(this.#build(state), signal);
  }

  /**
   * Joins Caddy to every release network a change can load: those of the candidate state, and those of the committed
   * state, which `#apply` and `#commit` load again when the change fails. Caddy may have been recreated since the last
   * check, with none of them joined, and a load must not leave the apps it keeps unreachable. Only the change's own
   * networks must be joined; a failure to join the others is reported to `onError`, as the background check would,
   * and does not hold back the change.
   */
  async #prepare(
    required: readonly UpstreamNetwork[],
    states: readonly GatewayState[],
    signal: AbortSignal,
  ): Promise<void> {
    await this.#networks.attach(required, signal);
    const keys = new Set(required.map(networkKey));
    const others = upstreamNetworks(...states).filter((network) => !keys.has(networkKey(network)));
    const joined = await this.#joinAll(others, signal);
    if (joined !== undefined) this.#onError(joined.error);
  }

  /** Joins Caddy to the networks. Returns the failure instead of throwing it, unless the gateway is stopping. */
  #joinAll(
    networks: readonly UpstreamNetwork[],
    signal: AbortSignal,
  ): Promise<{ error: unknown } | undefined> {
    return this.#networks.attach(networks, signal).then(
      () => undefined,
      (error: unknown) => {
        signal.throwIfAborted();
        return { error };
      },
    );
  }

  /** Copies: only an activation changes the wanted targets. */
  #probeList(): ProbeTarget[] {
    return [...this.#probes.values()].map(copyTarget);
  }

  /**
   * Loads a change that is not committed yet. Caddy applies a load completely or not at all, and a refusal means it
   * kept the running configuration. Any other failure (a connection lost after the request was sent, a timeout, a
   * stop) leaves it unknown whether Caddy runs the change, so the committed configuration is loaded again at once,
   * within the restoration's own deadline (`#restore`).
   */
  async #apply(candidate: CaddyConfig, signal: AbortSignal): Promise<void> {
    try {
      await this.#admin.load(candidate, signal);
    } catch (error) {
      if (!(error instanceof GatewayError && error.code === 'GATEWAY_REJECTED')) {
        await this.#restore();
      }
      throw error;
    }
  }

  /**
   * Stores a change that Caddy already runs. If storing fails, Caddy gets the stored state back, also while the server
   * stops, or the next check restores it. The same happens to a change cancelled after Caddy loaded it.
   */
  async #commit(change: () => void, signal: AbortSignal): Promise<void> {
    try {
      signal.throwIfAborted();
      this.#store.transaction(change);
    } catch (error) {
      await this.#restore();
      throw error;
    }
  }

  /**
   * Loads the committed configuration again after a failed change. It does not use the stop signal, so a stopping
   * server still puts back what it committed, but it has its own deadline (`restoreTimeoutMs`), after which the
   * request is cancelled: `stop` waits for it, and a stalled Caddy cannot hold the server's stop past its budget. If
   * it fails, the background check or the next start loads the committed configuration.
   */
  async #restore(): Promise<void> {
    const deadline = new AbortController();
    const limit = this.#timer.sleep(this.#restoreTimeoutMs, deadline.signal).then(
      () =>
        deadline.abort(
          new GatewayError(
            'GATEWAY_UNREACHABLE',
            'The gateway did not load the committed configuration in time.',
          ),
        ),
      () => {},
    );
    try {
      await this.#admin.load(this.configuration(), deadline.signal);
    } catch {
      // The background check or the next start loads the committed configuration.
    } finally {
      // Ends the timer when the load ended first.
      deadline.abort(new GatewayError('GATEWAY_STOPPED', 'The restoration ended.'));
      await limit;
    }
  }

  /**
   * Runs one step on Caddy and the state, after the earlier ones. `cancel` cancels only this step; stopping the
   * gateway cancels every step.
   */
  #serial<T>(work: (signal: AbortSignal) => Promise<T>, cancel?: AbortSignal): Promise<T> {
    const stop = this.#stopping.signal;
    const signal = cancel === undefined ? stop : AbortSignal.any([stop, cancel]);
    const run = this.#queue.then(() => {
      signal.throwIfAborted();
      return work(signal);
    });
    this.#queue = run.catch(() => {});
    return run;
  }

  /** Runs an operation of an app after the app's earlier ones have ended. `stop` waits for all of them. */
  #forApp<T>(app: string, work: () => Promise<T>): Promise<T> {
    const run = (this.#appQueues.get(app) ?? Promise.resolve()).then(work);
    const ended = run
      .catch(() => {})
      .then(() => {
        if (this.#appQueues.get(app) === ended) this.#appQueues.delete(app);
      });
    this.#appQueues.set(app, ended);
    return run;
  }
}

function copyUpstream(upstream: Upstream): Upstream {
  return {
    release: upstream.release,
    service: upstream.service,
    port: upstream.port,
    network: upstream.network,
  };
}

function copyRoute(route: Route): Route {
  return { path: route.path, upstream: copyUpstream(route.upstream) };
}

function copyTarget(target: ProbeTarget): ProbeTarget {
  return { app: target.app, upstream: copyUpstream(target.upstream) };
}

/** One probe target per service. Two routes to one service must use the same upstream. */
function probeTargets(app: string, upstreams: readonly Upstream[]): ProbeTarget[] {
  const targets = new Map<string, ProbeTarget>();
  for (const upstream of upstreams) {
    const target = { app, upstream: copyUpstream(upstream) };
    const existing = targets.get(probeKey(target));
    if (existing === undefined) targets.set(probeKey(target), target);
    else if (upstreamKey(existing.upstream) !== upstreamKey(upstream)) {
      throw invalidConfig('Two routes lead to the same service with different upstreams.');
    }
  }
  return [...targets.values()];
}

function upstreamKey(upstream: Upstream): string {
  return `${upstream.release}/${upstream.service}/${upstream.port}/${upstream.network}`;
}

function networkKey(network: UpstreamNetwork): string {
  return `${network.id}/${network.app}/${network.release}`;
}

function probeKey(target: ProbeTarget): string {
  return `${target.upstream.release}/${target.upstream.service}`;
}
