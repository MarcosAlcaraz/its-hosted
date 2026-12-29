import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { expect, it } from 'vitest';

const eslint = new ESLint({ cwd: fileURLToPath(new URL('..', import.meta.url)) });

it.each([
  ['an attribute', 'export const a = <p dangerouslySetInnerHTML={{ __html: "" }} />;\n'],
  [
    'a spread object',
    'const p = { dangerouslySetInnerHTML: { __html: "" } };\nexport default p;\n',
  ],
  ['a quoted key', 'const p = { "dangerouslySetInnerHTML": 1 };\nexport default p;\n'],
])('refuses HTML from a value given as %s', async (_name, code) => {
  // A virtual path, so no file in the repository breaks the rule.
  const [result] = await eslint.lintText(code, { filePath: 'apps/panel/src/fixture.tsx' });

  expect(result?.messages.map((m) => m.ruleId)).toEqual(['no-restricted-syntax']);
});
