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
  | 'changed';

/** How many paths an error lists. */
export const LISTED_PATHS = 10;

/**
 * The project cannot be packed. The paths are the developer's own and never leave their machine:
 * the MCP client shows them to the agent so it can fix the project.
 */
export class PackError extends Error {
  override readonly name = 'PackError';
  readonly code: PackErrorCode;
  /** The first paths with the problem, relative to the project folder. */
  readonly paths: readonly string[];

  constructor(code: PackErrorCode, message: string, paths: readonly string[] = []) {
    const listed = paths.slice(0, LISTED_PATHS);
    super(listed.length === 0 ? message : `${message} First: ${listed.join(', ')}.`);
    this.code = code;
    this.paths = listed;
  }
}
