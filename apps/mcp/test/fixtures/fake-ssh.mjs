#!/usr/bin/env node
// Stands in for the SSH program of the system. What it does is in `behaviour.json` next to it, and it leaves there how
// it was run. With `api`, it joins its input and output to that port, as the real one does with `-W` once it has logged
// in, and `lastWords` is what it writes when that connection is lost. With `stderr`, it writes that and ends without
// reading its input.
import { appendFileSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';

const dir = dirname(process.argv[1]);
const behaviour = JSON.parse(readFileSync(join(dir, 'behaviour.json'), 'utf8'));
const run = { pid: process.pid, args: process.argv.slice(2) };
appendFileSync(join(dir, 'runs.jsonl'), `${JSON.stringify(run)}\n`);

if (behaviour.stderr !== undefined) {
  process.stderr.write(behaviour.stderr);
  process.exitCode = behaviour.code;
} else {
  if (behaviour.stubborn) process.on('SIGTERM', () => {});
  const remote = connect(behaviour.api, '127.0.0.1');
  process.stdin.on('data', (chunk) => appendFileSync(join(dir, 'sent.txt'), chunk));
  process.stdin.pipe(remote).pipe(process.stdout);
  remote.on('error', () => {});
  if (!behaviour.stubborn) {
    remote.on('close', () => {
      if (behaviour.lastWords === undefined) process.exit(0);
      process.stderr.write(behaviour.lastWords, () => process.exit(255));
    });
  }
}
