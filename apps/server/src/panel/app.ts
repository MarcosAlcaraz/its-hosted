import { isIP } from 'node:net';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { installAudit, isRead } from '../audit.js';
import { validateBody } from '../body.js';
import type { Clock } from '../clock.js';
import { ApiError, errorBody, installErrorHandlers, notFound } from '../errors.js';
import { loggerOptions, SafeLogController, type LogOptions } from '../logging.js';
import type { Store } from '../store/store.js';
import type { SystemInfo } from '../system.js';
import type { PanelFile } from './files.js';
import { OwnerService, type OwnerContext, type OwnerServiceOptions } from './owner.js';
import { ownerRoutes } from './routes.js';

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Required on every `/panel/v1` route: whether it needs an owner session or is how to get one. */
    access?: 'owner' | 'sign-in';
  }

  interface FastifyRequest {
    /** On the panel's listener: the owner session that the request came with. */
    owner: OwnerContext | null;
  }
}

/** On every answer. Nothing is loaded from another host, and there is no inline script or style. */
export const SECURITY_HEADERS = Object.freeze({
  'content-security-policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; " +
    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
});

/** The largest request is a password and a code. */
const MAX_BODY_BYTES = 16 * 1024;

export interface PanelOptions extends OwnerServiceOptions {
  store: Store;
  clock: Clock;
  system: SystemInfo;
  version: string;
  /** The gateway's address on `control`. Only its connections may say which client they are for. */
  gatewayAddress: string;
  files: readonly PanelFile[];
  /** Turns logging on. Off when omitted. */
  log?: LogOptions;
}

export interface PanelContext extends Pick<PanelOptions, 'store' | 'clock' | 'system' | 'version'> {
  owner: OwnerService;
  startedAt: Date;
  /** The address of the client, as the gateway sees it. */
  clientAddress(request: FastifyRequest): string;
}

/**
 * The listener of the panel: its files and the routes of the owner under `/panel/v1`. It shares nothing with the API of
 * the clients: a client token is not accepted here, and an owner session is not accepted there.
 */
export function buildPanel(options: PanelOptions): FastifyInstance {
  const panel = Fastify({
    logger: loggerOptions(options.log),
    logController: new SafeLogController(),
    exposeHeadRoutes: false,
    bodyLimit: MAX_BODY_BYTES,
    // Paths that cannot be decoded, for example. Fastify's own answer repeats the path and skips the hooks.
    frameworkErrors: (_error, _request, reply) => {
      void (reply as unknown as FastifyReply)
        .code(400)
        .headers(ANSWER_HEADERS)
        .send(errorBody('invalid_request', 'The request is not valid.'));
    },
  }) as unknown as FastifyInstance;
  const owner = new OwnerService(options.store, options.clock, options);
  const context: PanelContext = {
    store: options.store,
    clock: options.clock,
    system: options.system,
    version: options.version,
    owner,
    startedAt: options.clock.now(),
    clientAddress: (request) => clientAddress(request, options.gatewayAddress),
  };

  // Before the store closes, also when the client of a running sign-in has gone away.
  panel.addHook('preClose', () => owner.stop());
  panel.addHook('onRequest', async (_request, reply) => {
    void reply.headers(ANSWER_HEADERS);
  });
  installErrorHandlers(panel);
  panel.decorateRequest('auth', null);
  panel.decorateRequest('owner', null);

  for (const file of options.files) {
    panel.get(file.path, (_request, reply) =>
      reply
        .headers({ 'content-type': file.contentType, 'cache-control': file.cacheControl })
        .send(file.content),
    );
  }

  void panel.register(
    async (routes) => {
      requireDeclaredAccess(routes);
      authenticate(routes, owner);
      validateBody(routes, { forgetInvalid: true });
      installAudit(routes, {
        store: options.store,
        clock: options.clock,
        source: 'panel',
        refusedReads: true,
        markUsed: (request) => {
          if (request.owner !== null) owner.touch(request.owner);
        },
        // The session may have ended while the body arrived.
        confirm: (request) => {
          if (request.owner !== null && !owner.touch(request.owner)) throw noSession();
        },
      });
      // Its own handler, so unknown routes also need a session and leave an audit record.
      routes.setNotFoundHandler(notFound);
      ownerRoutes(routes, context);
    },
    { prefix: '/panel/v1' },
  );

  return panel;
}

/** Answers can hold a new token or session, so no answer is stored, except files that say otherwise. */
const ANSWER_HEADERS = { ...SECURITY_HEADERS, 'cache-control': 'no-store' };

function requireDeclaredAccess(routes: FastifyInstance): void {
  routes.addHook('onRoute', (route) => {
    if (route.config?.access === undefined) {
      throw new Error(`Route ${route.method} ${route.url} must declare config.access.`);
    }
  });
}

function authenticate(routes: FastifyInstance, owner: OwnerService): void {
  routes.addHook('onRequest', async (request) => {
    if (request.routeOptions.config.access === 'sign-in') return;
    request.owner = owner.authenticate(request.headers.authorization);
    if (request.owner === null) throw noSession();
    // Other requests are marked together with their audit record.
    if (isRead(request.method)) owner.touch(request.owner);
  });
}

function noSession(): ApiError {
  return new ApiError(401, 'unauthorized', 'Sign in to the panel first.');
}

/**
 * The gateway writes the client's address in `X-Forwarded-For`, in place of what the client sent. The header counts only
 * on connections from the gateway: anybody else could write any address there.
 */
function clientAddress(request: FastifyRequest, gatewayAddress: string): string {
  const peer = request.socket.remoteAddress ?? 'unknown';
  const forwarded = request.headers['x-forwarded-for'];
  if (peer !== gatewayAddress || typeof forwarded !== 'string') return peer;
  return isIP(forwarded) === 0 ? peer : forwarded;
}
