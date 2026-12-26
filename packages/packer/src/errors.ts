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
