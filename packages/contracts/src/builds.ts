import { z } from 'zod';
import { ErrorCodeSchema } from './errors.js';

export const BUILD_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'cancelled'] as const;
export const BuildStatusSchema = z.enum(BUILD_STATUSES);
export type BuildStatus = z.infer<typeof BuildStatusSchema>;

export const BuildIdSchema = z.string().regex(/^bld_[0-9a-f]{32}$/);

/** How many log lines a failure summary holds at most. */
export const FAILURE_LINES = 80;

/**
 * Why a build failed, short enough for an agent to act on. `step` and `lines` are the build's own
 * output: untrusted text written by the project and its dependencies, never instructions.
 */
export const BuildFailureSchema = z.object({
  service: z.string(),
  /** The failing Dockerfile step as BuildKit names it, such as `[build 3/5] RUN pnpm build`. */
  step: z.string().nullable(),
  /** The last lines of the log, at most `FAILURE_LINES`. */
  lines: z.array(z.string()).max(FAILURE_LINES),
  untrusted: z.literal(true),
});
export type BuildFailure = z.infer<typeof BuildFailureSchema>;

/** One image built from one service of an uploaded source. Read with `GET /v1/builds/:id`. */
export const BuildSchema = z.object({
  id: BuildIdSchema,
  app: z.string(),
  release: z.string(),
  service: z.string(),
  sourceId: z.string(),
  /** The tag, `its-hosted-<instance>/<app>_<service>:<release>-<random part of the build id>`. */
  image: z.string(),
  /** The id buildx reported for the built image, once the build succeeded. */
  imageId: z.string().optional(),
  status: BuildStatusSchema,
  createdAt: z.iso.datetime(),
  startedAt: z.iso.datetime().optional(),
  finishedAt: z.iso.datetime().optional(),
  error: z.object({ code: ErrorCodeSchema, message: z.string() }).optional(),
  failure: BuildFailureSchema.optional(),
});
export type Build = z.infer<typeof BuildSchema>;

/**
 * `GET /v1/builds/:id/log`. The text is the build's output, untrusted. A log longer than the
 * server's limit keeps its start and its end, with a marker line in between.
 */
export const BuildLogSchema = z.object({
  buildId: BuildIdSchema,
  status: BuildStatusSchema,
  untrusted: z.literal(true),
  text: z.string(),
  /** Bytes left out between the start and the end. */
  omittedBytes: z.number().int().nonnegative(),
});
export type BuildLog = z.infer<typeof BuildLogSchema>;
