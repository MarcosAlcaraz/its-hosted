## 1. Base

- [ ] 1.1 Add configuration loading and the Fastify app with `/healthz` and the error format. Done when tests cover a valid and an invalid configuration.
- [ ] 1.2 Add the `Store` module and migrations. Done when tests open an empty and an existing database.

## 2. Access

- [ ] 2.1 Add tokens, scopes and the `token create|list|revoke` admin CLI. Done when tests cover missing, revoked and insufficient tokens.
- [ ] 2.2 Add the audit log with redaction by schema. Done when tests cover success, denial and a redacted field.

## 3. Operations

- [ ] 3.1 Add `GET /v1/server` (version, uptime, free memory and disk), stored operations and `GET /v1/operations/:id`. Done when a test covers interruption by a restart.
- [ ] 3.2 Run every check. Done when `pnpm test`, `pnpm lint`, `pnpm typecheck` and `pnpm build` pass.
