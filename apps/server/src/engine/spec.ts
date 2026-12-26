import { z } from 'zod';
import { EngineError } from './errors.js';

/**
 * Names of apps, releases and services: lowercase letters, digits and inner dashes. They become parts of Docker
 * object names and DNS aliases, so they are kept short and simple.
 */
export const NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

const IMAGE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._\-/:@]{0,254}$/;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export const MIN_MEMORY_MIB = 16;
export const MIN_CPUS = 0.01;
export const MIN_PIDS = 16;

const name = z.string().regex(NAME_PATTERN, 'must be lowercase letters, digits and inner dashes');
const noNul = (value: string) => !value.includes('\0');

const resourcesSchema = z.strictObject({
  memoryMiB: z.number().int().min(MIN_MEMORY_MIB).optional(),
  cpus: z.number().finite().min(MIN_CPUS).optional(),
  pids: z.number().int().min(MIN_PIDS).optional(),
});

/**
 * A service as callers describe it. It has no field for raw Docker options, so unsafe settings cannot be expressed.
 * Unknown keys are refused at runtime as well.
 */
export const serviceSpecSchema = z.strictObject({
  app: name,
  release: name,
  service: name,
  image: z.string().regex(IMAGE_PATTERN, 'must be an image reference'),
  command: z.array(z.string().max(4096).refine(noNul, 'must not contain NUL')).max(64).optional(),
  env: z
    .record(
      z.string().regex(ENV_KEY_PATTERN, 'must be a valid variable name'),
      z.string().max(32_768).refine(noNul, 'must not contain NUL'),
    )
    .refine((env) => Object.keys(env).length <= 100, 'must have at most 100 variables')
    .optional(),
  port: z.number().int().min(1).max(65_535).optional(),
  resources: resourcesSchema.optional(),
});

export const networkScopeSchema = z.strictObject({ app: name, release: name });

export type ServiceSpec = z.input<typeof serviceSpecSchema>;
export type ServiceResources = z.input<typeof resourcesSchema>;

export interface ResourceLimits {
  memoryMiB: number;
  cpus: number;
  pids: number;
}

export const DEFAULT_RESOURCES: Readonly<ResourceLimits> = Object.freeze({
  memoryMiB: 512,
  cpus: 1,
  pids: 256,
});

export const DEFAULT_MAXIMUMS: Readonly<ResourceLimits> = Object.freeze({
  memoryMiB: 2048,
  cpus: 2,
  pids: 1024,
});

/** Validates an untrusted service description. Error messages name declared fields, never values or keys the caller chose. */
export function parseServiceSpec(input: unknown): z.output<typeof serviceSpecSchema> {
  return parseWith(serviceSpecSchema, input, 'service');
}

export function parseNetworkScope(input: unknown): z.output<typeof networkScopeSchema> {
  return parseWith(networkScopeSchema, input, 'network');
}

export const MAX_STOP_TIMEOUT_SECONDS = 600;

export function checkStopTimeout(seconds: number): void {
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > MAX_STOP_TIMEOUT_SECONDS) {
    throw new EngineError(
      'invalid_spec',
      `The stop timeout must be 0 to ${MAX_STOP_TIMEOUT_SECONDS} seconds.`,
    );
  }
}

/** The path of an issue. Every name in it is a field of the schema, except the keys of `env`. */
function describePath(path: readonly PropertyKey[]): string {
  return path.map((part, index) => (index > 0 && path[0] === 'env' ? '*' : String(part))).join('.');
}

function parseWith<T extends z.ZodType>(schema: T, input: unknown, subject: string): z.output<T> {
  const result = schema.safeParse(input);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => {
      const path = describePath(issue.path);
      // Unknown and invalid keys are the caller's text: they could be a secret sent in the wrong place.
      if (issue.code === 'unrecognized_keys') {
        return `${path || subject}: has unsupported options`;
      }
      return `${path || subject}: ${issue.message}`;
    });
    throw new EngineError('invalid_spec', `Invalid ${subject}: ${problems.join('; ')}.`);
  }
  return result.data;
}
