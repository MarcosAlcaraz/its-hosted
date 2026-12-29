import { isDeepStrictEqual } from 'node:util';
import {
  isSecret,
  REDACTED,
  replaceTokenValues,
  schemaDef,
  unwrapSchema,
} from '@its-hosted/contracts';
import type { z } from 'zod';

export { describeIssue, REDACTED, replaceTokenValues } from '@its-hosted/contracts';

/** Stands for every field the schema does not declare. */
export const UNKNOWN_FIELDS = '(unknown fields)';
const MAX_STRING = 256;

/* A token value here is that of a client token (`ih_`) or of an owner session (`ihs_`). */

/** The end of a text that more text could still turn into a token value. */
const TOKEN_START = /i(?:h(?:s|s?_[A-Za-z0-9_-]{0,42})?)?$/;

/** Whether a text has a token value somewhere in it. */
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Copies `value` for the audit log, guided by `schema`: fields marked with `secret()` keep their
 * name but lose their value. Anything the schema does not describe is redacted too, so a client
 * cannot slip a secret into an unexpected field. Token values are dropped from every text.
 */
export function redact(schema: z.ZodType, value: unknown): unknown {
  const inner = unwrapSchema(schema);
  if (isSecret(inner)) return REDACTED;

  const def = schemaDef(inner);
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
