## 1. Owner

- [x] 1.1 Add the owner account, setup codes and sessions to the store and the admin CLI. Done when tests cover first setup, reset, an expired code, a used code and the end of sessions.
- [x] 1.2 Add the limit of attempts and the single password computation. Done when tests with an injected clock cover the wait, its growth, another address, and a shared address that a new setup code frees.

## 2. Listener

- [x] 2.1 Add the panel listener with sign-in, sign-out, session checks and headers. Done when tests cover a client token on the panel, a session on the API and every header.
- [x] 2.2 Publish it through the gateway and `deploy/compose.yaml`. Done when the configuration snapshot and compose tests pass, and a `test:docker` test that checks that an app cannot reach it, that a client of the host can, and which address the server sees with a loopback bind and with another one type-checks and is in the CI Docker job. That job runs it, and has to pass before the change is merged.
- [x] 2.3 Serve the built panel from memory and add it to the image. Done when tests cover an unknown path, an encoded `..` and content types.

## 3. Panel

- [x] 3.1 Create `apps/panel` with setup, sign-in, layout, languages and themes. Done when component tests cover both forms, an ended session and both languages.
- [x] 3.2 Add the pages for server status, tokens and audit log. Done when tests cover creating a token shown once, revoking it and paging the log.
- [x] 3.3 Add one browser test for setup, sign-in and sign-out, run in CI. Done when `pnpm test:docker` includes it and the unit run does not.

## 4. Use

- [x] 4.1 Document how to open the panel, in both languages. Done when the settings in the guide match the compose file in a test.
- [x] 4.2 Run every check. Done when `pnpm test`, `pnpm lint`, `pnpm typecheck` and `pnpm build` pass.
