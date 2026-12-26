#!/usr/bin/env node
import { systemTimer } from '../clock.js';
import { stopOnSignals } from '../shutdown.js';
import { startServer } from '../start.js';

const result = await startServer({
  env: process.env,
  stderr: (text) => process.stderr.write(text),
  log: true,
  onPrepared: (server) =>
    stopOnSignals(server, {
      signals: process,
      timer: systemTimer,
      exit: (code) => process.exit(code),
    }),
});

if (!result.ok) process.exitCode = result.exitCode;
