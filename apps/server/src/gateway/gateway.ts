import { isDeepStrictEqual } from 'node:util';
import type { Timer } from '../clock.js';
import type { Store } from '../store/store.js';
import type { GatewayAdmin } from './admin.js';
import {
  buildCaddyConfig,
  type CaddyConfig,
  type GatewaySettings,
  type GatewayState,
  type ProbeTarget,
  type Route,
} from './config.js';
import { GatewayError, invalidConfig } from './errors.js';

/** How often the server checks that Caddy still runs its configuration, for example after Caddy restarted. */
export const DEFAULT_CHECK_INTERVAL_MS = 10_000;

export interface GatewayOptions {
  settings: GatewaySettings;
  admin: GatewayAdmin;
  store: Store;
  timer: Timer;
  checkIntervalMs?: number;
  /** Called with a failed background check. Log only `describeError(error)`. */
  onError?: (error: unknown) => void;
}

/**
 * The Caddy gateway. Its whole configuration is built from the stored routes and the current probe targets and loaded
 * in one request, so switching versions is atomic and a restart rebuilds the same state. Loads and changes run one at
 * a time, in call order, and each one reads the state when it runs, so the last change always wins. A change is
 * committed only after Caddy has loaded it. When the answer to a change is lost, Caddy may run it anyway, so the
 * committed configuration is loaded again before the change fails.
 */
export class Gateway {
  readonly settings: Readonly<GatewaySettings>;
  readonly #admin: GatewayAdmin;
  readonly #store: Store;
  readonly #timer: Timer;
  readonly #checkIntervalMs: number;
  readonly #onError: (error: unknown) => void;
  readonly #stopping = new AbortController();
  #probes = new Map<string, ProbeTarget>();
  #queue: Promise<unknown> = Promise.resolve();
  #watcher: Promise<void> | undefined;

  constructor(options: GatewayOptions) {
    // Refuses invalid settings now rather than at the first load.
    buildCaddyConfig(options.settings, { apps: [], probes: [] });
    this.settings = Object.freeze({ ...options.settings });
    this.#admin = options.admin;
    this.#store = options.store;
    this.#timer = options.timer;
    this.#checkIntervalMs = options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS;
    this.#onError = options.onError ?? (() => {});
  }

  /** The stored routes of every app that serves traffic, and the probe targets. */
  state(): GatewayState {
    return { apps: this.#store.routing.listRoutedApps(), probes: this.#probeList() };
  }

  configuration(): CaddyConfig {
    return buildCaddyConfig(this.settings, this.state());
  }

  /** Loads the configuration for the current state. */
  load(): Promise<void> {
    return this.#serial(async (signal) => {
      await this.#admin.load(this.configuration(), signal);
    });
  }

  /**
   * Loads the configuration unless Caddy already runs exactly this one, for example after Caddy started empty.
   * Returns whether it loaded.
   */
  ensureLoaded(): Promise<boolean> {
    return this.#serial(async (signal) => {
      const desired = this.configuration();
      const running = await this.#admin.config(signal);
      if (isDeepStrictEqual(running, desired)) return false;
      await this.#admin.load(desired, signal);
      return true;
    });
  }

  /**
   * Loads the routes an app serves from now on and stores them once Caddy runs them. The app must have a private port.
   * An empty list stops its traffic. Invalid routes are refused before anything is loaded. When Caddy refuses the
   * configuration or cannot be reached, the stored routes stay as they were, so neither the background check nor a
   * restart can activate the failed change.
   */
  setRoutes(app: string, routes: readonly Route[]): Promise<void> {
    const wanted = routes.map((route) => ({ path: route.path, upstream: { ...route.upstream } }));
    return this.#serial(async (signal) => {
      const port = this.#store.routing.portOf(app);
      if (port === undefined) throw invalidConfig('The app has no private port.');
      const apps = this.#store.routing.listRoutedApps().filter((entry) => entry.app !== app);
      if (wanted.length > 0) apps.push({ app, port, routes: wanted });
      const candidate = buildCaddyConfig(this.settings, { apps, probes: this.#probeList() });
      await this.#apply(candidate, signal);
      await this.#commit(() => {
        // The app may have been deleted, and its port given away, while Caddy loaded.
        if (this.#store.routing.portOf(app) !== port) {
          throw new GatewayError('GATEWAY_CONFLICT', 'The app changed while its routes loaded.');
        }
        this.#store.routing.setRoutes(app, wanted);
      });
    });
  }

  /**
   * Makes a service of a release reachable on the probe listener before it receives traffic. A release and service
   * that another target already uses are refused, so no probe can reach the wrong container.
   */
  addProbeTarget(target: ProbeTarget): Promise<void> {
    const wanted: ProbeTarget = { ...target, upstream: { ...target.upstream } };
    return this.#serial(async (signal) => {
      const key = probeKey(wanted);
      const existing = this.#probes.get(key);
      if (existing !== undefined) {
        if (sameTarget(existing, wanted)) return;
        throw invalidConfig('Another probe target already uses this release and service.');
      }
      const probes = new Map(this.#probes).set(key, wanted);
      const candidate = buildCaddyConfig(this.settings, {
        apps: this.#store.routing.listRoutedApps(),
        probes: [...probes.values()],
      });
      await this.#apply(candidate, signal);
      this.#probes = probes;
    });
  }

  /**
   * Stops an app's traffic and frees its private port and routes, for an app that is being deleted. The port stays
   * with the app until Caddy has removed its listener, so the next app to get the port can never reach the deleted
   * app's services. When Caddy refuses the change or cannot be reached, the app keeps its port and routes. Returns
   * whether the app had a port.
   */
  releaseApp(app: string): Promise<boolean> {
    return this.#serial(async (signal) => {
      const port = this.#store.routing.portOf(app);
      if (port === undefined) return false;
      const apps = this.#store.routing.listRoutedApps().filter((entry) => entry.app !== app);
      const candidate = buildCaddyConfig(this.settings, { apps, probes: this.#probeList() });
      await this.#apply(candidate, signal);
      await this.#commit(() => {
        this.#store.routing.deleteApp(app);
      });
      return true;
    });
  }

  /** Removes a probe target. A target with the same release and service but another upstream is left alone. */
  removeProbeTarget(target: ProbeTarget): Promise<void> {
    return this.#serial(async (signal) => {
      const key = probeKey(target);
      const existing = this.#probes.get(key);
      if (existing === undefined || !sameTarget(existing, target)) return;
      const probes = new Map(this.#probes);
      probes.delete(key);
      const candidate = buildCaddyConfig(this.settings, {
        apps: this.#store.routing.listRoutedApps(),
        probes: [...probes.values()],
      });
      await this.#apply(candidate, signal);
      this.#probes = probes;
    });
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

  /** Stops checking, cancels requests to Caddy and waits until all of them have ended. */
  async stop(): Promise<void> {
    this.#stopping.abort(new GatewayError('GATEWAY_STOPPED', 'The server is stopping.'));
    await this.#watcher;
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

  #probeList(): ProbeTarget[] {
    return [...this.#probes.values()];
  }

  /**
   * Loads a change that is not committed yet. Caddy applies a load completely or not at all, and a refusal means it
   * kept the running configuration. Any other failure (a connection lost after the request was sent, a timeout, a
   * stop) leaves it unknown whether Caddy runs the change, so the committed configuration is loaded again at once.
   * That load does not use `signal`: a stopping server still puts back what it committed, and `stop` waits for it.
   * If it fails too, the background check or the next start loads the committed configuration.
   */
  async #apply(candidate: CaddyConfig, signal: AbortSignal): Promise<void> {
    try {
      await this.#admin.load(candidate, signal);
    } catch (error) {
      if (!(error instanceof GatewayError && error.code === 'GATEWAY_REJECTED')) {
        await this.#admin.load(this.configuration()).catch(() => {});
      }
      throw error;
    }
  }

  /**
   * Stores a change that Caddy already runs. If storing fails, Caddy gets the stored state back, also while the server
   * stops, or the next check restores it.
   */
  async #commit(change: () => void): Promise<void> {
    try {
      this.#store.transaction(change);
    } catch (error) {
      await this.#admin.load(this.configuration()).catch(() => {});
      throw error;
    }
  }

  #serial<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const signal = this.#stopping.signal;
    const run = this.#queue.then(() => {
      signal.throwIfAborted();
      return work(signal);
    });
    this.#queue = run.catch(() => {});
    return run;
  }
}

function probeKey(target: { release: string; service: string }): string {
  return `${target.release}/${target.service}`;
}

function sameTarget(a: ProbeTarget, b: ProbeTarget): boolean {
  return (
    a.release === b.release &&
    a.service === b.service &&
    a.upstream.host === b.upstream.host &&
    a.upstream.port === b.upstream.port
  );
}
