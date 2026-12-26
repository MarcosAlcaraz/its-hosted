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
] as const;

export const ErrorCodeSchema = z.enum(ERROR_CODES);
export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

/** Body of every error response: `{ error: { code, message, hint? } }`. */
export const ErrorBodySchema = z.object({
  error: z.object({
    code: ErrorCodeSchema,
    message: z.string(),
    hint: z.string().optional(),
  }),
});
export type ErrorBody = z.infer<typeof ErrorBodySchema>;
