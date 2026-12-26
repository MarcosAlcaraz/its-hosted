import type { Build, ErrorCode, ReleaseFailure } from '@its-hosted/contracts';
import { BuildQueueFailedError } from '../builds/service.js';
import { EngineError } from '../engine/errors.js';
import { ApiError } from '../errors.js';
import { GatewayError } from '../gateway/errors.js';

/** A step of a release that failed because of one of its services. The reason is fixed text and declared names. */
export class ReleaseError extends Error {
  override readonly name = 'ReleaseError';

  constructor(
    readonly errorCode: ErrorCode,
    readonly service: string,
    readonly reason: string,
  ) {
    super(reason);
  }
}

/** A service whose image could not be built, with the end of the build's output. */
export class ReleaseBuildError extends ReleaseError {
  constructor(readonly build: Build) {
    super(
      build.error?.code ?? 'build_failed',
      build.service,
      build.error?.message ?? 'The build was cancelled.',
    );
  }
}

export interface Explanation {
  code: ErrorCode;
  /** For the client: names the service and the reason, never the output of the service. */
  message: string;
  failure: ReleaseFailure;
  /** False for an error nobody expected, which must be logged. */
  expected: boolean;
}

function explain(
  code: ErrorCode,
  reason: string,
  service: string | null = null,
  expected = true,
): Explanation {
  return {
    code,
    message: service === null ? reason : `Service ${service}: ${reason}`,
    failure: { service, reason, lines: [], untrusted: true },
    expected,
  };
}

/** Turns an error of a release into what the client may see. The messages of unknown errors are never passed on. */
export function explainError(error: unknown): Explanation {
  if (error instanceof ReleaseBuildError) {
    const { build } = error;
    const explained = explain(error.errorCode, error.reason, error.service);
    explained.failure.buildId = build.id;
    explained.failure.step = build.failure?.step ?? null;
    explained.failure.lines = [...(build.failure?.lines ?? [])];
    return explained;
  }
  if (error instanceof ReleaseError) return explain(error.errorCode, error.reason, error.service);
  if (error instanceof ApiError) return explain(error.code, error.message);
  if (error instanceof EngineError) return explain(engineCode(error), error.message);
  if (error instanceof GatewayError) return explain('gateway_failed', error.message);
  if (error instanceof BuildQueueFailedError) return explain('internal', error.message);
  return explain('internal', 'The operation failed.', null, false);
}

export function engineCode(error: EngineError): ErrorCode {
  return error.code === 'limit_exceeded' ? 'limit_exceeded' : 'engine_failed';
}

const TRANSIENT: ReadonlySet<ErrorCode> = new Set(['engine_failed', 'gateway_failed', 'unhealthy']);

/** Whether trying again later can help: Docker, the gateway or a service was not ready. */
export function isTransient(error: unknown): boolean {
  return error instanceof Error && TRANSIENT.has(explainError(error).code);
}
