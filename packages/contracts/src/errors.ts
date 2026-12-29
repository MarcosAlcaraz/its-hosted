import { z } from 'zod';

/** Stable error codes returned by the API. Clients may rely on them; never rename one. */
export const ERROR_CODES = [
  'invalid_request',
  'unauthorized',
  'forbidden',
  'not_found',
  'conflict',
  'payload_too_large',
  'unsupported_media_type',
  'interrupted',
  'no_free_port',
  'internal',
  'invalid_archive',
  'source_too_large',
  'invalid_manifest',
  'build_failed',
  'build_timeout',
  'low_disk',
  'builder_conflict',
  'app_busy',
  'insufficient_memory',
  'limit_exceeded',
  'release_unavailable',
  'unhealthy',
  'engine_failed',
  'gateway_failed',
  'too_many_attempts',
] as const;

export const ErrorCodeSchema = z.enum(ERROR_CODES);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

/**
 * Body of every error response: `{ error: { code, message, hint? } }`. With `app_busy`, `operationId` is the operation
 * that is changing the app. With `too_many_attempts`, `retryAfterSeconds` is how long to wait.
 */
export const ErrorBodySchema = z.object({
  error: z.object({
    code: ErrorCodeSchema,
    message: z.string(),
    hint: z.string().optional(),
    operationId: z.string().optional(),
    retryAfterSeconds: z.number().int().positive().optional(),
  }),
});
export type ErrorBody = z.infer<typeof ErrorBodySchema>;
