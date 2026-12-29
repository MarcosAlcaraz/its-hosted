import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (name: string): string =>
  readFileSync(new URL(`../deploy/${name}`, import.meta.url), 'utf8');

/** The settings of the compose file with their defaults, as written in `${NAME:-default}`. */
function composeSettings(): Map<string, string> {
  const settings = new Map<string, string>();
  for (const [, name = '', value = ''] of read('compose.yaml').matchAll(
    /\$\{(ITS_HOSTED_\w+):-([^}]*)\}/g,
  )) {
    // One default everywhere, or two parts of the installation would not agree.
    expect(settings.get(name) ?? value, name).toBe(value);
    settings.set(name, value);
  }
  return settings;
}

describe.each(['README.md', 'README.es.md'])('the guide deploy/%s', (name) => {
  const guide = read(name);

  it('lists every setting of the compose file with its default', () => {
    const rows = [...guide.matchAll(/^\| `(ITS_HOSTED_\w+)` \| (.+?) \|/gm)].map(
      ([, setting = '', value = '']): [string, string] => [setting, value],
    );
    // An empty default is computed by the server, so the guide describes it in words.
    const documented = rows.map(([setting, value]) => [
      setting,
      /^`.*`$/.test(value) ? value.slice(1, -1) : '',
    ]);

    expect(documented.sort()).toEqual([...composeSettings()].sort());
  });

  it('opens the panel on its default port', () => {
    const port = composeSettings().get('ITS_HOSTED_PANEL_PORT');

    expect(guide).toContain('exec server its-hosted-admin owner setup');
    expect(guide).toContain(`http://<ITS_HOSTED_PRIVATE_BIND>:${port}/`);
    expect(guide).toContain(`-L ${port}:127.0.0.1:${port} `);
  });
});
