## 1. Server

- [ ] 1.1 Add owner routes to list, read, log, roll back, stop and start apps. Done when tests cover each one, `app_busy` and the audit source.
- [ ] 1.2 Add the memory of the apps to `GET /v1/server` and `server_status`. Done when tests cover no apps, a running app and a deploy in progress.

## 2. Panel

- [ ] 2.1 Add the list of apps with state, address and memory. Done when component tests cover no apps, a running, a stopped and a failed one.
- [ ] 2.2 Add the page of an app with services, releases and the reason of a failure. Done when tests cover a failed build, an unhealthy service and hostile text.
- [ ] 2.3 Add logs, rollback, stop and start with confirmation. Done when tests cover each action, a refusal and an operation that ends while the page is open.
- [ ] 2.4 Extend the browser test: open an app, roll back and see the earlier release live. Done when it type-checks and is in the CI Docker job. That job runs it, and has to pass before the change is merged.

## 3. Use

- [ ] 3.1 Document the pages in both languages and run every check. Done when `pnpm test`, `pnpm lint`, `pnpm typecheck` and `pnpm build` pass.
