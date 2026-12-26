## 1. Queue

- [x] 1.1 Add the stored queue with concurrency, cancellation and restart handling. Done when tests with a fake builder cover each case.

## 2. Builder

- [x] 2.1 Add the buildx runner and builder creation. Done when tests with a fake binary check the exact arguments and the timeout.
- [x] 2.2 Add disk check and cache limit. Done when tests cover low disk and the prune arguments.
- [x] 2.3 Add log capture, failure summary and `GET /v1/builds/:id/log`. Done when tests cover a failure and a very long log.
- [x] 2.4 Add a small real build under `test:docker`. Done when it type-checks and is in the CI Docker job.
- [x] 2.5 Run every check. Done when `pnpm test`, `pnpm lint`, `pnpm typecheck` and `pnpm build` pass.
