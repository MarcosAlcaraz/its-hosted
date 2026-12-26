## Why
A deployed app needs a stable private address, and the server must check a new version through the same path that real traffic will use.

## What Changes
- Add a gateway module that configures Caddy.
- Assign each app a stable private port.
- Add probes that go through the gateway.

## Capabilities

### New Capabilities
- `private-access`: stable private address per app
- `gateway-isolation`: apps cannot reach each other or the control plane through the gateway
- `health-probes`: checks of a release before it receives traffic

### Modified Capabilities
- None.

## Dependencies
- `server-core`
- `docker-engine`

## Impact
`apps/server/src/gateway`, `deploy/compose.yaml`.
