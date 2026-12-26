export type PackErrorCode =
  /** The folder is missing or is not a directory. */
  | 'not_a_folder'
  /** Links are refused instead of resolved. */
  | 'links'
  /** Sockets, pipes and devices cannot be uploaded. */
  | 'special_files'
  /** Nothing is left after the exclusions. */
  | 'empty'
  /** A file changed between selection and packing. */
  | 'changed'
  /** The file system refused to list, inspect or read a file or folder. */
  | 'unreadable';

/** How many paths an error lists. */
export const LISTED_PATHS = 10;

/**
 * The project cannot be packed. The message is fixed text chosen by the packer and never contains
 * a file name. File names are untrusted: they may hold control characters, misleading instructions
 * or sensitive text. The first ones with the problem are kept apart in `paths`, as structured data
 * that a client must present as untrusted text, escaped, and never as part of the message.
 */
export class PackError extends Error {
  override readonly name = 'PackError';
  readonly code: PackErrorCode;
  /** The first paths with the problem, relative to the project folder. Untrusted text. */
  readonly paths: readonly string[];

  constructor(code: PackErrorCode, message: string, paths: readonly string[] = []) {
    super(message);
    this.code = code;
    this.paths = Object.freeze(paths.slice(0, LISTED_PATHS));
  }
}

/** What was selected or opened is no longer at its place. */
export function changed(...paths: string[]): PackError {
  return new PackError('changed', 'A file changed while it was packed. Pack again.', paths);
}

/** Error codes such as `EACCES`: fixed text set by the system, safe to show. */
const SYSTEM_CODE = /^E[A-Z0-9]{1,15}$/;

/**
 * A failed file-system call as a `PackError` with fixed text. The system's own message quotes the
 * full path, and the original error is not kept as a cause for the same reason. Only the path
 * relative to the project folder is kept, apart in `paths`. A `PackError` is returned as it is.
 */
export function fileSystemError(path: string, error: unknown): PackError {
  if (error instanceof PackError) return error;
  const code = (error as { code?: unknown } | null)?.code;
  const reason = typeof code === 'string' && SYSTEM_CODE.test(code) ? ` (${code})` : '';
  return new PackError(
    'unreadable',
    `A file or folder of the project could not be read${reason}. Check its permissions, or ignore it.`,
    [path],
  );
}

/** Runs a file-system call on `path`, relative to the project folder, translating its failure. */
export async function onPath<T>(path: string, action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    throw fileSystemError(path, error);
  }
}
