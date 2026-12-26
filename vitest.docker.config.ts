import { defineConfig } from 'vitest/config';

// Creates and removes containers: only for a disposable Docker engine (see test/docker/guard.ts).
export default defineConfig({
  resolve: { conditions: ['source'] },
  ssr: { resolve: { conditions: ['source'] } },
  test: {
    environment: 'node',
    include: ['{apps,packages}/*/test/**/*.docker.test.ts', 'test/docker/**/*.docker.test.ts'],
    globalSetup: ['./test/docker/guard.ts'],
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 120_000,
  },
});
