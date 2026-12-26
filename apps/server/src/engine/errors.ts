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

/** A network the gateway would join is not the release network of the app and release that route to it. */
export function notUpstreamNetwork(id: string): EngineError {
  return new EngineError(
    'not_owned',
    `Network ${id} is not the release network of the app and release that use it.`,
    "It's Hosted only joins the gateway to an app's own release networks.",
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

export function engineSettled(): EngineError {
  return new EngineError(
    'engine_failed',
    'Docker was not asked to change anything: the server is stopping.',
    'Try again once the server has started.',
  );
}

export function notGateway(): EngineError {
  return new EngineError(
    'conflict',
    'The gateway container does not hold the gateway addresses.',
    'Check ITS_HOSTED_GATEWAY_CONTAINER and the gateway addresses.',
  );
}

/** The error for networks the gateway could not join: one failure as it is, several as a count with fixed text. */
export function joinFailure(failures: readonly unknown[]): unknown {
  if (failures.length <= 1) return failures[0];
  return new EngineError(
    'engine_failed',
    `The gateway could not join ${failures.length} release networks.`,
  );
}

/** The error for networks the gateway could not leave, like `joinFailure`. */
export function leaveFailure(failures: readonly unknown[]): unknown {
  if (failures.length <= 1) return failures[0];
  return new EngineError(
    'engine_failed',
    `The gateway could not leave ${failures.length} release networks.`,
  );
}
