import { isSecret } from '@its-hosted/contracts';
import type { z } from 'zod';

export const REDACTED = '[redacted]';
const MAX_STRING = 256;

/** Schema types whose values are recorded as they are, unless marked secret. */
const SCALAR_TYPES = new Set([
  'string',
  'number',
  'int',
  'boolean',
  'enum',
  'literal',
  'null',
  'template_literal',
]);

interface SchemaDef {
  type: string;
  innerType?: z.ZodType;
  in?: z.ZodType;
  shape?: Record<string, z.ZodType>;
  element?: z.ZodType;
  options?: readonly z.ZodType[];
}

function defOf(schema: z.ZodType): SchemaDef {
  return (schema as unknown as { _zod: { def: SchemaDef } })._zod.def;
}

/** Follows wrappers such as optional, nullable, default and pipe. Stops at a secret. */
function unwrap(schema: z.ZodType): z.ZodType {
  let current = schema;
  for (;;) {
    if (isSecret(current)) return current;
    const def = defOf(current);
    const next = def.innerType ?? (def.type === 'pipe' ? def.in : undefined);
    if (next === undefined) return current;
    current = next;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Copies `value` for the audit log, guided by `schema`: fields marked with `secret()` keep their
 * name but lose their value. Anything the schema does not describe is redacted too, so a client
 * cannot slip a secret into an unexpected field.
 */
export function redact(schema: z.ZodType, value: unknown): unknown {
  const inner = unwrap(schema);
  if (isSecret(inner)) return REDACTED;

  const def = defOf(inner);
  if (SCALAR_TYPES.has(def.type)) {
    if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
    }
    return REDACTED;
  }
  if (def.type === 'object' && def.shape !== undefined && isPlainObject(value)) {
    const shape = def.shape;
    return Object.fromEntries(
      Object.entries(value).map(([key, field]) => {
        const fieldSchema = Object.hasOwn(shape, key) ? shape[key] : undefined;
        return [key, fieldSchema === undefined ? REDACTED : redact(fieldSchema, field)];
      }),
    );
  }
  if (def.type === 'array' && def.element !== undefined && Array.isArray(value)) {
    const element = def.element;
    return value.map((item) => redact(element, item));
  }
  return REDACTED;
}
