## Why
Real apps need keys and passwords. Today the manifest refuses them and there is nowhere else to put them.

## What Changes
- Let the manifest name the secrets that each service needs, never their values.
- Let the owner write values in the panel or with the admin CLI. Nobody can read them back.
- Give them to the containers as environment variables, and remove them from output that leaves the server.

## Capabilities

### New Capabilities
- `app-secrets`: storing, giving and protecting secret values

### Modified Capabilities
- `app-manifest`: the new field `secrets`

## Dependencies
- `panel-apps`

## Impact
`packages/contracts` (manifest, errors), `apps/server` (store, releases, logs, admin CLI), `apps/panel`, tool results and
guides. No new dependency.
