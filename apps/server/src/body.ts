import type { FastifyInstance } from 'fastify';
import { ApiError } from './errors.js';
import { describeIssue } from './redact.js';

export interface BodyOptions {
  /** Leaves a body that is not valid out of the audit log too: a password may have been typed in another field. */
  forgetInvalid?: boolean;
}

/** Validates each request body with the schema that its route declares in `config.body`. */
export function validateBody(
  routes: FastifyInstance,
  { forgetInvalid = false }: BodyOptions = {},
): void {
  routes.addHook('preValidation', async (request) => {
    const schema = request.routeOptions.config.body;
    if (schema === undefined) return;
    const parsed = schema.safeParse(request.body ?? {}, { reportInput: false });
    if (!parsed.success) {
      if (forgetInvalid) request.body = undefined;
      const details = parsed.error.issues.map((issue) => describeIssue(schema, issue)).join('; ');
      throw new ApiError(400, 'invalid_request', 'The request body is not valid.', details);
    }
    request.body = parsed.data;
  });
}
