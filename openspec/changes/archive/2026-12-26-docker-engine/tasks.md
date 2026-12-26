## 1. Engine

- [x] 1.1 Add the `ContainerEngine` interface, `ServiceSpec` and the fake. Done when a shared contract test suite passes on the fake.
- [x] 1.2 Add the policy that builds container definitions. Done when unit tests check every forbidden option and every default.

## 2. Docker

- [x] 2.1 Add the dockerode implementation with ownership checks before each change. Done when unit tests with a stubbed client show that foreign objects are refused.
- [x] 2.2 Add the same contract suite and an unrelated-container test under `test:docker`. Done when it type-checks and is part of the CI Docker job.
- [x] 2.3 Add the import restriction to ESLint. Done when a fixture that imports dockerode elsewhere fails lint in a test.
- [x] 2.4 Run every check. Done when `pnpm test`, `pnpm lint`, `pnpm typecheck` and `pnpm build` pass.
