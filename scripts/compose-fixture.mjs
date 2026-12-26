// Writes the fixture that apps/server/test/gateway/compose.test.ts checks: `docker compose config` of
// deploy/compose.yaml with its default settings. Run it with `pnpm compose:fixture` after changing that file.
// It only parses the file: it does not contact the Docker engine.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const compose = `${root}deploy/compose.yaml`;
const fixture = `${root}apps/server/test/gateway/fixtures/compose.config.json`;

// Defaults only: no settings of this machine, neither from the environment nor from an env file.
const env = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '' };
const output = execFileSync(
  'docker',
  ['compose', '--env-file', '/dev/null', '-f', compose, 'config', '--format', 'json'],
  { env, encoding: 'utf8' },
);
const source = createHash('sha256').update(readFileSync(compose)).digest('hex');
writeFileSync(fixture, `${JSON.stringify({ source, config: JSON.parse(output) }, null, 2)}\n`);
console.log(`Wrote ${fixture}`);
