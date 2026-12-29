import { ApiError } from '../errors.js';

/** Sign-ins that may wait for the running one. */
export const MAX_WAITING = 8;

/**
 * Runs the work that computes password hashes one at a time, so sign-in attempts cannot use up the memory. What the
 * work decides and stores is part of it: no two attempts are ever checked at the same time.
 */
export class PasswordQueue {
  #last: Promise<unknown> = Promise.resolve();
  #unfinished = 0;
  #stopped = false;

  /**
   * Refuses the work when too much is waiting, unless it is `essential`. Whoever adds essential work limits how much of
   * it can wait.
   */
  async run<T>(work: () => Promise<T>, { essential = false } = {}): Promise<T> {
    if (!essential && this.#unfinished > MAX_WAITING) {
      throw tooManyAttempts(1);
    }
    this.#unfinished++;
    const run = this.#last.then(() => {
      if (this.#stopped) throw new ApiError(503, 'interrupted', 'The server is stopping.');
      return work();
    });
    this.#last = run.then(
      () => this.#unfinished--,
      () => this.#unfinished--,
    );
    return run;
  }

  /** Starts nothing more and waits for the running work, so the store can be closed. */
  async stop(): Promise<void> {
    this.#stopped = true;
    await this.#last;
  }
}

export function tooManyAttempts(seconds: number): ApiError {
  return new ApiError(
    429,
    'too_many_attempts',
    'Too many attempts. Wait before the next one.',
    'To end the wait, run "its-hosted-admin owner setup" on the server and use its code.',
    { retryAfterSeconds: seconds },
  );
}
