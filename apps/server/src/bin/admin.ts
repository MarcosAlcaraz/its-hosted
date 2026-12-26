#!/usr/bin/env node
import { runCli } from '../cli.js';
import { unexpectedFailure } from '../logging.js';

try {
  process.exitCode = await runCli(process.argv.slice(2), {
    env: process.env,
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  });
} catch (error) {
  process.stderr.write(unexpectedFailure('The command failed', error));
  process.exitCode = 1;
}
