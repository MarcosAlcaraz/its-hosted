## 1. Gateway

- [x] 1.1 Add the configuration generator as a pure function. Done when snapshot tests cover one service, two routes and several apps.
- [x] 1.2 Add the Unix socket client and load at start. Done when tests against a fake admin server cover success, rejection and an empty gateway.

## 2. Addresses and probes

- [x] 2.1 Add port allocation in the store. Done when tests cover reuse, release after deletion and an exhausted range.
- [x] 2.2 Add probes with a fake clock. Done when tests cover slow start, timeout and services without a port.
- [x] 2.3 Add Caddy and both networks to `deploy/compose.yaml`, with isolation tests under `test:docker`. Done when `docker compose config` output is checked by a unit test fixture and the tests are in the CI Docker job.
- [x] 2.4 Run every check. Done when `pnpm test`, `pnpm lint`, `pnpm typecheck` and `pnpm build` pass.
