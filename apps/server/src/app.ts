import { scopeAllows, type Scope } from '@its-hosted/contracts';
import Fastify, { type FastifyInstance } from 'fastify';
import type { z } from 'zod';
import { appRoutes } from './apps/routes.js';
import { AppService, type AppServiceOptions } from './apps/service.js';
import { installAudit, isRead } from './audit.js';
import { buildRoutes } from './builds/routes.js';
import { BuildService, type BuildServiceOptions } from './builds/service.js';
import type { Clock } from './clock.js';
import { ApiError, installErrorHandlers, notFound } from './errors.js';
import type { Gateway } from './gateway/gateway.js';
import { PortAllocator, type PortRange } from './gateway/ports.js';
import { describeError, loggerOptions, SafeLogController, type LogOptions } from './logging.js';
import { OperationRunner } from './operations.js';
import { describeIssue } from './redact.js';
import { operationRoutes } from './routes/operations.js';
import { serverRoutes } from './routes/server.js';
import { sourceRoutes } from './sources/routes.js';
import { SourceService, type SourceServiceOptions } from './sources/service.js';
import type { Store } from './store/store.js';
import type { SystemInfo } from './system.js';
import { TokenService, type AuthContext } from './tokens.js';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Required on every `/v1` route: the scope a token needs to call it. */
    scope?: Scope;
    /** Audit action name, such as `app.deploy`. Defaults to the method and route. */
    action?: string;
    /** Audit target, such as an app name. Defaults to the route pattern. */
    target?: (request: FastifyRequest) => string;
    /** Body schema. Validates the body and tells the audit log which fields are secret. */
    body?: z.ZodType;
  }

  interface FastifyRequest {
    auth: AuthContext | null;
  }
}

export interface ServerContext {
  store: Store;
  clock: Clock;
  tokens: TokenService;
  operations: OperationRunner;
  system: SystemInfo;
  /** Uploaded sources. Absent when the app was built without a sources folder. */
  sources: SourceService | undefined;
  /** The build queue. Absent when the app was built without sources or a builder. */
  builds: BuildService | undefined;
  /** Apps and releases. Absent when the app was built without an engine. */
  apps: AppService | undefined;
  version: string;
  /** When this process started, for the uptime. */
  startedAt: Date;
  /** Private ports of apps. */
  ports: PortAllocator;
  /** The Caddy gateway, or `null` when none is configured. */
  gateway: Gateway | null;
}

/** Adds routes under `/v1`. Each route must declare `config.scope`. */
export type RouteModule = (v1: FastifyInstance, context: ServerContext) => void;

export interface AppOptions {
  store: Store;
  clock: Clock;
  system: SystemInfo;
  version: string;
  /** Turns logging on. Off when omitted. */
  log?: LogOptions;
  /** Extra route modules, added after the built-in ones. */
  routes?: readonly RouteModule[];
  /** Range of private ports. Defaults to 20000-20099. */
  privatePorts?: PortRange;
  /** The gateway. The app stops it when it closes. */
  gateway?: Gateway | null;
  /** Enables `POST /v1/sources`, storing sources in `dir`. `rename` is for tests. */
  sources?: Pick<SourceServiceOptions, 'dir' | 'limits' | 'rename'>;
  /** Enables the build queue and `GET /v1/builds/:id[/log]`. Needs `sources`. */
  builds?: Pick<BuildServiceOptions, 'builder' | 'instanceId' | 'settings'>;
  /** Enables deploys and the routes under `/v1/apps`. Needs `builds` and `gateway`. */
  apps?: Pick<
    AppServiceOptions,
    'engine' | 'gatewayContainer' | 'memoryBudgetMiB' | 'timer' | 'drainMs'
  >;
}

const BUILT_IN_ROUTES: readonly RouteModule[] = [serverRoutes, operationRoutes];

export function buildApp(options: AppOptions): FastifyInstance {
  const app = Fastify({
    logger: loggerOptions(options.log),
    logController: new SafeLogController(),
    exposeHeadRoutes: false,
  }) as unknown as FastifyInstance;
  const context: ServerContext = {
    store: options.store,
    clock: options.clock,
    tokens: new TokenService(options.store, options.clock),
    operations: new OperationRunner(options.store, options.clock, (error, operationId) =>
      app.log.error({ operationId, error: describeError(error) }, 'operation failed'),
    ),
    system: options.system,
    sources:
      options.sources === undefined
        ? undefined
        : new SourceService({
            store: options.store,
            clock: options.clock,
            ...options.sources,
            onUnexpectedError: (error) =>
              app.log.error({ error: describeError(error) }, 'source cleanup failed'),
          }),
    builds: undefined,
    apps: undefined,
    version: options.version,
    startedAt: options.clock.now(),
    ports: new PortAllocator(options.store, options.clock, options.privatePorts),
    gateway: options.gateway ?? null,
  };
  if (options.builds !== undefined) {
    const sourceService = context.sources;
    if (sourceService === undefined) throw new Error('Builds need sources.');
    context.builds = new BuildService({
      store: options.store,
      clock: options.clock,
      system: options.system,
      sourcesDir: sourceService.dir,
      ...options.builds,
      onUnexpectedError: (error) =>
        app.log.error({ error: describeError(error) }, 'build failed unexpectedly'),
    });
  }

  if (options.apps !== undefined) {
    if (context.builds === undefined || context.gateway === null) {
      throw new Error('Apps need builds and a gateway.');
    }
    context.apps = new AppService({
      store: options.store,
      gateway: context.gateway,
      builds: context.builds,
      operations: context.operations,
      ports: context.ports,
      ...options.apps,
      onUnexpectedError: (error, name) =>
        app.log.error({ app: name, error: describeError(error) }, 'app work failed'),
    });
  }

  // Closing the app waits for running work and gateway requests, so the store and the server lock outlive them.
  app.addHook('onClose', async () => {
    await Promise.all([context.operations.stop(), context.gateway?.stop()]);
  });
  const sources = context.sources;
  if (sources !== undefined) {
    app.addHook('onReady', () => sources.start());
    // Before the server waits for open requests, so a slow upload does not hold the shutdown.
    app.addHook('preClose', () => sources.stop());
  }
  const apps = context.apps;
  if (apps !== undefined) {
    // Before the build queue starts: builds of a release that was interrupted must not run.
    app.addHook('onReady', async () => apps.start());
    // All at once, because each may have to wait for Docker or Caddy: together they fit in the time the server has to
    // stop, one after another they may not.
    app.addHook('preClose', async () => {
      await Promise.all([
        apps.stop(),
        context.operations.stop(),
        context.gateway?.stop(),
        context.builds?.stop(),
      ]);
    });
  }
  const builds = context.builds;
  if (builds !== undefined) {
    app.addHook('onReady', () => builds.start());
    // Running builds end before the operations that wait for them and before the store closes.
    app.addHook('preClose', () => builds.stop());
  }

  installErrorHandlers(app);
  app.decorateRequest('auth', null);

  // The only route without a token. It must not reveal versions or state.
  app.get('/healthz', () => ({ status: 'ok' }));

  void app.register(
    async (v1) => {
      requireDeclaredScopes(v1);
      authenticate(v1, context);
      validateBody(v1);
      installAudit(v1, context);
      // Its own handler, so unknown routes also need a token and leave an audit record.
      v1.setNotFoundHandler(notFound);
      const builtIn = [
        ...BUILT_IN_ROUTES,
        ...(sources === undefined ? [] : [sourceRoutes(sources)]),
        ...(builds === undefined ? [] : [buildRoutes(builds)]),
        ...(builds === undefined || apps === undefined ? [] : [appRoutes(apps, builds)]),
      ];
      for (const routes of [...builtIn, ...(options.routes ?? [])]) routes(v1, context);
    },
    { prefix: '/v1' },
  );

  return app;
}

function requireDeclaredScopes(v1: FastifyInstance): void {
  v1.addHook('onRoute', (route) => {
    const scope = (route.config as { scope?: Scope } | undefined)?.scope;
    if (scope === undefined) {
      throw new Error(`Route ${route.method} ${route.url} must declare config.scope.`);
    }
  });
}

function authenticate(v1: FastifyInstance, context: ServerContext): void {
  v1.addHook('onRequest', async (request) => {
    const required = request.routeOptions.config.scope;
    const auth = context.tokens.authenticate(request.headers.authorization);
    if (auth === null) {
      throw new ApiError(
        401,
        'unauthorized',
        'A valid token is required.',
        'Send the header "Authorization: Bearer <token>" with a token that has not been revoked.',
      );
    }
    request.auth = auth;
    // Unknown routes declare no scope: they go on to the 404 answer.
    if (request.is404) return;
    if (required === undefined || !scopeAllows(auth.scope, required)) {
      throw new ApiError(
        403,
        'forbidden',
        `This route needs the ${required ?? 'unknown'} scope.`,
        'Ask the server admin for a token with that scope.',
      );
    }
    // Other requests are marked together with their audit record.
    if (isRead(request.method)) context.tokens.markUsed(auth);
  });
}

function validateBody(v1: FastifyInstance): void {
  v1.addHook('preValidation', async (request) => {
    const schema = request.routeOptions.config.body;
    if (schema === undefined) return;
    const parsed = schema.safeParse(request.body ?? {}, { reportInput: false });
    if (!parsed.success) {
      const details = parsed.error.issues.map((issue) => describeIssue(schema, issue)).join('; ');
      throw new ApiError(400, 'invalid_request', 'The request body is not valid.', details);
    }
    request.body = parsed.data;
  });
}
