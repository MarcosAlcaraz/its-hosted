import { isAbsolute } from 'node:path';
import { z } from 'zod';
import {
  inSubnet,
  isAdminSocketPath,
  isListenerAddress,
  isPrivateBindAddress,
  parseSubnet,
  type GatewaySettings,
} from './gateway/config.js';
import { PORT_RANGE_MESSAGE, parsePortRange, type PortRange } from './gateway/ports.js';

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

const PORT_MESSAGE = 'expected an integer between 1 and 65535';

/** Docker's rule for container names. */
const CONTAINER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

const ip = z.union([z.ipv4(), z.ipv6()], { error: 'expected an IPv4 or IPv6 address' });

/** `0.0.0.0` and `::` mean every interface, including the app networks the gateway joins. */
const listenerAddress = ip.refine(isListenerAddress, {
  error: 'expected a specific IP address, not 0.0.0.0 or ::',
});

/**
 * Docker publishes an IPv6 address other than loopback through its proxy, which connects from the edge address, so
 * the gateway would close every client's connection. Refused until IPv6 publishing keeps clients' addresses.
 */
const privateBindAddress = ip.superRefine((value, context) => {
  if (!isListenerAddress(value)) {
    context.addIssue({
      code: 'custom',
      message: 'expected a specific IP address, not 0.0.0.0 or ::',
    });
  } else if (!isPrivateBindAddress(value)) {
    context.addIssue({
      code: 'custom',
      message:
        'expected an IPv4 address or ::1; the gateway cannot serve clients on other IPv6 addresses',
    });
  }
});

const subnet = z.string().refine((value) => parseSubnet(value) !== undefined, {
  error: 'expected a subnet such as 10.237.10.0/24',
});

const port = z
  .string()
  .regex(/^\d{1,5}$/, { error: PORT_MESSAGE })
  .transform(Number)
  .refine((value) => value >= 1 && value <= 65535, { error: PORT_MESSAGE });

const absolutePath = z
  .string()
  .refine((value) => isAbsolute(value), { error: 'expected an absolute path' });

const portRange = z.string().transform((value, context) => {
  const range = parsePortRange(value);
  if (range === undefined) {
    context.addIssue({ code: 'custom', message: PORT_RANGE_MESSAGE });
    return z.NEVER;
  }
  return range;
});

const positiveInteger = (max = Number.MAX_SAFE_INTEGER) =>
  z
    .string()
    .regex(/^\d{1,15}$/, { error: 'expected a positive integer' })
    .transform(Number)
    .refine((value) => value >= 1, { error: 'expected a positive integer' })
    .refine((value) => value <= max, { error: `expected a positive integer of at most ${max}` });

const count = (fallback: number, max?: number) => positiveInteger(max).default(fallback);

/**
 * The longest build time limit. Node runs a timer set to more than 2^31 - 1 ms after about 1 ms,
 * so a longer limit would end every build at once.
 */
export const MAX_BUILD_TIMEOUT_SECONDS = Math.floor((2 ** 31 - 1) / 1000);

/** A positive decimal number, such as `2` or `1.5`. */
const decimal = (fallback: number) =>
  z
    .string()
    .regex(/^\d{1,6}(\.\d{1,3})?$/, { error: 'expected a positive number' })
    .transform(Number)
    .refine((value) => value > 0, { error: 'expected a positive number' })
    .default(fallback);

const MIB = 1024 * 1024;

/** Defaults for uploaded sources. */
export const DEFAULT_SOURCE_LIMITS = Object.freeze({
  maxUploadBytes: 500 * MIB,
  maxExtractedBytes: 2048 * MIB,
  maxFiles: 50_000,
});

/** Defaults for image builds. */
export const DEFAULT_BUILD_SETTINGS = Object.freeze({
  concurrency: 1,
  cpus: 2,
  memoryMiB: 2048,
  timeoutSeconds: 15 * 60,
  cacheMaxMiB: 10 * 1024,
  minFreeDiskMiB: 5 * 1024,
});

/** The part of the server's memory that apps may use together, unless `ITS_HOSTED_APPS_MEMORY_MIB` is set. */
export const DEFAULT_APPS_MEMORY_SHARE = 0.75;

/** Outside the default range of the private ports of apps. */
export const DEFAULT_PANEL_PORT = 8471;

const ConfigSchema = z.object({
  ITS_HOSTED_API_HOST: ip.default('127.0.0.1'),
  ITS_HOSTED_API_PORT: port.default(8470),
  ITS_HOSTED_DATA_DIR: absolutePath.default('/var/lib/its-hosted'),
  ITS_HOSTED_LOG_LEVEL: z
    .enum(LOG_LEVELS, { error: `expected one of ${LOG_LEVELS.join(', ')}` })
    .default('info'),
  ITS_HOSTED_PRIVATE_PORTS: portRange.default({ first: 20_000, last: 20_099 }),
  // The gateway is used only when its admin socket is set, as `deploy/compose.yaml` does.
  ITS_HOSTED_GATEWAY_SOCKET: z
    .string()
    .refine(isAdminSocketPath, {
      error: 'expected an absolute path of letters, digits, dots, dashes and underscores',
    })
    .optional(),
  ITS_HOSTED_GATEWAY_EDGE_ADDRESS: listenerAddress.default('10.237.10.2'),
  ITS_HOSTED_GATEWAY_CONTROL_ADDRESS: listenerAddress.default('10.237.11.2'),
  ITS_HOSTED_GATEWAY_PROBE_PORT: port.default(8480),
  // Caddy's container, which the server joins to release networks. `deploy/compose.yaml` sets it.
  ITS_HOSTED_GATEWAY_CONTAINER: z
    .string()
    .regex(CONTAINER_NAME, { error: 'expected a container name' })
    .optional(),
  // Where the private ports are published, and the edge network. They decide which clients the gateway refuses.
  ITS_HOSTED_PRIVATE_BIND: privateBindAddress.default('127.0.0.1'),
  ITS_HOSTED_EDGE_SUBNET: subnet.default('10.237.10.0/24'),
  // The server's own address on `control`, where only the gateway reaches the panel. No panel without it.
  ITS_HOSTED_SERVER_CONTROL_ADDRESS: listenerAddress.optional(),
  ITS_HOSTED_PANEL_PORT: port.default(DEFAULT_PANEL_PORT),
  ITS_HOSTED_SOURCE_MAX_BYTES: count(DEFAULT_SOURCE_LIMITS.maxUploadBytes),
  ITS_HOSTED_SOURCE_MAX_EXTRACTED_BYTES: count(DEFAULT_SOURCE_LIMITS.maxExtractedBytes),
  ITS_HOSTED_SOURCE_MAX_FILES: count(DEFAULT_SOURCE_LIMITS.maxFiles),
  ITS_HOSTED_BUILD_CONCURRENCY: count(DEFAULT_BUILD_SETTINGS.concurrency),
  ITS_HOSTED_BUILD_CPUS: decimal(DEFAULT_BUILD_SETTINGS.cpus),
  ITS_HOSTED_BUILD_MEMORY_MIB: count(DEFAULT_BUILD_SETTINGS.memoryMiB),
  ITS_HOSTED_BUILD_TIMEOUT_SECONDS: count(
    DEFAULT_BUILD_SETTINGS.timeoutSeconds,
    MAX_BUILD_TIMEOUT_SECONDS,
  ),
  ITS_HOSTED_BUILD_CACHE_MAX_MIB: count(DEFAULT_BUILD_SETTINGS.cacheMaxMiB),
  ITS_HOSTED_BUILD_MIN_FREE_DISK_MIB: count(DEFAULT_BUILD_SETTINGS.minFreeDiskMiB),
  // Without it, the budget is a share of the server's memory (`DEFAULT_APPS_MEMORY_SHARE`).
  ITS_HOSTED_APPS_MEMORY_MIB: positiveInteger().optional(),
});

export type LogLevel = (typeof LOG_LEVELS)[number];

export interface Config {
  api: { host: string; port: number };
  dataDir: string;
  logLevel: LogLevel;
  privatePorts: PortRange;
  /** `null` when no gateway is configured. */
  gateway: GatewaySettings | null;
  /** `null` without a gateway or an address of the server on `control`. */
  panel: PanelConfig | null;
  sources: SourceLimits;
  builds: BuildConfig;
  /** The most memory all apps may use together. `null` for the default share of the server's memory. */
  appsMemoryMiB: number | null;
}

/** The panel's listener. The gateway publishes it on the private bind, with the same port. */
export interface PanelConfig {
  host: string;
  port: number;
  /** Where the owner opens it. */
  url: string;
}

/** How images are built. */
export interface BuildConfig {
  /** Builds that run at the same time. */
  concurrency: number;
  /** CPUs and memory of the builder. */
  cpus: number;
  memoryMiB: number;
  /** Longest time a build may take. */
  timeoutSeconds: number;
  /** The build cache is pruned to this size after each build. */
  cacheMaxMiB: number;
  /** Builds are refused with less free disk than this. */
  minFreeDiskMiB: number;
}

/** Limits for one uploaded archive. */
export interface SourceLimits {
  /** Compressed size of the upload. */
  maxUploadBytes: number;
  /** Sum of the extracted file sizes. */
  maxExtractedBytes: number;
  /** Files and folders in the archive. */
  maxFiles: number;
}

export interface ConfigIssue {
  variable: string;
  message: string;
}

/** Raised for an invalid configuration. Names the variables; never repeats their values. */
export class ConfigError extends Error {
  readonly issues: readonly ConfigIssue[];

  constructor(issues: readonly ConfigIssue[]) {
    super(
      ['Invalid configuration:', ...issues.map((i) => `  ${i.variable}: ${i.message}`)].join('\n'),
    );
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

/** Reads the configuration from environment variables. Empty values count as unset. */
export function loadConfig(env: Readonly<Record<string, string | undefined>>): Config {
  const input: Record<string, string> = {};
  for (const key of Object.keys(ConfigSchema.shape)) {
    const value = env[key];
    if (value !== undefined && value !== '') input[key] = value;
  }
  const parsed = ConfigSchema.safeParse(input, { reportInput: false });
  if (!parsed.success) {
    throw new ConfigError(
      parsed.error.issues.map((issue) => ({
        variable: String(issue.path[0] ?? 'environment'),
        message: issue.message,
      })),
    );
  }
  const values = parsed.data;
  if (
    values.ITS_HOSTED_GATEWAY_SOCKET !== undefined &&
    !inSubnet(values.ITS_HOSTED_GATEWAY_EDGE_ADDRESS, values.ITS_HOSTED_EDGE_SUBNET)
  ) {
    throw new ConfigError([
      {
        variable: 'ITS_HOSTED_GATEWAY_EDGE_ADDRESS',
        message: 'expected an address inside ITS_HOSTED_EDGE_SUBNET',
      },
    ]);
  }
  const panel = panelConfig(values);
  return {
    api: { host: values.ITS_HOSTED_API_HOST, port: values.ITS_HOSTED_API_PORT },
    dataDir: values.ITS_HOSTED_DATA_DIR,
    logLevel: values.ITS_HOSTED_LOG_LEVEL,
    privatePorts: values.ITS_HOSTED_PRIVATE_PORTS,
    panel,
    gateway:
      values.ITS_HOSTED_GATEWAY_SOCKET === undefined
        ? null
        : {
            adminSocket: values.ITS_HOSTED_GATEWAY_SOCKET,
            edgeAddress: values.ITS_HOSTED_GATEWAY_EDGE_ADDRESS,
            controlAddress: values.ITS_HOSTED_GATEWAY_CONTROL_ADDRESS,
            probePort: values.ITS_HOSTED_GATEWAY_PROBE_PORT,
            privateBind: values.ITS_HOSTED_PRIVATE_BIND,
            edgeSubnet: values.ITS_HOSTED_EDGE_SUBNET,
            ...(panel === null ? {} : { panel: { address: panel.host, port: panel.port } }),
            ...(values.ITS_HOSTED_GATEWAY_CONTAINER === undefined
              ? {}
              : { container: values.ITS_HOSTED_GATEWAY_CONTAINER }),
          },
    sources: {
      maxUploadBytes: values.ITS_HOSTED_SOURCE_MAX_BYTES,
      maxExtractedBytes: values.ITS_HOSTED_SOURCE_MAX_EXTRACTED_BYTES,
      maxFiles: values.ITS_HOSTED_SOURCE_MAX_FILES,
    },
    builds: {
      concurrency: values.ITS_HOSTED_BUILD_CONCURRENCY,
      cpus: values.ITS_HOSTED_BUILD_CPUS,
      memoryMiB: values.ITS_HOSTED_BUILD_MEMORY_MIB,
      timeoutSeconds: values.ITS_HOSTED_BUILD_TIMEOUT_SECONDS,
      cacheMaxMiB: values.ITS_HOSTED_BUILD_CACHE_MAX_MIB,
      minFreeDiskMiB: values.ITS_HOSTED_BUILD_MIN_FREE_DISK_MIB,
    },
    appsMemoryMiB: values.ITS_HOSTED_APPS_MEMORY_MIB ?? null,
  };
}

/** The panel needs the gateway, which publishes it, and a port that nothing else uses. */
function panelConfig(values: z.output<typeof ConfigSchema>): PanelConfig | null {
  const host = values.ITS_HOSTED_SERVER_CONTROL_ADDRESS;
  const port = values.ITS_HOSTED_PANEL_PORT;
  if (values.ITS_HOSTED_GATEWAY_SOCKET === undefined || host === undefined) return null;
  const apps = values.ITS_HOSTED_PRIVATE_PORTS;
  const refuse = (message: string): never => {
    throw new ConfigError([{ variable: 'ITS_HOSTED_PANEL_PORT', message }]);
  };
  if (port >= apps.first && port <= apps.last) {
    refuse('expected a port outside ITS_HOSTED_PRIVATE_PORTS');
  }
  if (port === values.ITS_HOSTED_API_PORT) {
    refuse('expected another port than the one of the API inside the server');
  }
  const bind = values.ITS_HOSTED_PRIVATE_BIND;
  return { host, port, url: `http://${bind.includes(':') ? `[${bind}]` : bind}:${port}/` };
}
