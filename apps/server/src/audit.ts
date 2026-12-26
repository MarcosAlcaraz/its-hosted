import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ServerContext } from './app.js';
import { errorBody } from './errors.js';
import { describeError } from './logging.js';
import { redact } from './redact.js';
import type { AuditEntry, AuditOutcome } from './store/audit.js';

declare module 'fastify' {
  interface FastifyReply {
    /**
     * Runs a durable change and this request's audit record in one store transaction, using the
     * reply's current status (`202` records `accepted`). If the record cannot be written the change
     * is rolled back. Every route that changes state must make its change through this, starting
     * long work with `context.operations.start` inside it.
     */
    audited<T>(work: () => T): T;
  }
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

function outcomeFor(status: number): AuditOutcome {
  if (status === 401 || status === 403) return 'denied';
  if (status === 202) return 'accepted';
  return status < 400 ? 'succeeded' : 'failed';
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

function entryFor(context: ServerContext, request: FastifyRequest, status: number): AuditEntry {
  const config = request.routeOptions.config;
  const schema = config.body;
  return {
    time: context.clock.now().toISOString(),
    source: 'api',
    tokenName: request.auth?.tokenName ?? null,
    action: config.action ?? `${request.method} ${request.routeOptions.url ?? ''}`,
    target: targetOf(request),
    outcome: outcomeFor(status),
    status,
    input: schema === undefined || request.body === undefined ? null : redact(schema, request.body),
  };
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

  v1.decorateReply('audited', function audited<T>(this: FastifyReply, work: () => T): T {
    const request = this.request;
    if (recorded.has(request)) throw new Error('This request already has an audit record.');
    const result = context.store.transaction(() => {
      const value = work();
      context.store.audit.append(entryFor(context, request, this.statusCode));
      return value;
    });
    recorded.add(request);
    return result;
  });

  v1.addHook('onSend', async (request, reply, payload) => {
    if (READ_METHODS.has(request.method) || recorded.has(request)) return payload;
    try {
      context.store.audit.append(entryFor(context, request, reply.statusCode));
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
