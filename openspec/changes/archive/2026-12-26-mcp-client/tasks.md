## 1. Connection

- [x] 1.1 Add profiles and token file checks. Done when tests cover missing profile, open permissions and redaction.
- [x] 1.2 Add the SSH tunnel and direct mode. Done when tests with a fake `ssh` cover arguments, early exit and shutdown.

## 2. Tools

- [x] 2.1 Add the MCP server and the read tools. Done when an in-memory client lists exactly eight tools and reads status.
- [x] 2.2 Add `deploy` with folder limits, dry run and waiting. Done when tests cover links outside the root, a missing Dockerfile and a slow build.
- [x] 2.3 Add rollback, stop, start and untrusted blocks. Done when tests cover each tool and a hostile log line.

## 3. Use

- [x] 3.1 Add `its-hosted doctor`, setup snippets and the guide in both languages. Done when tests parse each snippet and check the doctor results.
- [x] 3.2 Add an end-to-end test with a real MCP client library and the server with fakes: deploy, broken deploy and rollback. Done when it passes in `pnpm test`.
- [x] 3.3 Run every check. Done when `pnpm test`, `pnpm lint`, `pnpm typecheck` and `pnpm build` pass.
