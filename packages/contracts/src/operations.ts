import { z } from 'zod';
import { ErrorCodeSchema } from './errors.js';

export const OPERATION_STATUSES = ['queued', 'running', 'succeeded', 'failed'] as const;
export const OperationStatusSchema = z.enum(OPERATION_STATUSES);
export type OperationStatus = z.infer<typeof OperationStatusSchema>;

export const OperationIdSchema = z.string().regex(/^op_[0-9a-f]{32}$/);

/** A long operation. Answered with `202` when started and read with `GET /v1/operations/:id`. */
export const OperationSchema = z.object({
  id: OperationIdSchema,
  kind: z.string(),
  target: z.string(),
  status: OperationStatusSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
  error: z.object({ code: ErrorCodeSchema, message: z.string() }).optional(),
  result: z.unknown().optional(),
});
export type Operation = z.infer<typeof OperationSchema>;

/** Body of a `202` response. */
export const OperationAcceptedSchema = z.object({ operation: OperationSchema });
export type OperationAccepted = z.infer<typeof OperationAcceptedSchema>;
