import { z } from 'zod';

/** Schemas whose values are secret. The server redacts them from the audit log. */
export const secretFields = z.registry<{ secret: true }>();

/**
 * Marks a schema as secret. Apply it last: methods such as `.min()` return a new schema that is
 * not marked. Wrapping a marked schema (`secret(z.string()).optional()`) keeps the mark.
 */
export function secret<T extends z.ZodType>(schema: T): T {
  secretFields.add(schema, { secret: true });
  return schema;
}

export function isSecret(schema: z.ZodType): boolean {
  return secretFields.has(schema);
}
