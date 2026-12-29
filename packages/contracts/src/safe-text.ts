import type { z } from 'zod';
import { isSecret } from './secret.js';

/* What the server and the client may say about errors, validation issues and text they did not write themselves. */

export const REDACTED = '[redacted]';

/** Values of client tokens (`ih_`) and owner sessions (`ihs_`), wherever they appear in a text. */
const TOKEN_VALUES = /ihs?_[A-Za-z0-9_-]{43}/g;

/** Replaces client token and owner session values in a text, whatever its length. */
export function replaceTokenValues(text: string): string {
  return text.replace(TOKEN_VALUES, REDACTED);
}

// Terminal escapes, other control characters and bidirectional overrides. The log is shown to
// people and agents: it must not move a cursor or reorder the text it is shown in.
// eslint-disable-next-line no-control-regex
const ESCAPES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g;
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g;

/**
 * The text without escapes and control characters, with `\n` as the only line break, and without
 * client token and owner session values, also those that removing a control character joined together.
 */
export function sanitize(text: string): string {
  return replaceTokenValues(
    text.replace(ESCAPES, '').replace(/\r\n?/g, '\n').replace(CONTROLS, ''),
  );
}

/** What a log line may say about an error: its type and a code, never its message or stack. */
export interface ErrorDiagnostics {
  type: string;
  code?: string;
}

const SAFE_TYPE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const SAFE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * Error messages and stacks can quote secrets (a connection string, a request body), so logs only
 * get the error's type and a well-formed code such as `ERR_SQLITE_ERROR`.
 */
export function describeError(error: unknown): ErrorDiagnostics {
  const name = error instanceof Error ? error.name : undefined;
  const type = name !== undefined && SAFE_TYPE.test(name) ? name : typeof error;
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && SAFE_CODE.test(code) ? { type, code } : { type };
}

export interface SchemaDef {
  type: string;
  innerType?: z.ZodType;
  in?: z.ZodType;
  out?: z.ZodType;
  shape?: Record<string, z.ZodType>;
  element?: z.ZodType;
  options?: readonly z.ZodType[];
}

export function schemaDef(schema: z.ZodType): SchemaDef {
  return (schema as unknown as { _zod: { def: SchemaDef } })._zod.def;
}

/** Follows wrappers such as optional, nullable and default. Stops at a secret. */
export function unwrapSchema(schema: z.ZodType): z.ZodType {
  let current = schema;
  for (;;) {
    if (isSecret(current)) return current;
    const next = schemaDef(current).innerType;
    if (next === undefined) return current;
    current = next;
  }
}

/**
 * Describes a validation issue without repeating anything the client sent or a secret the schema
 * holds. Names the schema does not declare come from the client: they become `*`. The original
 * message can list the accepted values, so it is only used for a declared field that is not secret.
 * `whole` names what is validated, for an issue that belongs to no field.
 */
export function describeIssue(schema: z.ZodType, issue: z.core.$ZodIssue, whole = 'body'): string {
  let current: z.ZodType | undefined = declaredField(schema);
  const names: string[] = [];
  for (const segment of issue.path) {
    const def: SchemaDef | undefined = current === undefined ? undefined : schemaDef(current);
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
  const path = names.join('.') || whole;
  if (issue.code === 'unrecognized_keys') return `${path}: has unknown fields`;
  return `${path}: ${current === undefined ? 'is not valid' : issue.message}`;
}

/** The schema behind its wrappers, or nothing when it is secret or a pipe, which may hide one. */
function declaredField(schema: z.ZodType): z.ZodType | undefined {
  const inner = unwrapSchema(schema);
  return isSecret(inner) || schemaDef(inner).type === 'pipe' ? undefined : inner;
}
