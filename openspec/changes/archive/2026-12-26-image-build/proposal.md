## Why
Developers should not need Docker or a registry, and a build must not starve a modest server.

## What Changes
- Add a persistent build queue.
- Build each service from its Dockerfile on the server with a limited builder.
- Store build logs and return the useful part of a failure.

## Capabilities

### New Capabilities
- `image-build`: queued, limited builds from uploaded sources
- `build-logs`: build output that an agent can act on

### Modified Capabilities
- None.

## Dependencies
- `docker-engine`
- `source-upload`

## Impact
`apps/server/src/builds`. The server image includes the Docker CLI with buildx.
