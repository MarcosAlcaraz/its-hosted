#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { runCli } from '../cli.js';
import { unexpected } from '../errors.js';

/** The home folder of the account, also when `HOME` says something else. */
function accountHome(): string[] {
  try {
    return [userInfo().homedir];
  } catch {
    // The account has no entry, as in some containers.
    return [];
  }
}

const stopping = new AbortController();
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
  process.on(signal, () => stopping.abort());
}

try {
  const manifest = JSON.parse(
    readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
  ) as { version: string };
  process.exitCode = await runCli(process.argv.slice(2), {
    env: process.env,
    cwd: process.cwd(),
    homes: [homedir(), ...accountHome()],
    version: manifest.version,
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    signal: stopping.signal,
  });
} catch (error) {
  process.stderr.write(`The command failed. ${unexpected(error)}\n`);
  process.exitCode = 1;
}
