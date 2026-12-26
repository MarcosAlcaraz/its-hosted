import { isDeepStrictEqual } from 'node:util';
import { isSecret } from '@its-hosted/contracts';
import type { z } from 'zod';

export const REDACTED = '[redacted]';
const MAX_STRING = 256;

/** Client token values, wherever they appear in a text. */
const TOKEN_VALUES = /ih_[A-Za-z0-9_-]{43}/g;

/** Drops token values and shortens the text for the audit log. */
export function redactTokens(text: string): string {
  const clean = text.replace(TOKEN_VALUES, REDACTED);
  return clean.length > MAX_STRING ? `${clean.slice(0, MAX_STRING)}…` : clean;
}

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
  out?: z.ZodType;
  shape?: Record<string, z.ZodType>;
  element?: z.ZodType;
  options?: readonly z.ZodType[];
}

function defOf(schema: z.ZodType): SchemaDef {
  return (schema as unknown as { _zod: { def: SchemaDef } })._zod.def;
}

/** Follows wrappers such as optional, nullable and default. Stops at a secret. */
function unwrap(schema: z.ZodType): z.ZodType {
  let current = schema;
  for (;;) {
    if (isSecret(current)) return current;
    const next = defOf(current).innerType;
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
 * cannot slip a secret into an unexpected field. Token values are dropped from every text.
 */
export function redact(schema: z.ZodType, value: unknown): unknown {
  const inner = unwrap(schema);
  if (isSecret(inner)) return REDACTED;

  const def = defOf(inner);
  if (SCALAR_TYPES.has(def.type)) {
    if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value === 'string') return redactTokens(value);
    return REDACTED;
  }
  if (def.type === 'pipe' && def.in !== undefined && def.out !== undefined) {
    // The value may be from before or after the pipe, and either side may mark a secret. Keep it
    // only if both sides agree on what is safe; a transformation describes nothing, so it never is.
    const before = redact(def.in, value);
    return isDeepStrictEqual(before, redact(def.out, value)) ? before : REDACTED;
  }
  if (def.type === 'object' && def.shape !== undefined && isPlainObject(value)) {
    const shape = def.shape;
    return Object.fromEntries(
      Object.entries(value).map(([key, field]) => {
        const fieldSchema = Object.hasOwn(shape, key) ? shape[key] : undefined;
        return [
          redactTokens(key),
          fieldSchema === undefined ? REDACTED : redact(fieldSchema, field),
        ];
      }),
    );
  }
  if (def.type === 'array' && def.element !== undefined && Array.isArray(value)) {
    const element = def.element;
    return value.map((item) => redact(element, item));
  }
  return REDACTED;
}

/** The path of an issue. Names the schema does not declare come from the client: they become `*`. */
function safePath(schema: z.ZodType, path: readonly PropertyKey[]): string {
  let current: z.ZodType | undefined = schema;
  const names = path.map((segment) => {
    let def: SchemaDef | undefined = current === undefined ? undefined : defOf(current);
    while (def !== undefined && (def.innerType ?? def.in) !== undefined) {
      def = defOf((def.innerType ?? def.in) as z.ZodType);
    }
    if (typeof segment === 'number') {
      current = def?.element;
      return String(segment);
    }
    const name = String(segment);
    const declared = def?.shape !== undefined && Object.hasOwn(def.shape, name);
    current = declared ? def?.shape?.[name] : undefined;
    return declared ? name : '*';
  });
  return names.join('.') || 'body';
}

/** Describes a validation issue without repeating anything the client sent. */
export function describeIssue(schema: z.ZodType, issue: z.core.$ZodIssue): string {
  const message = issue.code === 'unrecognized_keys' ? 'has unknown fields' : issue.message;
  return `${safePath(schema, issue.path)}: ${message}`;
}
