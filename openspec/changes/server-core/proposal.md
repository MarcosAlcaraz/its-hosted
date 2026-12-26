## Why
Every other part needs an authenticated API, durable state and a record of who did what.

## What Changes
- Add the Fastify server in `apps/server` with validated configuration, `/healthz` and `/v1` routes.
- Add the SQLite store with migrations.
- Add client tokens with scopes, created and revoked by an admin CLI.
- Add an append-only audit log.

## Capabilities

### New Capabilities
- `server-api`: authenticated HTTP API, configuration and errors
- `client-tokens`: scoped, revocable client tokens
- `audit-log`: record of every change

### Modified Capabilities
- None.

## Dependencies


## Impact
`apps/server`, `packages/contracts`. No Docker access yet.
