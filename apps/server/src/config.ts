import { isAbsolute } from 'node:path';
import { z } from 'zod';

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

const PORT_MESSAGE = 'expected an integer between 1 and 65535';

const ip = z.union([z.ipv4(), z.ipv6()], { error: 'expected an IPv4 or IPv6 address' });

const port = z
  .string()
  .regex(/^\d{1,5}$/, { error: PORT_MESSAGE })
  .transform(Number)
  .refine((value) => value >= 1 && value <= 65535, { error: PORT_MESSAGE });

const count = (fallback: number, max = Number.MAX_SAFE_INTEGER) =>
  z
    .string()
    .regex(/^\d{1,15}$/, { error: 'expected a positive integer' })
    .transform(Number)
    .refine((value) => value >= 1, { error: 'expected a positive integer' })
    .refine((value) => value <= max, { error: `expected a positive integer of at most ${max}` })
    .default(fallback);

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

const ConfigSchema = z.object({
  ITS_HOSTED_API_HOST: ip.default('127.0.0.1'),
  ITS_HOSTED_API_PORT: port.default(8470),
  ITS_HOSTED_DATA_DIR: z
    .string()
    .refine((value) => isAbsolute(value), { error: 'expected an absolute path' })
    .default('/var/lib/its-hosted'),
  ITS_HOSTED_LOG_LEVEL: z
    .enum(LOG_LEVELS, { error: `expected one of ${LOG_LEVELS.join(', ')}` })
    .default('info'),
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
});

export type LogLevel = (typeof LOG_LEVELS)[number];

export interface Config {
  api: { host: string; port: number };
  dataDir: string;
  logLevel: LogLevel;
  sources: SourceLimits;
  builds: BuildConfig;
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
  return {
    api: { host: values.ITS_HOSTED_API_HOST, port: values.ITS_HOSTED_API_PORT },
    dataDir: values.ITS_HOSTED_DATA_DIR,
    logLevel: values.ITS_HOSTED_LOG_LEVEL,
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
  };
}
