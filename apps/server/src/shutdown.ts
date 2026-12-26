import type { Timer } from './clock.js';
import { STOP_TIMEOUT_MS, type PreparedServer } from './start.js';

/** The parts of the process that a stop needs. Tests replace them. */
export interface StopHost {
  signals: { on(signal: 'SIGTERM' | 'SIGINT', listener: () => void): unknown };
  timer: Timer;
  /** Ends the process, which also releases the lock of the data directory. */
  exit: (code: number) => void;
}

/**
 * Stops the server at the first SIGTERM or SIGINT, then ends the process. Work that has not ended after
 * `STOP_TIMEOUT_MS`, such as a request that never finishes, ends with the process. A change that Docker is still making
 * does not end with it, so the process stays, and keeps its lock, until Docker has answered: otherwise the next server
 * could compare the apps with Docker before the change is made. Later signals change nothing, for the same reason.
 */
export function stopOnSignals(
  server: Pick<PreparedServer, 'close' | 'settle'>,
  { signals, timer, exit }: StopHost,
): void {
  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    const closed = server.close().then(
      () => 0,
      () => 1,
    );
    const overdue = timer
      .sleep(STOP_TIMEOUT_MS)
      .then(() => server.settle())
      .then(() => 1);
    void Promise.race([closed, overdue]).then(exit);
  };
  signals.on('SIGTERM', stop);
  signals.on('SIGINT', stop);
}
