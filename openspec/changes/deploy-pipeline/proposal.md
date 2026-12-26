## Why
This joins the pieces: a source becomes a running release, and a bad release never replaces a good one.

## What Changes
- Add apps and releases with a deploy state machine.
- Add rollback, stop, start, status and logs.
- Add deletion through the admin CLI only.

## Capabilities

### New Capabilities
- `app-deploy`: health-gated releases
- `app-operations`: status, logs, stop, start and rollback
- `app-removal`: explicit deletion by the owner

### Modified Capabilities
- `private-access`: a stop of the server waits for a network that Docker is joining

## Dependencies
- `private-routing`
- `image-build`

## Impact
`apps/server/src/apps`, API routes under `/v1/apps`.
