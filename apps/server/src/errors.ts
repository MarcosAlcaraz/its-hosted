import type { ErrorBody, ErrorCode } from '@its-hosted/contracts';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { describeError } from './logging.js';

/** An error meant for the client. Its message must never contain secret values. */
export class ApiError extends Error {
  readonly statusCode: number;
  readonly code: ErrorCode;
  readonly hint: string | undefined;
  /** With `app_busy`: the operation that is changing the app. */
  readonly operationId: string | undefined;

  constructor(
    statusCode: number,
    code: ErrorCode,
    message: string,
    hint?: string,
    operationId?: string,
  ) {
    super(message);
    this.name = 'ApiError';
    this.statusCode = statusCode;
    this.code = code;
    this.hint = hint;
    this.operationId = operationId;
  }
}

export function errorBody(
  code: ErrorCode,
  message: string,
  hint?: string,
  operationId?: string,
): ErrorBody {
  return {
    error: {
      code,
      message,
      ...(hint === undefined ? {} : { hint }),
      ...(operationId === undefined ? {} : { operationId }),
    },
  };
}

// Framework errors can quote the request (a JSON parse error, for example), so only fixed texts are sent.
const BY_STATUS: Partial<Record<number, { code: ErrorCode; message: string }>> = {
  400: { code: 'invalid_request', message: 'The request is not valid.' },
  401: { code: 'unauthorized', message: 'A valid token is required.' },
  403: { code: 'forbidden', message: 'The token does not have the required scope.' },
  404: { code: 'not_found', message: 'Not found.' },
  413: { code: 'payload_too_large', message: 'The request body is too large.' },
  415: { code: 'unsupported_media_type', message: 'The content type is not supported.' },
};

export function notFound(_request: FastifyRequest, reply: FastifyReply): FastifyReply {
  return reply.code(404).send(errorBody('not_found', 'Not found.'));
}

/** Sends every error as `{ error: { code, message, hint? } }`. */
export function installErrorHandlers(app: FastifyInstance): void {
  app.setNotFoundHandler(notFound);

  app.setErrorHandler((error: FastifyError | ApiError, request, reply) => {
    if (error instanceof ApiError) {
      return reply
        .code(error.statusCode)
        .send(errorBody(error.code, error.message, error.hint, error.operationId));
    }
    const status = error.statusCode ?? 500;
    const known = BY_STATUS[status];
    if (known !== undefined) return reply.code(status).send(errorBody(known.code, known.message));
    if (status >= 400 && status < 500) {
      return reply.code(400).send(errorBody('invalid_request', 'The request is not valid.'));
    }
    request.log.error({ error: describeError(error) }, 'request failed');
    return reply.code(500).send(errorBody('internal', 'Internal error.'));
  });
}
