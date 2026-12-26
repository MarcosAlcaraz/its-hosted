#!/usr/bin/env node
import { startServer } from '../start.js';

/** Shorter than the 10 seconds Docker waits before it kills a container. */
const STOP_TIMEOUT_MS = 8_000;

const result = await startServer({
  env: process.env,
  stderr: (text) => process.stderr.write(text),
  log: true,
});

if (!result.ok) {
  process.exitCode = result.exitCode;
} else {
  const { server } = result;
  const stop = (): void => {
    // Work that ignores the stop signal ends with the process, which also releases the lock.
    setTimeout(() => process.exit(1), STOP_TIMEOUT_MS).unref();
    server.close().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
