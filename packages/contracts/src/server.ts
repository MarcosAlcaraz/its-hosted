import { z } from 'zod';

const bytes = z.number().int().nonnegative();

/** `GET /v1/server`. Only values about this installation and the resources it can use. */
export const ServerStatusSchema = z.object({
  version: z.string(),
  uptimeSeconds: z.number().int().nonnegative(),
  memory: z.object({ freeBytes: bytes, totalBytes: bytes }),
  disk: z.object({ freeBytes: bytes, totalBytes: bytes }),
});
export type ServerStatus = z.infer<typeof ServerStatusSchema>;
