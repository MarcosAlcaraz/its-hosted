## Context
Every other part needs an authenticated API, durable state and a record of who did what. See `docs/ARCHITECTURE.md` for the overall design.

## Goals / Non-Goals

**Goals:**
- A small, strict base that later changes extend with routes and tables.

**Non-Goals:**
- User accounts and the panel.
- Listening on a public address.

## Decisions
- `node:sqlite` in WAL mode behind a `Store` module, with numbered SQL migrations applied in a transaction at start.
- Tokens are 32 random bytes with the prefix `ih_`. Only a SHA-256 hash is stored, which is enough for random values of this length. Comparison is constant time.
- Scopes: `read` and `deploy` (includes `read`). There is no admin scope over HTTP: admin actions use the CLI inside the server container.
- Errors have the shape `{ error: { code, message, hint? } }`. Codes are stable and exported from `packages/contracts`.
- Long operations return `202` with an operation id. `GET /v1/operations/:id` reports `queued`, `running`, `succeeded` or `failed`. Operations that were running when the server stopped become `failed` with code `interrupted`.

## Risks / Trade-offs
- `node:sqlite` is younger than other drivers. The `Store` module keeps it replaceable.
