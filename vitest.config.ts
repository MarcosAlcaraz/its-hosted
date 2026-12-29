import { defineConfig } from 'vitest/config';

// Runs without Docker or network. Docker tests live in vitest.docker.config.ts.
export default defineConfig({
  resolve: { conditions: ['source'] },
  ssr: { resolve: { conditions: ['source'] } },
  test: {
    environment: 'node',
    include: ['{apps,packages}/*/test/**/*.test.{ts,tsx}', 'test/*.test.ts'],
    exclude: ['**/*.docker.test.ts', '**/node_modules/**'],
  },
});
