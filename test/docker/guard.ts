export const DISPOSABLE_VARIABLE = 'ITS_HOSTED_DISPOSABLE_DOCKER';

/** Stops the Docker suite unless the caller states that this engine can be thrown away. */
export function assertDisposableDocker(env: NodeJS.ProcessEnv): void {
  if (env[DISPOSABLE_VARIABLE] !== '1') {
    throw new Error(
      `Docker tests create and remove containers. Run them only on a disposable Docker engine, with ${DISPOSABLE_VARIABLE}=1.`,
    );
  }
}

export default function setup(): void {
  assertDisposableDocker(process.env);
}
