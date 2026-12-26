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
});

export type LogLevel = (typeof LOG_LEVELS)[number];

export interface Config {
  api: { host: string; port: number };
  dataDir: string;
  logLevel: LogLevel;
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
  };
}
