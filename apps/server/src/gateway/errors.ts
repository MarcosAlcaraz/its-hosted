/**
 * Codes for gateway failures. They are upper case so `describeError` can log them. Messages are fixed text: the
 * gateway's own answers can quote the configuration, so they are never passed on.
 */
export type GatewayErrorCode =
  | 'GATEWAY_INVALID_CONFIG'
  | 'GATEWAY_UNREACHABLE'
  | 'GATEWAY_REJECTED'
  | 'GATEWAY_BAD_RESPONSE'
  | 'GATEWAY_CONFLICT'
  | 'GATEWAY_NO_NETWORKS'
  | 'GATEWAY_NOT_PROBED'
  | 'GATEWAY_STOPPED';

export class GatewayError extends Error {
  override readonly name = 'GatewayError';

  constructor(
    readonly code: GatewayErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export function invalidConfig(message: string): GatewayError {
  return new GatewayError('GATEWAY_INVALID_CONFIG', message);
}
