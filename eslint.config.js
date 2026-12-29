import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

// Docker access equals root on the host, so only the engine module may talk to Docker.
const DOCKER_MODULES = '^(dockerode|docker-modem)($|\\x2F)';
const DOCKER_MESSAGE =
  'Only apps/server/src/engine may use dockerode. Go through the ContainerEngine interface.';

const HTML_MESSAGE = 'Names, messages and logs are untrusted text. Let React write them as text.';

const restrictDocker = (allowTypeImports) => [
  'error',
  { patterns: [{ regex: DOCKER_MODULES, message: DOCKER_MESSAGE, allowTypeImports }] },
];

export default tseslint.config(
  { ignores: ['**/node_modules/**', '**/dist/**', '**/coverage/**', '.ferrum/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node } },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-restricted-imports': restrictDocker(false),
      'no-restricted-syntax': [
        'error',
        {
          selector: `ImportExpression[source.value=/${DOCKER_MODULES}/]`,
          message: DOCKER_MESSAGE,
        },
        {
          selector: `CallExpression[callee.name='require'][arguments.0.value=/${DOCKER_MODULES}/]`,
          message: DOCKER_MESSAGE,
        },
        {
          selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']",
          message: HTML_MESSAGE,
        },
        {
          selector: "Property[key.name='dangerouslySetInnerHTML']",
          message: HTML_MESSAGE,
        },
        {
          selector: "Property[key.value='dangerouslySetInnerHTML']",
          message: HTML_MESSAGE,
        },
      ],
    },
  },
  {
    // Engine unit tests use dockerode's types to stub the client.
    files: ['apps/server/test/engine/**/*.ts'],
    rules: { '@typescript-eslint/no-restricted-imports': restrictDocker(true) },
  },
  {
    // The engine itself, and Docker tests and their helpers, which create objects the engine does not own.
    files: [
      'apps/server/src/engine/**/*.ts',
      'apps/server/test/**/*.docker.test.ts',
      'apps/server/test/**/*.docker.ts',
    ],
    rules: { '@typescript-eslint/no-restricted-imports': 'off', 'no-restricted-syntax': 'off' },
  },
);
