/** Codes a build can fail with, apart from `interrupted`. */
export type BuildErrorCode =
  'invalid_manifest' | 'not_found' | 'build_failed' | 'build_timeout' | 'low_disk';

/**
 * A build that could not be done. Messages are fixed texts or name only declared fields and names
 * that passed their own check: paths, output and errors of the builder never appear in them.
 */
export class BuildError extends Error {
  override readonly name = 'BuildError';

  constructor(
    readonly code: BuildErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** One image to build. Paths are absolute and were checked to be inside the uploaded source. */
export interface BuildJob {
  context: string;
  dockerfile: string;
  /** The tag of the image. */
  image: string;
  labels: Readonly<Record<string, string>>;
}

export interface BuildOptions {
  /** Aborts when the build is cancelled or the server stops. The builder then ends its process. */
  signal: AbortSignal;
  /** The builder's output, both streams, as it comes. Untrusted text. */
  onOutput: (chunk: Buffer) => void;
}

/** Turns a source folder into an image. The real one runs `docker buildx`; tests use a fake. */
export interface Builder {
  /** Makes sure the dedicated builder exists. Called before every build; cheap once it does. */
  prepare(options: BuildOptions): Promise<void>;
  /** Builds and loads the image. Throws `BuildError` with `build_failed` or `build_timeout`. */
  build(job: BuildJob, options: BuildOptions): Promise<{ imageId: string }>;
  /** Shrinks the build cache to its limit. */
  prune(signal: AbortSignal): Promise<void>;
}
