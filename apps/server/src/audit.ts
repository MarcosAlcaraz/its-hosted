import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ServerContext } from './app.js';
import { errorBody } from './errors.js';
import { describeError } from './logging.js';
import { redact, redactTokens } from './redact.js';
import type { AuditEntry, AuditOutcome } from './store/audit.js';
import { runSync, type SyncWork } from './store/store.js';

declare module 'fastify' {
  interface FastifyReply {
    /**
     * Runs a durable change and this request's audit record in one store transaction, using the
     * reply's current status (`202` records `accepted`). If the record cannot be written the change
     * is rolled back. Every route that changes state must make its change through this, starting
     * long work with `context.operations.start` inside it. The work must be synchronous.
     */
    audited<T>(work: SyncWork<T>): T;
  }
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function isRead(method: string): boolean {
  return READ_METHODS.has(method);
}

/** Recorded instead of a path that matches no route. */
const UNKNOWN_ROUTE = '(unknown route)';

function outcomeFor(status: number): AuditOutcome {
  if (status === 401 || status === 403) return 'denied';
  if (status === 202) return 'accepted';
  return status < 400 ? 'succeeded' : 'failed';
}

/**
 * The path can hold anything a client typed, a token included, so the fallback is the route
 * pattern and a resolved target never keeps a token value.
 */
function targetOf(request: FastifyRequest): string {
  const { config, url: pattern = UNKNOWN_ROUTE } = request.routeOptions;
  if (config.target === undefined) return pattern;
  try {
    return redactTokens(config.target(request));
  } catch {
    return pattern;
  }
}

function entryFor(context: ServerContext, request: FastifyRequest, status: number): AuditEntry {
  const config = request.routeOptions.config;
  const schema = config.body;
  return {
    time: context.clock.now().toISOString(),
    source: 'api',
    tokenName: request.auth?.tokenName ?? null,
    action: config.action ?? `${request.method} ${request.routeOptions.url ?? UNKNOWN_ROUTE}`,
    target: targetOf(request),
    outcome: outcomeFor(status),
    status,
    input: schema === undefined || request.body === undefined ? null : redact(schema, request.body),
  };
}

/** Writes the audit record. The token's last use is part of the change, so call it in a transaction. */
function append(context: ServerContext, request: FastifyRequest, status: number): void {
  const entry = entryFor(context, request, status);
  if (request.auth !== null && entry.outcome !== 'denied') context.tokens.markUsed(request.auth);
  context.store.audit.append(entry);
}

/**
 * Records every state-changing request, refused ones included.
 *
 * - Changes are recorded in the same transaction as the change itself (`reply.audited`).
 * - Any other state-changing request (refused, failed, or with nothing to change) is recorded
 *   before its response is sent. If that record cannot be written, the client gets `500 internal`
 *   instead of the route's answer, so no answer is ever given for an unrecorded request.
 */
export function installAudit(v1: FastifyInstance, context: ServerContext): void {
  const recorded = new WeakSet<FastifyRequest>();

  v1.decorateReply('audited', function audited<T>(this: FastifyReply, work: SyncWork<T>): T {
    const request = this.request;
    if (recorded.has(request)) throw new Error('This request already has an audit record.');
    const recordedWork = (): T => {
      const value = runSync(work);
      append(context, request, this.statusCode);
      return value;
    };
    const result = context.store.transaction(recordedWork as SyncWork<T>);
    recorded.add(request);
    return result;
  });

  v1.addHook('onSend', async (request, reply, payload) => {
    if (isRead(request.method) || recorded.has(request)) return payload;
    try {
      context.store.transaction(() => append(context, request, reply.statusCode));
      recorded.add(request);
      return payload;
    } catch (error) {
      request.log.error(
        { action: request.routeOptions.config.action ?? null, error: describeError(error) },
        'audit record failed',
      );
      void reply.code(500).type('application/json; charset=utf-8');
      return JSON.stringify(errorBody('internal', 'Internal error.'));
    }
  });
}
