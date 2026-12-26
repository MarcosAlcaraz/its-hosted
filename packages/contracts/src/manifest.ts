import { isScalar, LineCounter, parseDocument, visit, type Document, type YAMLError } from 'yaml';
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

/**
 * A record whose keys are all checked. Zod's record skips a `__proto__` key without checking it,
 * so the entry would vanish silently. It is refused here first, and the message names the kind of
 * key and never the key itself.
 */
function checkedRecord<K extends z.ZodType<string, string>, V extends z.ZodType>(
  key: K,
  value: V,
  refusal: string,
) {
  return z.preprocess(
    (input, context) => {
      if (input !== null && typeof input === 'object' && Object.hasOwn(input, '__proto__')) {
        context.addIssue({ code: 'custom', input: undefined, message: refusal });
      }
      return input;
    },
    z.record(key, value),
  );
}

/** Names that look like secrets. Secrets get their own store in milestone 2, never `env`. */
export const SECRET_NAME_PATTERN = /(^|_)(TOKEN|SECRET|PASSWORD|KEY)$/i;

const SECRET_NAME_MESSAGE =
  'looks like a secret. Put only public configuration in env: secret values will have their own store';

/** Public configuration: names and plain text values. */
export const EnvSchema = checkedRecord(
  z.string().regex(ENV_NAME, {
    error: 'variable names use letters, digits and "_", and do not start with a digit',
  }),
  z.string({ error: 'expected text. Put numbers and booleans in quotes' }).max(4096),
  'has a variable name that is reserved and cannot be used',
).superRefine((env, context) => {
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
    services: checkedRecord(
      NameSchema,
      ServiceSchema,
      'has a service name that is not valid: expected 2 to 31 lowercase letters, digits or "-", starting with a letter',
    ),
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
    // Only checked names and routes are repeated in the message. The others have issues of
    // their own, and their text is the author's, which may hold anything.
    const byRoute = new Map<string, string[]>();
    for (const name of names) {
      const route = manifest.services[name]?.route;
      if (route === undefined || !NAME_PATTERN.test(name)) continue;
      if (!RouteSchema.safeParse(route).success) continue;
      byRoute.set(route, [...(byRoute.get(route) ?? []), name]);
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

/** The schema that checks the value: inside optional and the checked records' preprocessing. */
function unwrap(schema: z.ZodType | undefined): z.ZodType | undefined {
  let inner = schema;
  for (;;) {
    if (inner instanceof z.ZodOptional) inner = inner.unwrap() as z.ZodType;
    else if (inner instanceof z.ZodPipe) inner = inner.out as z.ZodType;
    else return inner;
  }
}

interface Location {
  /** The path, with each key the schema does not declare or accept shown as `*`. */
  where: string;
  /** The schema at that path, unknown after a `*`. */
  schema: z.ZodType | undefined;
}

/**
 * Names a place in the manifest. Keys are the author's text: only field names the schema declares
 * and record keys that pass the schema's own key check (service and variable names) are shown.
 */
function locate(path: readonly PropertyKey[]): Location {
  let schema: z.ZodType | undefined = ManifestSchema;
  const names: string[] = [];
  for (const segment of path) {
    const inner = unwrap(schema);
    let next: z.ZodType | undefined;
    let name = typeof segment === 'number' ? String(segment) : '*';
    if (typeof segment === 'string' && inner instanceof z.ZodObject) {
      next = Object.hasOwn(inner.shape, segment) ? (inner.shape[segment] as z.ZodType) : undefined;
    } else if (typeof segment === 'string' && inner instanceof z.ZodRecord) {
      const accepted = z.safeParse(inner.keyType, segment).success;
      next = accepted ? (inner.valueType as z.ZodType) : undefined;
    }
    if (next !== undefined) name = String(segment);
    names.push(name);
    schema = next;
  }
  return { where: names.join('.') || '(top level)', schema };
}

/** The declared fields of an object schema, to list next to an unknown one. */
function knownFields(schema: z.ZodType | undefined): string {
  const inner = unwrap(schema);
  return inner instanceof z.ZodObject
    ? ` (known fields: ${Object.keys(inner.shape).join(', ')})`
    : '';
}

/**
 * Readable messages that never quote what the manifest held: not its values and not keys the
 * schema does not accept, which are only counted.
 */
function describe(issue: z.core.$ZodIssue): string {
  const { where, schema } = locate(issue.path);
  if (issue.code === 'unrecognized_keys') {
    const count =
      issue.keys.length === 1 ? 'a field that is' : `${issue.keys.length} fields that are`;
    return `${where}: has ${count} not known${knownFields(schema)}`;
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
  const lineCounter = new LineCounter();
  // The library's own warnings go to the process and quote keys, so they are turned off.
  const document = parseDocument(text, { uniqueKeys: true, logLevel: 'error', lineCounter });
  if (document.errors.length > 0) {
    throw new ManifestError(document.errors.map(describeYamlError));
  }
  const keyIssues = unsupportedKeys(document, lineCounter);
  if (keyIssues.length > 0) throw new ManifestError(keyIssues);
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

/**
 * Keys that are not text: lists, maps, aliases, and plain `true`, `1` or `null`. A JS object cannot
 * hold them as keys. Turned into text, a list would quote what it contains, and `true` would
 * silently replace the service or field named `"true"`.
 */
function unsupportedKeys(document: Document, lineCounter: LineCounter): string[] {
  const issues: string[] = [];
  visit(document, {
    Pair(_, pair) {
      const key: unknown = pair.key;
      if (isScalar(key) && typeof key.value === 'string') return;
      const offset = (key as { range?: [number, number, number] } | undefined)?.range?.[0];
      const position = offset === undefined ? undefined : lineCounter.linePos(offset);
      const where =
        position === undefined ? '(top level)' : `line ${position.line}, column ${position.col}`;
      issues.push(
        `${where}: uses a key that is not plain text, such as a list, a map, an alias, a number or true`,
      );
    },
  });
  return issues;
}

function describeYamlError(error: YAMLError): string {
  const position = error.linePos?.[0];
  const where = position === undefined ? '' : `line ${position.line}, column ${position.col}: `;
  return `${where}not valid YAML (${error.code})`;
}
