import {
  DEFAULT_LOG_LINES,
  EPHEMERAL_DATA_NOTICE,
  FAILURE_LINES,
  type AppLogs,
  type AppStatus,
  type AppSummary,
  type Build,
  type Manifest,
  type Operation,
  type Release,
  type ReleaseFailedResult,
  type ReleaseResult,
  type ServiceStatus,
} from '@its-hosted/contracts';
import { isIP } from 'node:net';
import { BuildError } from '../builds/builder.js';
import { BuildsStoppingError, type BuildService } from '../builds/service.js';
import type { Timer } from '../clock.js';
import type { ContainerEngine, GatewayContainer } from '../engine/engine.js';
import { EngineError, isEngineError } from '../engine/errors.js';
import { ApiError } from '../errors.js';
import type { Route, Upstream } from '../gateway/config.js';
import type { Gateway, ReleaseActivation } from '../gateway/gateway.js';
import type { PortAllocator } from '../gateway/ports.js';
import type { ProbeResult, RunningCheck } from '../gateway/probe.js';
import { OperationFailedError, type OperationRunner, type OperationWork } from '../operations.js';
import type { AppRecord, ReleaseRecord, ServiceConfig } from '../store/apps.js';
import type { Store } from '../store/store.js';
import { DELETE_KIND } from './deletion.js';
import {
  engineCode,
  explainError,
  isTransient,
  ReleaseBuildError,
  ReleaseError,
  type Explanation,
} from './failure.js';
import { recentOutput } from './output.js';
import { planServices, totalMemoryMiB } from './plan.js';
import { ReleaseRuntime } from './runtime.js';

/** Successful releases whose images and configuration are kept, the live one included. */
export const RELEASES_KEPT = 5;
/** Failed releases that are remembered, so their reason and build logs can still be read. */
export const FAILURES_KEPT = 5;

/** How long the previous release keeps running after the switch, for the requests it is still answering. */
export const DEFAULT_DRAIN_MS = 10_000;
/** How often the server looks for deletions requested with the admin CLI. */
export const DELETION_POLL_MS = 1_000;
/** How long the server waits before it tries again to recover an app after Docker or the gateway failed. */
export const RECOVERY_RETRY_MS = 30_000;

const INTERRUPTED_REASON = 'The server stopped before the release was live.';
const LEFTOVERS_NOTICE =
  'Some containers, networks or images of replaced releases are still there. The server tries again to remove them.';

/** Called with errors of work nobody waits for. Log only `describeError(error)`. App names are checked names. */
export type AppErrorHandler = (error: unknown, app: string | null) => void;

export interface AppServiceOptions {
  store: Store;
  timer: Timer;
  engine: ContainerEngine;
  gateway: Gateway;
  /** Caddy's container, which leaves the networks of removed releases. */
  gatewayContainer: GatewayContainer;
  builds: BuildService;
  operations: OperationRunner;
  ports: PortAllocator;
  /** The most memory the containers of all apps may use together. */
  memoryBudgetMiB: number;
  drainMs?: number;
  onUnexpectedError?: AppErrorHandler;
}

/**
 * Apps and their releases. A release is built, started next to the current one, probed through the gateway and only
 * then given the traffic, so a bad release never replaces a good one.
 *
 * `deploy`, `rollback`, `start` and `stop` are synchronous so a route can call them inside `reply.audited`: they check
 * everything the store can tell, reserve memory and start an operation. An app has at most one operation at a time,
 * and the store decides it, so the admin CLI in its own process is covered too. In this process, everything that
 * touches an app's containers, recovery included, also runs one at a time.
 *
 * A stop of the server cancels operations without cleaning up. The next start does, exactly as after a crash.
 */
export class AppService {
  readonly #store: Store;
  readonly #timer: Timer;
  readonly #engine: ContainerEngine;
  readonly #gateway: Gateway;
  readonly #builds: BuildService;
  readonly #operations: OperationRunner;
  readonly #ports: PortAllocator;
  readonly #runtime: ReleaseRuntime;
  readonly #memoryBudgetMiB: number;
  readonly #drainMs: number;
  readonly #onUnexpectedError: AppErrorHandler;
  readonly #stopping = new AbortController();
  /** The last work on each app's containers that is running or waiting. */
  readonly #queues = new Map<string, Promise<void>>();
  /** Apps to compare with Docker: all of them at start, later those whose clean-up failed. */
  readonly #unsettled = new Set<string>();
  readonly #recovering = new Set<Promise<void>>();
  #watcher: Promise<void> | undefined;

  constructor(options: AppServiceOptions) {
    this.#store = options.store;
    this.#timer = options.timer;
    this.#engine = options.engine;
    this.#gateway = options.gateway;
    this.#builds = options.builds;
    this.#operations = options.operations;
    this.#ports = options.ports;
    this.#runtime = new ReleaseRuntime(options.engine, options.gatewayContainer, options.store);
    this.#memoryBudgetMiB = options.memoryBudgetMiB;
    this.#drainMs = options.drainMs ?? DEFAULT_DRAIN_MS;
    this.#onUnexpectedError = options.onUnexpectedError ?? (() => {});
  }

  /**
   * Fails the releases the previous process left unfinished and drops their queued builds: call it before the build
   * queue starts. Then compares every app with Docker in the background, and looks for deletions requested with the
   * admin CLI until `stop`.
   */
  start(): void {
    if (this.#watcher !== undefined) throw new Error('The apps are already started.');
    this.#store.transaction(() => {
      for (const release of this.#store.apps.unfinished()) {
        for (const id of this.#store.builds.idsOfRelease(release.app, release.name)) {
          this.#builds.cancel(id);
        }
        const failure = {
          service: null,
          reason: INTERRUPTED_REASON,
          lines: [],
          untrusted: true as const,
        };
        this.#store.apps.fail(
          release.id,
          { code: 'interrupted', message: INTERRUPTED_REASON, failure },
          this.#now(),
        );
      }
    });
    for (const app of this.#store.apps.list()) this.#unsettled.add(app.name);
    this.#watcher = this.#watch();
  }

  /** Refuses new operations, cancels the background work and waits until it has ended. Operations end on their own. */
  async stop(): Promise<void> {
    this.#stopping.abort(new Error('The server is stopping.'));
    await this.#watcher;
    await Promise.all(this.#recovering);
  }

  list(): AppSummary[] {
    return this.#store.apps.list().map((app) => this.#summary(app));
  }

  async status(name: string): Promise<AppStatus> {
    const app = this.#existing(name);
    const live = this.#store.apps.live(name);
    const services =
      live === undefined
        ? []
        : await Promise.all(live.services.map((service) => this.#serviceStatus(live, service)));
    const active = this.#store.operations.activeForApp(name);
    return {
      ...this.#summary(app),
      services,
      releases: this.#store.apps.releases(name).map(toRelease),
      operation: active === undefined ? null : { id: active.id, kind: active.kind },
      notices: [EPHEMERAL_DATA_NOTICE],
    };
  }

  /** The recent output of the current release, for each service or for one of them. */
  async logs(name: string, options: { lines?: number; service?: string } = {}): Promise<AppLogs> {
    this.#existing(name);
    const limit = options.lines ?? DEFAULT_LOG_LINES;
    const live = this.#store.apps.live(name);
    if (live === undefined) {
      throw new ApiError(
        409,
        'conflict',
        'The app has no current release, so it has no logs.',
        'The status of the app shows why its last release failed.',
      );
    }
    const wanted = live.services.filter(
      (service) => options.service === undefined || service.name === options.service,
    );
    if (wanted.length === 0) {
      throw new ApiError(404, 'not_found', 'The app has no service with this name.');
    }
    const signal = this.#stopping.signal;
    const services = await Promise.all(
      wanted.map(async (service) => {
        const id = live.containers.get(service.name);
        const text = id === undefined ? '' : await this.#output(id, limit, signal);
        return { service: service.name, ...recentOutput(text, limit) };
      }),
    ).catch((error: unknown) => {
      if (error instanceof EngineError) {
        throw new ApiError(502, engineCode(error), error.message, error.hint);
      }
      throw error;
    });
    return { app: name, release: live.name, untrusted: true, services };
  }

  /** Creates a release from an uploaded source and starts its deploy. The app is created by its first deploy. */
  deploy(input: {
    app: string;
    sourceId: string;
    /** The manifest of the source, from `BuildService.readManifest`. */
    manifest: Manifest;
    createdBy: string | null;
  }): Operation {
    const { app, sourceId, manifest, createdBy } = input;
    if (manifest.name !== app) {
      throw new ApiError(
        400,
        'invalid_manifest',
        'The manifest of the source names another app.',
        'Use the name in its-hosted.yaml.',
      );
    }
    const services = planServices(manifest, this.#engine);
    return this.#store.transaction(() => {
      this.#assertFree(app);
      if (this.#store.apps.get(app) === undefined) this.#store.apps.insert(app, this.#now());
      this.#ports.assign(app);
      const release = this.#store.apps.insertRelease({
        app,
        state: 'building',
        sourceId,
        rollbackOf: null,
        services,
        images: new Map(),
        createdBy,
        createdAt: this.#now(),
      });
      this.#reserve(release);
      const builds = services.map((service) => {
        try {
          return this.#builds.enqueue({
            manifest,
            service: service.name,
            release: release.name,
            sourceId,
            createdBy,
          });
        } catch (error) {
          throw toBuildApiError(error);
        }
      });
      return this.#begin('app.deploy', app, createdBy, (signal) =>
        this.#release(release, signal, () => this.#build(release, builds, signal)),
      );
    });
  }

  /**
   * Starts a new release with the images and configuration of a kept one, through the same health gate. Without a
   * target, the last successful release before the current one.
   */
  rollback(input: {
    app: string;
    release: string | undefined;
    createdBy: string | null;
  }): Operation {
    const { app, createdBy } = input;
    return this.#store.transaction(() => {
      this.#existing(app);
      this.#assertFree(app);
      if (input.release !== undefined && this.#store.apps.live(app)?.name === input.release) {
        throw new ApiError(409, 'conflict', 'This release is already the current one.');
      }
      const kept = this.#rollbackTargets(app);
      const target =
        input.release === undefined
          ? kept[0]
          : kept.find((release) => release.name === input.release);
      if (target === undefined) throw unavailable(kept);
      const release = this.#store.apps.insertRelease({
        app,
        state: 'starting',
        sourceId: target.sourceId,
        rollbackOf: target.id,
        services: target.services,
        images: target.images,
        createdBy,
        createdAt: this.#now(),
      });
      this.#reserve(release);
      return this.#begin('app.rollback', app, createdBy, (signal) =>
        this.#release(release, signal, () => this.#checkImages(release, target, signal)),
      );
    });
  }

  /** Takes the traffic from an app and stops its containers. It stays stopped, also after a restart of the server. */
  stopApp(app: string, createdBy: string | null): Operation {
    return this.#store.transaction(() => {
      const live = this.#current(app);
      return this.#begin('app.stop', app, createdBy, async (signal) => {
        try {
          await this.#gateway.setRoutes(app, [], () =>
            this.#store.apps.setState(app, 'stopped', this.#now()),
          );
          await this.#runtime.halt(this.#store.apps.release(live.id), signal);
          return { app, release: live.name };
        } catch (error) {
          signal.throwIfAborted();
          if (this.#store.apps.get(app)?.state === 'stopped') this.#unsettled.add(app);
          throw this.#failed(error, live);
        }
      });
    });
  }

  /** Starts the current release of a stopped app and gives it the traffic once it passed its probes. */
  startApp(app: string, createdBy: string | null): Operation {
    return this.#store.transaction(() => {
      const live = this.#current(app);
      if (live.reservedMiB === 0) this.#reserve(live);
      return this.#begin('app.start', app, createdBy, (signal) => this.#start(live, signal));
    });
  }

  // Operations ---------------------------------------------------------------------------------------------------------

  /** Stores and starts an operation. Its work waits for the recovery of the app, if that is still running. */
  #begin(kind: string, app: string, createdBy: string | null, work: OperationWork): Operation {
    if (this.#stopping.signal.aborted) throw serverStopping();
    return this.#operations.start({ kind, target: app, createdBy }, (signal) =>
      this.#exclusive(app, async () => {
        signal.throwIfAborted();
        return work(signal);
      }),
    ).operation;
  }

  /**
   * Takes an unfinished release to `live`: `prepare` leaves it in `starting` with its images, then it is started next
   * to the current one, probed and switched to. On any failure the release is removed and the current one keeps
   * serving.
   */
  async #release(
    release: ReleaseRecord,
    signal: AbortSignal,
    prepare: () => Promise<void>,
  ): Promise<ReleaseResult> {
    const { id, app } = release;
    // Before the switch: whether another release is answering requests now.
    const wasServing = this.#store.apps.get(app)?.state === 'running';
    try {
      await this.#clean(app, signal);
      await prepare();
      const created = await this.#runtime.create(this.#store.apps.release(id), signal);
      await this.#runtime.start(created, signal);
      this.#store.apps.advance(id, 'starting', 'probing', this.#now());
      await this.#activate(created, signal, {
        onPassed: () => this.#store.apps.advance(id, 'probing', 'switching', this.#now()),
        onCommit: () => this.#store.apps.promote(id, this.#now()),
      });
    } catch (error) {
      // The next start of the server fails this release and removes what it left.
      signal.throwIfAborted();
      const explained = await this.#explain(error, id, signal);
      this.#store.apps.fail(id, explained, this.#now());
      await this.#clean(app, signal);
      throw toOperationError(explained, release);
    }
    // The release is live. Nothing after this can fail the operation, not even a stop of the server.
    if (wasServing) await this.#timer.sleep(this.#drainMs, signal).catch(() => {});
    const clean = await this.#clean(app, signal);
    return this.#result(release, clean ? [] : [LEFTOVERS_NOTICE]);
  }

  /** Waits for the builds of a release and records the images. When one fails, the others are cancelled first. */
  async #build(
    release: ReleaseRecord,
    builds: readonly Build[],
    signal: AbortSignal,
  ): Promise<void> {
    const cancelAll = (): void => builds.forEach((build) => void this.#builds.cancel(build.id));
    let ended: Build[];
    try {
      ended = await Promise.all(
        builds.map(async ({ id }) => {
          const build = await this.#builds.wait(id, signal);
          if (build.status !== 'succeeded') cancelAll();
          return build;
        }),
      );
    } catch (error) {
      cancelAll();
      throw error;
    }
    const failed =
      ended.find((build) => build.status === 'failed') ??
      ended.find((build) => build.status !== 'succeeded');
    if (failed !== undefined) throw new ReleaseBuildError(failed);

    // The tag ends in 128 random bits of the build, so it names this build's image only. From here on, the id Docker
    // gives that image is used, which nobody can point at another image.
    const present = await this.#runtime.images(release.app, signal);
    const images = new Map(
      ended.map((build) => {
        const image = present.find(({ tags }) => tags.includes(build.image));
        if (image === undefined) {
          throw new ReleaseError(
            'engine_failed',
            build.service,
            'The image was built, but Docker does not have it.',
          );
        }
        return [build.service, image.id] as const;
      }),
    );
    this.#store.transaction(() => {
      this.#store.apps.setImages(release.id, images);
      this.#store.apps.advance(release.id, 'building', 'starting', this.#now());
    });
  }

  /** A kept release whose images somebody removed from Docker cannot be used again. */
  async #checkImages(
    release: ReleaseRecord,
    target: ReleaseRecord,
    signal: AbortSignal,
  ): Promise<void> {
    const present = new Set(
      (await this.#runtime.images(release.app, signal)).map((image) => image.id),
    );
    const usable = (kept: ReleaseRecord): boolean =>
      [...kept.images.values()].every((id) => present.has(id));
    if (!usable(target)) throw unavailable(this.#rollbackTargets(release.app).filter(usable));
  }

  async #start(live: ReleaseRecord, signal: AbortSignal): Promise<ReleaseResult> {
    const { id, app } = live;
    const wasRunning = this.#store.apps.get(app)?.state === 'running';
    try {
      await this.#clean(app, signal);
      const release = await this.#runtime.ensure(this.#store.apps.release(id), signal);
      await this.#activate(release, signal, {
        onCommit: () => this.#store.apps.setState(app, 'running', this.#now()),
      });
      return this.#result(live, []);
    } catch (error) {
      // The next start of the server stops the containers of an app that is still stopped.
      signal.throwIfAborted();
      const explained = await this.#explain(error, id, signal);
      if (!wasRunning) {
        try {
          await this.#runtime.halt(this.#store.apps.release(id), signal);
        } catch (haltError) {
          this.#unsettle(app, haltError, signal);
        }
      }
      throw toOperationError(explained, live);
    }
  }

  /**
   * Deletes an app: first its traffic and port, then its containers, networks and images, and last its records. Once
   * the traffic is gone the deletion only goes forward: when it stops halfway, the server finishes it later. When the
   * gateway does not take the traffic away, nothing is deleted.
   */
  async #delete(app: string, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const record = this.#existing(app);
    if (record.state !== 'deleting') {
      const mark = (): void => this.#store.apps.setState(app, 'deleting', this.#now());
      if (!(await this.#gateway.releaseApp(app, mark))) mark();
    }
    await this.#runtime.clean(
      app,
      { live: undefined, images: new Set(), building: undefined, graceful: new Set() },
      signal,
    );
    this.#store.transaction(() => {
      for (const release of this.#store.apps.releases(app)) {
        this.#builds.removeRelease(app, release.name);
      }
      this.#store.apps.delete(app);
      this.#store.audit.append({
        time: this.#now(),
        source: 'cli',
        tokenName: null,
        action: DELETE_KIND,
        target: app,
        outcome: 'succeeded',
        status: null,
        input: null,
      });
    });
  }

  // Background work ----------------------------------------------------------------------------------------------------

  async #watch(): Promise<void> {
    const signal = this.#stopping.signal;
    let recoverAt = 0;
    while (!signal.aborted) {
      try {
        this.#adoptDeletions();
      } catch (error) {
        this.#onUnexpectedError(error, null);
      }
      const now = this.#timer.now().getTime();
      if (now >= recoverAt) {
        recoverAt = now + RECOVERY_RETRY_MS;
        this.#recoverUnsettled();
      }
      try {
        await this.#timer.sleep(DELETION_POLL_MS, signal);
      } catch {
        return;
      }
    }
  }

  /** The admin CLI runs in its own process and only stores the operation. This process does the work. */
  #adoptDeletions(): void {
    for (const { id, target } of this.#store.operations.listQueued(DELETE_KIND)) {
      void this.#operations.adopt(id, (signal) =>
        this.#exclusive(target, async () => {
          try {
            await this.#delete(target, signal);
            return { app: target };
          } catch (error) {
            signal.throwIfAborted();
            const explained = explainError(error);
            if (!explained.expected) this.#onUnexpectedError(error, target);
            const begun = this.#store.apps.get(target)?.state === 'deleting';
            if (begun) this.#unsettled.add(target);
            throw new ApiError(
              500,
              explained.code,
              begun
                ? `The app gets no traffic any more, but it was not removed completely. The server tries again. ${explained.message}`
                : `Nothing was deleted. ${explained.message}`,
            );
          }
        }),
      );
    }
  }

  #recoverUnsettled(): void {
    for (const app of [...this.#unsettled]) {
      this.#unsettled.delete(app);
      void this.#exclusive(app, () => {
        // Only a recovery that has begun holds a stop. One behind an operation may wait long, and then does nothing.
        const recovery = this.#recover(app).catch((error: unknown) => {
          if (this.#stopping.signal.aborted) return;
          this.#onUnexpectedError(error, app);
          if (isTransient(error)) this.#unsettled.add(app);
        });
        this.#recovering.add(recovery);
        return recovery.finally(() => this.#recovering.delete(recovery));
      });
    }
  }

  /** Makes Docker match the stored state of an app: after a start of the server, or when a clean-up failed. */
  async #recover(app: string): Promise<void> {
    const signal = this.#stopping.signal;
    signal.throwIfAborted();
    const record = this.#store.apps.get(app);
    if (record === undefined) return;
    if (record.state === 'deleting') return this.#delete(app, signal);
    await this.#clean(app, signal);
    signal.throwIfAborted();
    const live = this.#store.apps.live(app);
    if (live === undefined) return;
    if (record.state === 'stopped') return this.#runtime.halt(live, signal);
    const release = await this.#runtime.ensure(live, signal);
    if (!this.#isRouted(release)) await this.#activate(release, signal, {});
  }

  /**
   * Whether the stored routes of an app lead to its current release. They do not after the release was created again on
   * a new network, until it passed a new check: a crash or a service that is not ready yet can come in between.
   */
  #isRouted(release: ReleaseRecord): boolean {
    const stored = this.#store.routing.listRoutedApps().find(({ app }) => app === release.app);
    const routed = release.services.filter((service) => service.route !== null);
    return (
      (stored?.routes.length ?? 0) === routed.length &&
      (stored?.routes ?? []).every(
        ({ upstream }) =>
          upstream.release === release.name && upstream.network === release.networkId,
      )
    );
  }

  // Parts --------------------------------------------------------------------------------------------------------------

  /** Probes every service of a started release and gives it the traffic of its app. */
  async #activate(
    release: ReleaseRecord,
    signal: AbortSignal,
    hooks: Pick<ReleaseActivation, 'onPassed' | 'onCommit'>,
  ): Promise<void> {
    const { networkId } = release;
    if (networkId === null) throw new Error('The release has no network.');
    const routes: Route[] = [];
    const internal: Upstream[] = [];
    const health: [string, string][] = [];
    const running: RunningCheck[] = [];
    for (const { name, port, route, health: path } of release.services) {
      if (port !== null && path !== null) health.push([name, path]);
      if (port !== null && route !== null) {
        const upstream = { release: release.name, service: name, port, network: networkId };
        routes.push({ path: route, upstream });
      } else if (port !== null && path !== null) {
        internal.push({ release: release.name, service: name, port, network: networkId });
      } else {
        // Without a route or a health path, a port may speak anything: HTTP would say nothing about it.
        running.push({
          service: name,
          inspect: (inspecting) => this.#runtime.inspect(containerId(release, name), inspecting),
        });
      }
    }
    const { activated, results } = await this.#gateway.activate(
      release.app,
      { routes, internal, health: Object.fromEntries(health), running, ...hooks },
      signal,
    );
    if (activated) return;
    const failed = results.find((result) => !result.healthy);
    if (failed === undefined || failed.healthy) throw new Error('No check of the release failed.');
    throw new ReleaseError(
      'unhealthy',
      failed.service,
      failed.message + (await this.#containerNote(release, failed, signal)),
    );
  }

  /** What Docker knows about the container behind a failed HTTP probe, which only saw that nothing answered. */
  async #containerNote(
    release: ReleaseRecord,
    failed: Extract<ProbeResult, { healthy: false }>,
    signal: AbortSignal,
  ): Promise<string> {
    try {
      const details = await this.#runtime.inspect(containerId(release, failed.service), signal);
      if (details.oomKilled) {
        return ` The service was stopped for using more than its ${details.resources.memoryMiB} MiB of memory.`;
      }
      if (details.state === 'running' || failed.last.kind === 'stopped') return '';
      const code = details.exitCode === null ? '' : `, exit code ${details.exitCode}`;
      return ` Its container is not running (${details.state}${code}).`;
    } catch {
      return '';
    }
  }

  /** Removes the leftovers of an app. It never rejects: what is left is tried again later. */
  async #clean(app: string, signal: AbortSignal): Promise<boolean> {
    try {
      const { live, kept, building } = this.#store.transaction(() => this.#retain(app));
      // Nobody can go back to a failed release, so its images go. A kept release may share them after a rollback.
      const usable = kept.filter((release) => release.state !== 'failed');
      await this.#runtime.clean(
        app,
        {
          live,
          images: new Set(usable.flatMap((release) => [...release.images.values()])),
          building: building?.name,
          graceful: new Set(kept.filter((r) => r.state === 'retired').map((r) => r.name)),
        },
        signal,
      );
      // Their containers are gone, so their memory is free.
      this.#store.transaction(() => {
        for (const release of kept) {
          if (release.state === 'retired' || release.state === 'failed') {
            this.#store.apps.setReserved(release.id, 0);
          }
        }
      });
      return true;
    } catch (error) {
      this.#unsettle(app, error, signal);
      return false;
    }
  }

  /**
   * Forgets the releases of an app past the limits, with their builds. Their images then belong to no release, so the
   * clean-up removes them, also when the server stops in between. A release that still counts memory is kept until its
   * containers are gone.
   */
  #retain(app: string): {
    live: ReleaseRecord | undefined;
    kept: ReleaseRecord[];
    building: ReleaseRecord | undefined;
  } {
    const kept: ReleaseRecord[] = [];
    let successful = 0;
    let failed = 0;
    for (const release of this.#store.apps.releases(app)) {
      const { state } = release;
      const surplus =
        state === 'failed'
          ? ++failed > FAILURES_KEPT
          : (state === 'live' || state === 'retired') && ++successful > RELEASES_KEPT;
      const removable =
        surplus &&
        state !== 'live' &&
        release.reservedMiB === 0 &&
        this.#store.builds.unfinishedInRelease(app, release.name) === 0;
      if (!removable) {
        kept.push(release);
        continue;
      }
      this.#builds.removeRelease(app, release.name);
      this.#store.apps.deleteRelease(release.id);
    }
    return {
      live: kept.find((release) => release.state === 'live'),
      kept,
      building: kept.find((release) => release.state === 'building'),
    };
  }

  /** Reports work that failed and nobody waits for, and has the server try it again. */
  #unsettle(app: string, error: unknown, signal: AbortSignal): void {
    if (signal.aborted) return;
    this.#onUnexpectedError(error, app);
    this.#unsettled.add(app);
  }

  /** What the client may see of an error, with the last lines of the service that failed. */
  async #explain(error: unknown, releaseId: number, signal: AbortSignal): Promise<Explanation> {
    const explained = explainError(error);
    const { failure } = explained;
    const { app, containers } = this.#store.apps.release(releaseId);
    if (!explained.expected) this.#onUnexpectedError(error, app);
    if (error instanceof ReleaseBuildError || failure.service === null) return explained;
    const id = containers.get(failure.service);
    if (id === undefined) return explained;
    try {
      const text = await this.#output(id, FAILURE_LINES, signal);
      failure.lines = recentOutput(text, FAILURE_LINES).lines;
    } catch (logError) {
      // The failure matters more than its log.
      if (!signal.aborted) this.#onUnexpectedError(logError, app);
    }
    return explained;
  }

  #failed(error: unknown, release: ReleaseRecord): OperationFailedError {
    const explained = explainError(error);
    if (!explained.expected) this.#onUnexpectedError(error, release.app);
    return toOperationError(explained, release);
  }

  async #output(id: string, lines: number, signal: AbortSignal): Promise<string> {
    try {
      return await this.#runtime.output(id, lines, signal);
    } catch (error) {
      if (isEngineError(error, 'not_found')) return '';
      throw error;
    }
  }

  /** Counts the memory of a release against the budget, which every container that may be running shares. */
  #reserve(release: ReleaseRecord): void {
    const needed = totalMemoryMiB(release.services);
    const free = Math.max(0, this.#memoryBudgetMiB - this.#store.apps.reservedMiB());
    if (needed > free) {
      throw new ApiError(
        409,
        'insufficient_memory',
        `The release needs ${needed} MiB of memory, and ${free} MiB of the ${this.#memoryBudgetMiB} MiB for apps are free.`,
        'During a deploy the old and the new release run together. Lower resources.memoryMiB, stop an app you do not need, or ask the server admin to raise ITS_HOSTED_APPS_MEMORY_MIB.',
      );
    }
    this.#store.apps.setReserved(release.id, needed);
  }

  #existing(name: string): AppRecord {
    const app = this.#store.apps.get(name);
    if (app === undefined) throw new ApiError(404, 'not_found', 'There is no app with this name.');
    return app;
  }

  /** The current release of an app that no operation is changing. */
  #current(app: string): ReleaseRecord {
    this.#existing(app);
    this.#assertFree(app);
    const live = this.#store.apps.live(app);
    if (live === undefined) {
      throw new ApiError(
        409,
        'conflict',
        'No release of the app has been healthy yet.',
        'Deploy it first.',
      );
    }
    return live;
  }

  #assertFree(app: string): void {
    if (this.#stopping.signal.aborted) throw serverStopping();
    const active = this.#store.operations.activeForApp(app);
    if (active !== undefined) {
      throw new ApiError(
        409,
        'app_busy',
        `Operation ${active.id} is changing this app.`,
        'Wait until that operation has ended and try again.',
        active.id,
      );
    }
    if (this.#store.apps.get(app)?.state === 'deleting') {
      throw new ApiError(409, 'conflict', 'The app is being deleted.');
    }
  }

  /** Releases a rollback can use, newest first: every kept one before the current one. */
  #rollbackTargets(app: string): ReleaseRecord[] {
    return this.#store.apps.releases(app).filter((release) => release.state === 'retired');
  }

  #summary(app: AppRecord): AppSummary {
    const live = this.#store.apps.live(app.name);
    const deployed = app.state === 'deleting' || live !== undefined;
    return {
      name: app.name,
      state: deployed ? app.state : 'not_deployed',
      address: live === undefined ? null : this.#address(live),
      release: live?.name ?? null,
    };
  }

  #address(release: ReleaseRecord): string | null {
    const port = this.#ports.portOf(release.app);
    if (port === undefined || release.services.every((service) => service.route === null)) {
      return null;
    }
    const host = this.#gateway.settings.privateBind;
    return `http://${isIP(host) === 6 ? `[${host}]` : host}:${port}/`;
  }

  #result(release: ReleaseRecord, notices: readonly string[]): ReleaseResult {
    return {
      app: release.app,
      release: release.name,
      address: this.#address(release),
      notices: [EPHEMERAL_DATA_NOTICE, ...notices],
    };
  }

  async #serviceStatus(release: ReleaseRecord, service: ServiceConfig): Promise<ServiceStatus> {
    const status: ServiceStatus = {
      name: service.name,
      route: service.route,
      port: service.port,
      state: 'missing',
      exitCode: null,
      oomKilled: false,
      restartCount: 0,
      resources: service.resources,
    };
    const id = release.containers.get(service.name);
    if (id === undefined) return status;
    try {
      const details = await this.#runtime.inspect(id, this.#stopping.signal);
      const { state, exitCode, oomKilled, restartCount } = details;
      return { ...status, state, exitCode, oomKilled, restartCount };
    } catch (error) {
      return isEngineError(error, 'not_found') ? status : { ...status, state: 'unknown' };
    }
  }

  /** Runs work on an app's containers after the earlier work on them has ended. */
  #exclusive<T>(app: string, work: () => Promise<T>): Promise<T> {
    const run = (this.#queues.get(app) ?? Promise.resolve()).then(work);
    const ended = run.then(
      () => {},
      () => {},
    );
    this.#queues.set(app, ended);
    void ended.then(() => {
      if (this.#queues.get(app) === ended) this.#queues.delete(app);
    });
    return run;
  }

  #now(): string {
    return this.#timer.now().toISOString();
  }
}

function containerId(release: ReleaseRecord, service: string): string {
  const id = release.containers.get(service);
  if (id === undefined) throw new Error('The release has a service without a container.');
  return id;
}

function toRelease(record: ReleaseRecord): Release {
  const release: Release = {
    name: record.name,
    state: record.state,
    createdAt: record.createdAt,
  };
  if (record.rollbackOf !== null) release.rollbackOf = record.rollbackOf;
  if (record.errorCode !== null) {
    release.error = { code: record.errorCode, message: record.errorMessage ?? '' };
  }
  if (record.failure !== null) release.failure = record.failure;
  return release;
}

function toOperationError(explained: Explanation, release: ReleaseRecord): OperationFailedError {
  const result: ReleaseFailedResult = {
    app: release.app,
    release: release.name,
    failure: explained.failure,
  };
  return new OperationFailedError(explained.code, explained.message, result);
}

function serverStopping(): ApiError {
  return new ApiError(503, 'interrupted', 'The server is stopping. Try again once it is back.');
}

/** The names of kept releases were made by the server. The one that was asked for is not repeated. */
function unavailable(kept: readonly ReleaseRecord[]): ApiError {
  const names = kept.map((release) => release.name);
  return new ApiError(
    409,
    'release_unavailable',
    names.length === 0
      ? 'The release is not kept, and the app has no other release to go back to.'
      : `The release is not kept. Available releases: ${names.join(', ')}.`,
  );
}

/** Errors of reading a source and of queueing its builds, as answers to the request. */
export function toBuildApiError(error: unknown): unknown {
  if (error instanceof BuildError) {
    return new ApiError(error.code === 'not_found' ? 404 : 400, error.code, error.message);
  }
  if (error instanceof BuildsStoppingError) return serverStopping();
  return error;
}
