import { isDeepStrictEqual } from 'node:util';
import { isSecret } from '@its-hosted/contracts';
import type { z } from 'zod';

export const REDACTED = '[redacted]';
/** Stands for every field the schema does not declare. */
export const UNKNOWN_FIELDS = '(unknown fields)';
const MAX_STRING = 256;

/** Client token values, wherever they appear in a text. */
const TOKEN_VALUES = /ih_[A-Za-z0-9_-]{43}/g;

/** The end of a text that more text could still turn into a token value. */
const TOKEN_START = /i(?:h(?:_[A-Za-z0-9_-]{0,42})?)?$/;

/** Replaces client token values in a text, whatever its length. */
export function replaceTokenValues(text: string): string {
  return text.replace(TOKEN_VALUES, REDACTED);
}

/** Whether a text has a client token value somewhere in it. */
export function hasTokenValue(text: string): boolean {
  return replaceTokenValues(text) !== text;
}

/** A text without the end that could be the start of a token value, for a text that was cut there. */
export function dropTokenStart(text: string): string {
  return text.replace(TOKEN_START, '');
}

/** Drops token values and shortens the text for the audit log. */
export function redactTokens(text: string): string {
  const clean = replaceTokenValues(text);
  return clean.length > MAX_STRING ? `${clean.slice(0, MAX_STRING)}…` : clean;
}

/**
 * Replaces token values in a stream of bytes, also when one is split between chunks: the end of a
 * chunk that could be the start of a token is held back until the next chunk or `end`. Tokens are
 * ASCII, so the bytes are read as Latin-1 and any other encoding passes through unchanged.
 */
export class TokenRedactor {
  #held = '';

  /** The redacted bytes that can be released now. */
  write(chunk: Buffer): Buffer {
    const text = replaceTokenValues(this.#held + chunk.toString('latin1'));
    // `[redacted]` holds no `i`, so a replacement never starts a held part.
    const start = TOKEN_START.exec(text)?.index ?? text.length;
    this.#held = text.slice(start);
    return Buffer.from(text.slice(0, start), 'latin1');
  }

  /** What was held back. It is too short to be a token. */
  end(): Buffer {
    const rest = Buffer.from(this.#held, 'latin1');
    this.#held = '';
    return rest;
  }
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
    const known = Object.keys(value).filter((key) => Object.hasOwn(shape, key));
    const recorded: Record<string, unknown> = Object.fromEntries(
      known.map((key) => [key, redact(shape[key] as z.ZodType, value[key])]),
    );
    // The names of unknown fields are the client's text too, so only their presence is recorded.
    if (known.length < Object.keys(value).length) recorded[UNKNOWN_FIELDS] = REDACTED;
    return recorded;
  }
  if (def.type === 'array' && def.element !== undefined && Array.isArray(value)) {
    const element = def.element;
    return value.map((item) => redact(element, item));
  }
  return REDACTED;
}

/**
 * Describes a validation issue without repeating anything the client sent or a secret the schema
 * holds. Names the schema does not declare come from the client: they become `*`. The original
 * message can list the accepted values, so it is only used for a declared field that is not secret.
 */
export function describeIssue(schema: z.ZodType, issue: z.core.$ZodIssue): string {
  let current: z.ZodType | undefined = declaredField(schema);
  const names: string[] = [];
  for (const segment of issue.path) {
    const def: SchemaDef | undefined = current === undefined ? undefined : defOf(current);
    let next: z.ZodType | undefined;
    if (typeof segment === 'number') {
      next = def?.element;
      names.push(String(segment));
    } else {
      const name = String(segment);
      next =
        def?.shape !== undefined && Object.hasOwn(def.shape, name) ? def.shape[name] : undefined;
      names.push(next === undefined ? '*' : name);
    }
    current = next === undefined ? undefined : declaredField(next);
  }
  const path = names.join('.') || 'body';
  if (issue.code === 'unrecognized_keys') return `${path}: has unknown fields`;
  return `${path}: ${current === undefined ? 'is not valid' : issue.message}`;
}

/** The schema behind its wrappers, or nothing when it is secret or a pipe, which may hide one. */
function declaredField(schema: z.ZodType): z.ZodType | undefined {
  const inner = unwrap(schema);
  return isSecret(inner) || defOf(inner).type === 'pipe' ? undefined : inner;
}
