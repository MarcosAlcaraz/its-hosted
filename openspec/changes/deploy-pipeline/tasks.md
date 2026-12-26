## 1. Releases

- [ ] 1.1 Add tables and the state machine with injected engine, builder and gateway. Done when tests cover success and a failure at every state.
- [ ] 1.2 Add per-app locking and the memory budget. Done when tests cover `app_busy` and `insufficient_memory`.
- [ ] 1.3 Add reconciliation at start. Done when tests simulate a crash at each state.

## 2. Operations

- [ ] 2.1 Add deploy, status, logs, stop and start routes. Done when route tests cover scopes and limits.
- [ ] 2.2 Add rollback and retention of 5 releases. Done when tests cover the default target and a removed release.
- [ ] 2.3 Add `app delete` to the admin CLI. Done when tests cover both confirmation cases.

## 3. End to end

- [ ] 3.1 Add a front end and back end fixture that is deployed, broken and rolled back under `test:docker`. Done when it type-checks and is in the CI Docker job.
- [ ] 3.2 Run every check. Done when `pnpm test`, `pnpm lint`, `pnpm typecheck` and `pnpm build` pass.
