import { readFileSync } from 'node:fs';

/** Version of this package. Works from `src` and `dist`, which both sit next to `package.json`. */
export function readVersion(): string {
  const manifest = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as {
    version: string;
  };
  return manifest.version;
}
