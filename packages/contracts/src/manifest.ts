import { parseDocument, type YAMLError } from 'yaml';
import { z } from 'zod';

/** The file at the root of a project that describes the app. */
export const MANIFEST_FILE = 'its-hosted.yaml';

export const MIN_SERVICES = 1;
export const MAX_SERVICES = 5;

/** App and service names. They become parts of Docker object names and addresses. */
export const NAME_PATTERN = /^[a-z][a-z0-9-]{1,30}$/;

export const NameSchema = z.string().regex(NAME_PATTERN, {
  error: 'expected 2 to 31 lowercase letters, digits or "-", starting with a letter',
});

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** Names that look like secrets. Secrets get their own store in milestone 2, never `env`. */
export const SECRET_NAME_PATTERN = /(^|_)(TOKEN|SECRET|PASSWORD|KEY)$/i;

const SECRET_NAME_MESSAGE =
  'looks like a secret. Put only public configuration in env: secret values will have their own store';

/** Public configuration: names and plain text values. */
export const EnvSchema = z
  .record(
    z.string().regex(ENV_NAME, {
      error: 'variable names use letters, digits and "_", and do not start with a digit',
    }),
    z.string({ error: 'expected text. Put numbers and booleans in quotes' }).max(4096),
  )
  .superRefine((env, context) => {
    for (const name of Object.keys(env)) {
      // The message names the variable and never repeats its value.
      if (SECRET_NAME_PATTERN.test(name)) {
        context.addIssue({ code: 'custom', path: [name], message: SECRET_NAME_MESSAGE });
      }
    }
  });

/**
 * A path inside the project, written with `/`. It cannot be absolute or leave the project with
 * `..`, so a manifest can never point a build at files outside the uploaded source.
 */
export const RelativePathSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (value) =>
      !value.startsWith('/') &&
      !value.includes('\\') &&
      !value.includes('\0') &&
      value.split('/').every((segment) => segment !== '..'),
    { error: 'expected a path inside the project, with "/" and without ".."' },
  );

const ROUTE_PATTERN = /^\/(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*)?$/;

/** An HTTP path prefix such as `/` or `/api`. */
export const RouteSchema = z
  .string()
  .max(200)
  .regex(ROUTE_PATTERN, { error: 'expected a path such as "/" or "/api"' });

/** An HTTP path such as `/healthz`. */
export const HealthPathSchema = z
  .string()
  .max(200)
  .regex(/^\/[A-Za-z0-9._~\-/]*$/, { error: 'expected a path such as "/healthz"' });

/** Requested limits. The server applies its defaults and refuses values above its maximums. */
export const ResourcesSchema = z.strictObject({
  memoryMiB: z.number().int().min(16).optional(),
  cpus: z.number().finite().min(0.01).optional(),
  pids: z.number().int().min(16).optional(),
});

export const ServiceSchema = z
  .strictObject({
    /** The build context, relative to the project folder. */
    path: RelativePathSchema,
    /** The Dockerfile, relative to `path`. */
    dockerfile: RelativePathSchema,
    port: z.number().int().min(1).max(65535).optional(),
    route: RouteSchema.optional(),
    health: HealthPathSchema.optional(),
    resources: ResourcesSchema.optional(),
    env: EnvSchema.optional(),
  })
  .superRefine((service, context) => {
    for (const field of ['route', 'health'] as const) {
      if (service[field] !== undefined && service.port === undefined) {
        context.addIssue({ code: 'custom', path: [field], message: 'needs a port' });
      }
    }
  });

export const ManifestSchema = z
  .strictObject({
    name: NameSchema,
    env: EnvSchema.optional(),
    services: z.record(NameSchema, ServiceSchema),
  })
  .superRefine((manifest, context) => {
    const names = Object.keys(manifest.services);
    if (names.length < MIN_SERVICES || names.length > MAX_SERVICES) {
      context.addIssue({
        code: 'custom',
        path: ['services'],
        message: `expected ${MIN_SERVICES} to ${MAX_SERVICES} services, found ${names.length}`,
      });
    }
    const byRoute = new Map<string, string[]>();
    for (const name of names) {
      const route = manifest.services[name]?.route;
      if (route !== undefined) byRoute.set(route, [...(byRoute.get(route) ?? []), name]);
    }
    for (const [route, owners] of byRoute) {
      if (owners.length > 1) {
        context.addIssue({
          code: 'custom',
          path: ['services'],
          message: `route "${route}" is used by ${owners.join(' and ')}. Each route belongs to one service`,
        });
      }
    }
  });

export type Manifest = z.infer<typeof ManifestSchema>;
export type Service = z.infer<typeof ServiceSchema>;

/** A manifest that cannot be used. Each issue names a field and never repeats a value. */
export class ManifestError extends Error {
  override readonly name = 'ManifestError';
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super([`${MANIFEST_FILE} is not valid:`, ...issues.map((issue) => `  ${issue}`)].join('\n'));
    this.issues = issues;
  }
}

function describePath(path: readonly PropertyKey[]): string {
  return path.map(String).join('.') || '(top level)';
}

/** Readable messages that never quote what the field held. */
function describe(issue: z.core.$ZodIssue): string {
  const where = describePath(issue.path);
  if (issue.code === 'unrecognized_keys') {
    return issue.keys
      .map((key) => `${describePath([...issue.path, key])}: is not a known field`)
      .join('\n  ');
  }
  if (issue.code === 'invalid_key') {
    return `${where}: is not a valid name: ${issue.issues[0]?.message ?? 'not valid'}`;
  }
  if (issue.code === 'invalid_type' && issue.message.includes('received undefined')) {
    return `${where}: is required`;
  }
  return `${where}: ${issue.message}`;
}

/**
 * Parses and validates the text of `its-hosted.yaml`. Throws `ManifestError` with one line per
 * problem. YAML errors give the line and column, not the text around them, which may hold a value.
 */
export function parseManifest(text: string): Manifest {
  const document = parseDocument(text, { uniqueKeys: true });
  if (document.errors.length > 0) {
    throw new ManifestError(document.errors.map(describeYamlError));
  }
  let value: unknown;
  try {
    value = document.toJS({ maxAliasCount: 20 });
  } catch {
    // The only failure left after parsing: aliases that expand too much.
    throw new ManifestError(['(top level): uses too many YAML aliases']);
  }
  const parsed = ManifestSchema.safeParse(value ?? {}, { reportInput: false });
  if (!parsed.success) {
    throw new ManifestError(parsed.error.issues.map(describe));
  }
  return parsed.data;
}

function describeYamlError(error: YAMLError): string {
  const position = error.linePos?.[0];
  const where = position === undefined ? '' : `line ${position.line}, column ${position.col}: `;
  return `${where}not valid YAML (${error.code})`;
}
