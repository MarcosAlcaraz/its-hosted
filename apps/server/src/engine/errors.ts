/** Stable codes for engine failures. Messages never contain secret values. */
export type EngineErrorCode =
  | 'invalid_spec'
  | 'limit_exceeded'
  | 'not_owned'
  | 'not_found'
  | 'conflict'
  | 'unsafe_definition'
  | 'engine_failed';

export class EngineError extends Error {
  override readonly name = 'EngineError';

  constructor(
    readonly code: EngineErrorCode,
    message: string,
    readonly hint?: string,
  ) {
    super(message);
  }
}

export function isEngineError(value: unknown, code?: EngineErrorCode): value is EngineError {
  return value instanceof EngineError && (code === undefined || value.code === code);
}

export function notOwned(kind: string, idOrName: string): EngineError {
  return new EngineError(
    'not_owned',
    `${kind} ${idOrName} does not belong to this installation.`,
    "It's Hosted only changes objects it created.",
  );
}

export function notReleaseNetwork(name: string, app: string, release: string): EngineError {
  return new EngineError(
    'not_owned',
    `Network ${name} does not belong to release ${release} of app ${app}.`,
    'A service only joins the network created for its own release.',
  );
}

export function releaseNetworkReplaced(container: string): EngineError {
  return new EngineError(
    'conflict',
    `The release network of container ${container} was removed or replaced.`,
    'Remove the container, create the release network again and recreate the service.',
  );
}
