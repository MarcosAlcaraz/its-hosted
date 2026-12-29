import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Clock } from './clock.js';
import { errorBody } from './errors.js';
import { describeError } from './logging.js';
import { redact, redactTokens } from './redact.js';
import type { AuditEntry, AuditOutcome, AuditSource } from './store/audit.js';
import { runSync, type Store, type SyncWork } from './store/store.js';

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

/** What the audit log needs to know about the listener whose requests it records. */
export interface AuditContext {
  store: Store;
  clock: Clock;
  source: AuditSource;
  /** Also records the reads that are refused. Other reads never leave a record. */
  refusedReads?: boolean;
  /** Marks the last use of what an allowed request came with. It is part of the request's transaction. */
  markUsed(request: FastifyRequest): void;
  /** Runs first in the transaction of each change. Throws when the request is not allowed any more. */
  confirm?(request: FastifyRequest): void;
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function isRead(method: string): boolean {
  return READ_METHODS.has(method);
}

/** Recorded instead of a path that matches no route. */
const UNKNOWN_ROUTE = '(unknown route)';

function outcomeFor(status: number): AuditOutcome {
  if (status === 401 || status === 403 || status === 429) return 'denied';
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

function entryFor(context: AuditContext, request: FastifyRequest, status: number): AuditEntry {
  const config = request.routeOptions.config;
  const schema = config.body;
  return {
    time: context.clock.now().toISOString(),
    source: context.source,
    tokenName: request.auth?.tokenName ?? null,
    action: config.action ?? `${request.method} ${request.routeOptions.url ?? UNKNOWN_ROUTE}`,
    target: targetOf(request),
    outcome: outcomeFor(status),
    status,
    input: schema === undefined || request.body === undefined ? null : redact(schema, request.body),
  };
}

/** Writes the audit record. The last use of the token or session is part of the change, so call it in a transaction. */
function append(context: AuditContext, request: FastifyRequest, status: number): void {
  const entry = entryFor(context, request, status);
  if (entry.outcome !== 'denied') context.markUsed(request);
  context.store.audit.append(entry);
}

/**
 * Records every state-changing request, refused ones included, and with `refusedReads` the refused reads too.
 *
 * - Changes are recorded in the same transaction as the change itself (`reply.audited`).
 * - Any other of these requests (refused, failed, or with nothing to change) is recorded
 *   before its response is sent. If that record cannot be written, the client gets `500 internal`
 *   instead of the route's answer, so no answer is ever given for an unrecorded request.
 */
export function installAudit(routes: FastifyInstance, context: AuditContext): void {
  const recorded = new WeakSet<FastifyRequest>();

  routes.decorateReply('audited', function audited<T>(this: FastifyReply, work: SyncWork<T>): T {
    const request = this.request;
    if (recorded.has(request)) throw new Error('This request already has an audit record.');
    const recordedWork = (): T => {
      context.confirm?.(request);
      const value = runSync(work);
      append(context, request, this.statusCode);
      return value;
    };
    const result = context.store.transaction(recordedWork as SyncWork<T>);
    recorded.add(request);
    return result;
  });

  const leavesRecord = (request: FastifyRequest, status: number): boolean =>
    !isRead(request.method) || (context.refusedReads === true && outcomeFor(status) === 'denied');

  routes.addHook('onSend', async (request, reply, payload) => {
    if (recorded.has(request) || !leavesRecord(request, reply.statusCode)) return payload;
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
