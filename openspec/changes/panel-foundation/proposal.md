## Why
Today the owner manages the server with a command inside a container. The panel gives the owner a place of their own,
which later holds what an agent must not decide: secrets and approvals.

## What Changes
- Add one owner account with a password, created and reset with a one-time code from the admin CLI.
- Add a listener for the panel, apart from the API of the clients, reached through the gateway.
- Add the web panel with sign-in, server status, client tokens and the audit log, in English and Spanish.

## Capabilities

### New Capabilities
- `owner-access`: the owner account, sessions and who can reach the panel
- `panel-shell`: the web panel, its languages and its first pages

### Modified Capabilities
- `server-api`: the rule about routes without a token now names the API listener

## Dependencies

## Impact
`apps/panel` (new), `apps/server` (listener, sessions, migration, admin CLI), `packages/contracts`, gateway
configuration, `deploy/compose.yaml`, `deploy/Dockerfile`. New runtime dependencies in the panel: `react`, `react-dom`.
