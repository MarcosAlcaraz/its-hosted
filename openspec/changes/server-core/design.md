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
- A server takes exclusive ownership of its data directory before it marks anything `interrupted`: it holds an exclusive SQLite lock on `server.lock`, which the operating system releases when the process ends, even after a crash. A second server refuses to start and changes nothing. The admin CLI does not take the lock. When a server stops, it asks the running operations to stop and waits for them before it closes the store and releases the lock; the process ends after 8 seconds in any case, which ends the work too.
- Audit records are never written after the response. Routes make every change through `reply.audited(work)`, which runs the change and its record in one store transaction; long work is started with `operations.start` inside it and only begins once the operation is committed. Any other state-changing request (refused, failed, nothing changed) is recorded before its response is sent; if that fails, the client gets `500 internal` instead. The CLI commits each token change together with its record.
- The CLI never records or prints a token name that fails validation: it may be a token value pasted by mistake. It records `(invalid name)` instead.
- Unknown routes under `/v1` need a token and are audited like any other request, without their path.
- Audit targets default to the route pattern, never the path, and token values are dropped from targets and recorded input. A piped field is recorded only when both sides of the pipe agree that it is safe.
- Transactions and `reply.audited` accept synchronous work only: by type, by refusing async functions before they run, and by rolling back and closing the store when the work returns a promise, since its continuation cannot be cancelled.
- Executables report unexpected failures by type and code, like the logs.
- Logs carry allowlisted fields only. Errors are logged by type and code (`describeError`), never by message or stack. Fastify's request lines come from a `LogController` subclass that logs method, route pattern, status and duration, never the URL; the `req`, `res` and `err` serializers are replaced as a second barrier.

## Risks / Trade-offs
- `node:sqlite` is younger than other drivers. The `Store` module keeps it replaceable.
