import { setTimeout as delay } from 'node:timers/promises';

/** Source of waiting. Injected, so tests control time instead of sleeping. */
export interface Timer {
  /** Resolves after `ms` milliseconds. Rejects with the signal's reason when it aborts first. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

export const systemTimer: Timer = {
  sleep: (ms, signal) => delay(ms, undefined, signal === undefined ? {} : { signal }),
};

export const EXPIRED = Symbol('expired');

/** The time a piece of work may take. Call `end` when it is over, so nothing keeps waiting for it. */
export class TimeLimit {
  readonly #ended = new AbortController();
  readonly #over = new AbortController();
  readonly #expired: Promise<typeof EXPIRED>;
  /** Aborts when the time is over. */
  readonly signal: AbortSignal = this.#over.signal;

  constructor(timer: Timer, ms: number) {
    this.#expired = timer.sleep(ms, this.#ended.signal).then(
      () => {
        this.#over.abort(new Error('The time limit passed.'));
        return EXPIRED;
      },
      () => EXPIRED,
    );
  }

  /** Settles as `work` does, or with `EXPIRED` when the time is over first. The work itself goes on. */
  race<T>(work: Promise<T>): Promise<T | typeof EXPIRED> {
    return Promise.race([work, this.#expired]);
  }

  end(): void {
    this.#ended.abort();
  }
}
