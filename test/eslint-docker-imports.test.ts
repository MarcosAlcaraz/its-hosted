import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const eslint = new ESLint({ cwd: root });

// Fixtures are linted under virtual paths, so no file in the repository breaks the rule.
const fixtures = {
  staticImport: "import Docker from 'dockerode';\nexport const docker = new Docker();\n",
  typeImport: "import type Docker from 'dockerode';\nexport type Client = Docker;\n",
  subpath: "import { Modem } from 'docker-modem/lib/modem';\nexport { Modem };\n",
  dynamicImport: "export const load = () => import('dockerode');\n",
  require: "export const docker = require('dockerode');\n",
};

async function dockerErrors(code: string, filePath: string): Promise<number> {
  const [result] = await eslint.lintText(code, { filePath });
  return (result?.messages ?? []).filter((m) => m.message.includes('ContainerEngine')).length;
}

describe('dockerode import restriction', () => {
  it.each(Object.entries(fixtures))('fails a %s outside the engine', async (_name, code) => {
    expect(await dockerErrors(code, 'apps/server/src/api/fixture.ts')).toBe(1);
  });

  it.each(['apps/mcp/src/fixture.ts', 'packages/contracts/src/fixture.ts'])(
    'applies in %s',
    async (filePath) => {
      expect(await dockerErrors(fixtures.staticImport, filePath)).toBe(1);
    },
  );

  it('allows the engine module', async () => {
    expect(await dockerErrors(fixtures.staticImport, 'apps/server/src/engine/fixture.ts')).toBe(0);
  });

  it('allows only type imports in engine unit tests', async () => {
    const file = 'apps/server/test/engine/fixture.test.ts';
    expect(await dockerErrors(fixtures.typeImport, file)).toBe(0);
    expect(await dockerErrors(fixtures.staticImport, file)).toBe(1);
  });
});
