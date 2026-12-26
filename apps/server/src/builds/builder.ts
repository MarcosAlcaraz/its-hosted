/** Codes a build can fail with, apart from `interrupted`. */
export type BuildErrorCode =
  | 'invalid_manifest'
  | 'not_found'
  | 'build_failed'
  | 'build_timeout'
  | 'low_disk'
  | 'builder_conflict';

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
  /**
   * Aborts when the build is cancelled, the server stops or the build's deadline passes. The
   * builder then ends its process and throws the signal's reason.
   */
  signal: AbortSignal;
  /** The builder's output, both streams, as it comes. Untrusted text. */
  onOutput: (chunk: Buffer) => void;
}

/** The time limit of one build, from its first check of the builder to the prune after it. */
export interface Deadline {
  /**
   * Follows the signal it was started with, and aborts with a `BuildError` with `build_timeout`
   * when the time limit passes. Every call of the build uses it.
   */
  readonly signal: AbortSignal;
  /** Stops the timer. Call it once the build is done. */
  clear(): void;
}

/** What a build made. Both are digests of its content, so they can never name another image. */
export interface BuiltImage {
  /** The digest of the image's configuration, which is its id in Docker's classic image store. */
  imageId: string;
  /** The digest of its manifest, which is its id in Docker's containerd image store. Absent when not reported. */
  imageDigest?: string;
}

/** Turns a source folder into an image. The real one runs `docker buildx`; tests use a fake. */
export interface Builder {
  /**
   * Starts the time limit of one build. The preparation, the disk check, the build and the prune
   * after it share it, so together they never take longer than the limit.
   */
  startDeadline(signal: AbortSignal): Deadline;
  /**
   * Makes sure the dedicated builder exists and has the expected configuration. Called before
   * every build. Throws `BuildError` with `builder_conflict` when a builder with its name differs.
   */
  prepare(options: BuildOptions): Promise<void>;
  /**
   * Builds and loads the image. Throws `BuildError` with `build_failed`, or the reason of the
   * aborted signal, such as `build_timeout`.
   */
  build(job: BuildJob, options: BuildOptions): Promise<BuiltImage>;
  /**
   * Shrinks the build cache to its limit, after checking the builder like `prepare`. Never creates
   * the builder or its BuildKit container, so it pulls no image: without them it does nothing.
   */
  prune(signal: AbortSignal): Promise<void>;
  /**
   * Ends what a previous server process left running, such as a build that outlived a crash, and
   * resolves once it has ended. Called once at start, before any build.
   */
  recover(signal: AbortSignal): Promise<void>;
}
