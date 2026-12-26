import { describeError } from '@its-hosted/contracts';

export type ClientErrorCode =
  /** There is no usable connection profile. */
  | 'profile'
  /** The token file is missing, open to other users or does not hold a token. */
  | 'token_file'
  /** The SSH host key is not known, or is not the one that was recorded. */
  | 'host_key'
  /** Any other reason why the tunnel could not be opened. */
  | 'ssh'
  /** The API could not be reached. The request was not sent, or it only reads. */
  | 'unreachable'
  /** A request that changes something was sent, and no answer says what became of it. */
  | 'answer_lost'
  /** The API answered with an error. */
  | 'refused'
  /** The answer of the API is not one this client knows. */
  | 'bad_answer'
  /** The arguments of a tool are not valid. */
  | 'arguments'
  /** The folder is not one that may be deployed. */
  | 'folder'
  /** The project cannot be deployed as it is. */
  | 'project'
  /** There is no such deploy in this client. */
  | 'not_found'
  /** The call took too long, and nothing was changed. */
  | 'too_slow'
  /** The client is stopping, or the call was cancelled. */
  | 'stopped';

/** Text this client did not write, kept apart from the message. */
export interface UntrustedText {
  /** What the text is, such as "output of the build". Fixed text. */
  source: string;
  text: string;
}

/**
 * An error for the person or agent that uses the client. The message and the hint are fixed text and checked names.
 * They never hold a token, the output of another program or a path of the project: that goes in `untrusted`.
 */
export class ClientError extends Error {
  override readonly name = 'ClientError';

  constructor(
    readonly code: ClientErrorCode,
    message: string,
    readonly hint?: string,
    readonly untrusted?: UntrustedText,
  ) {
    super(message);
  }
}

/** What may be said about an error nobody expected: its type and code, never its message, which can quote anything. */
export function unexpected(error: unknown): string {
  const { type, code } = describeError(error);
  return `Unexpected ${type}${code === undefined ? '' : ` (${code})`}.`;
}
