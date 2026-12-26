import {
  LogController,
  type FastifyLoggerOptions,
  type FastifyReply,
  type FastifyRequest,
  type FastifyServerOptions,
} from 'fastify';
import type { LogLevel } from './config.js';

/** Where log lines go. Defaults to standard output. */
export interface LogStream {
  write(line: string): void;
}

export interface LogOptions {
  level: LogLevel;
  stream?: LogStream;
}

/** What a log line may say about an error: its type and a code, never its message or stack. */
export interface ErrorDiagnostics {
  type: string;
  code?: string;
}

const SAFE_TYPE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const SAFE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * Error messages and stacks can quote secrets (a connection string, a request body), so logs only
 * get the error's type and a well-formed code such as `ERR_SQLITE_ERROR`.
 */
export function describeError(error: unknown): ErrorDiagnostics {
  const name = error instanceof Error ? error.name : undefined;
  const type = name !== undefined && SAFE_TYPE.test(name) ? name : typeof error;
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && SAFE_CODE.test(code) ? { type, code } : { type };
}

/** One line for an error nobody handled. Printing the error itself would show its message. */
export function unexpectedFailure(what: string, error: unknown): string {
  const { type, code } = describeError(error);
  return `${what}: unexpected ${type}${code === undefined ? '' : ` (${code})`}.\n`;
}

interface RequestLike {
  method?: unknown;
  routeOptions?: { url?: unknown };
}

/** URLs can carry credentials in the query or the path, so only the route pattern is logged. */
function describeRequest(request: RequestLike): { method: string; route: string | null } {
  const method = typeof request.method === 'string' ? request.method : 'unknown';
  const route = request.routeOptions?.url;
  return { method, route: typeof route === 'string' ? route : null };
}

function describeResponse(reply: { statusCode?: unknown }): { statusCode?: number } {
  return typeof reply.statusCode === 'number' ? { statusCode: reply.statusCode } : {};
}

/**
 * Logger settings for the app. The `req`, `res` and `err` serializers are replaced, so nothing
 * that logs those keys can leak a URL or an error message.
 */
export function loggerOptions(
  log: LogOptions | undefined,
): NonNullable<FastifyServerOptions['logger']> {
  if (log === undefined) return false;
  // Fastify's types expect the `err` serializer to return the message and stack: that is exactly
  // what must not be logged. Pino accepts any serializer.
  const serializers = {
    req: describeRequest,
    res: describeResponse,
    err: describeError,
  } as unknown as NonNullable<FastifyLoggerOptions['serializers']>;
  return {
    level: log.level,
    ...(log.stream === undefined ? {} : { stream: log.stream }),
    serializers,
  };
}

/**
 * Fastify's request lines. The defaults write the full URL (which can carry credentials in the
 * query or the path) and use error messages as log text; these write allowlisted fields only.
 */
export class SafeLogController extends LogController {
  override incomingRequest(): void {}

  override requestCompleted(
    error: Error | null | undefined,
    request: FastifyRequest,
    reply: FastifyReply,
  ): void {
    if (this.isLogDisabled(request)) return;
    const fields = {
      ...describeRequest(request),
      statusCode: reply.statusCode,
      responseTimeMs: Math.round(reply.elapsedTime),
    };
    if (error === null || error === undefined) {
      reply.log.info(fields, 'request completed');
    } else {
      reply.log.error({ ...fields, error: describeError(error) }, 'request errored');
    }
  }

  override defaultErrorLog(error: Error, request: FastifyRequest, reply: FastifyReply): void {
    if (this.isLogDisabled(request)) return;
    reply.log.error(
      { ...describeRequest(request), statusCode: reply.statusCode, error: describeError(error) },
      'request failed',
    );
  }

  override routeNotFound(request: FastifyRequest): void {
    if (this.isLogDisabled(request)) return;
    request.log.info({ method: describeRequest(request).method }, 'route not found');
  }

  override headersAlreadySent(_error: Error, request: FastifyRequest, reply: FastifyReply): void {
    reply.log.warn(describeRequest(request), 'reply was already sent');
  }
}
