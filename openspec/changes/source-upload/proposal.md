## Why
Deploying must work from a local folder, without a git remote or a registry, and without leaking secrets or trusting the archive.

## What Changes
- Define `its-hosted.yaml` and its schema.
- Add a packing library that selects files and builds the archive.
- Add an upload endpoint that extracts archives safely.

## Capabilities

### New Capabilities
- `app-manifest`: description of an app and its services
- `source-packaging`: which files leave the developer machine
- `source-intake`: safe reception of archives

### Modified Capabilities
- None.

## Dependencies
- `server-core`

## Impact
`packages/contracts`, new `packages/packer`, `apps/server/src/sources`.
