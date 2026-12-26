import { scopeAllows, type Scope } from '@its-hosted/contracts';
import Fastify, {
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyRequest,
  type FastifyServerOptions,
} from 'fastify';
import type { z } from 'zod';
import type { Clock } from './clock.js';
import { ApiError, installErrorHandlers } from './errors.js';
import { OperationRunner } from './operations.js';
import { redact } from './redact.js';
import { operationRoutes } from './routes/operations.js';
import { serverRoutes } from './routes/server.js';
import type { AuditOutcome } from './store/audit.js';
import type { Store } from './store/store.js';
import type { SystemInfo } from './system.js';
import { TokenService, type AuthContext } from './tokens.js';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Required on every `/v1` route: the scope a token needs to call it. */
    scope?: Scope;
    /** Audit action name, such as `app.deploy`. Defaults to the method and route. */
    action?: string;
    /** Audit target, such as an app name. Defaults to the request path. */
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
  version: string;
  /** When this process started, for the uptime. */
  startedAt: Date;
}

/** Adds routes under `/v1`. Each route must declare `config.scope`. */
export type RouteModule = (v1: FastifyInstance, context: ServerContext) => void;

export interface AppOptions {
  store: Store;
  clock: Clock;
  system: SystemInfo;
  version: string;
  logger?: FastifyServerOptions['logger'];
  /** Extra route modules, added after the built-in ones. */
  routes?: readonly RouteModule[];
}

const BUILT_IN_ROUTES: readonly RouteModule[] = [serverRoutes, operationRoutes];

export function buildApp(options: AppOptions): FastifyInstance {
  const app = Fastify({
    logger: options.logger ?? false,
    exposeHeadRoutes: false,
  }) as unknown as FastifyInstance;
  const context: ServerContext = {
    store: options.store,
    clock: options.clock,
    tokens: new TokenService(options.store, options.clock),
    operations: new OperationRunner(options.store, options.clock, (error) =>
      app.log.error({ err: error }, 'operation failed'),
    ),
    system: options.system,
    version: options.version,
    startedAt: options.clock.now(),
  };

  installErrorHandlers(app);
  app.decorateRequest('auth', null);

  // The only route without a token. It must not reveal versions or state.
  app.get('/healthz', () => ({ status: 'ok' }));

  void app.register(
    async (v1) => {
      requireDeclaredScopes(v1);
      authenticate(v1, context);
      validateBody(v1);
      audit(v1, context);
      for (const routes of [...BUILT_IN_ROUTES, ...(options.routes ?? [])]) routes(v1, context);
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
    if (required === undefined || !scopeAllows(auth.scope, required)) {
      throw new ApiError(
        403,
        'forbidden',
        `This route needs the ${required ?? 'unknown'} scope.`,
        'Ask the server admin for a token with that scope.',
      );
    }
  });
}

function validateBody(v1: FastifyInstance): void {
  v1.addHook('preValidation', async (request) => {
    const schema = request.routeOptions.config.body;
    if (schema === undefined) return;
    const parsed = schema.safeParse(request.body ?? {}, { reportInput: false });
    if (!parsed.success) {
      const details = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`)
        .join('; ');
      throw new ApiError(400, 'invalid_request', 'The request body is not valid.', details);
    }
    request.body = parsed.data;
  });
}

function outcomeFor(status: number): AuditOutcome {
  if (status === 401 || status === 403) return 'denied';
  if (status === 202) return 'accepted';
  return status < 400 ? 'succeeded' : 'failed';
}

/** Records every state-changing request, refused ones included. */
function audit(v1: FastifyInstance, context: ServerContext): void {
  v1.addHook('onResponse', async (request, reply) => {
    if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS') {
      return;
    }
    const config = request.routeOptions.config;
    try {
      const schema = config.body;
      context.store.audit.append({
        time: context.clock.now().toISOString(),
        source: 'api',
        tokenName: request.auth?.tokenName ?? null,
        action: config.action ?? `${request.method} ${request.routeOptions.url ?? ''}`,
        target: targetOf(request),
        outcome: outcomeFor(reply.statusCode),
        status: reply.statusCode,
        input:
          schema === undefined || request.body === undefined ? null : redact(schema, request.body),
      });
    } catch (error) {
      (request.log as FastifyBaseLogger).error({ err: error }, 'audit record failed');
    }
  });
}

function targetOf(request: FastifyRequest): string {
  const target = request.routeOptions.config.target;
  const path = request.url.split('?', 1)[0] ?? request.url;
  if (target === undefined) return path;
  try {
    return target(request);
  } catch {
    return path;
  }
}
