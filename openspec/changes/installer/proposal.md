## Why
Installing takes about ten manual steps today, and the first real installation did not survive a restart of the server.
Someone else has to be able to install, update and remove it without help.

## What Changes
- Add `deploy/install.sh` to install, update, connect a client, check and uninstall.
- Make the gateway recover when its private address did not exist yet while the server booted.

## Capabilities

### New Capabilities
- `server-installer`: installing, updating, connecting clients and uninstalling
- `boot-recovery`: apps come back after the machine restarts

### Modified Capabilities
- None.

## Dependencies
- `panel-foundation`

## Impact
`deploy/`, the gateway check in `apps/server`, CI, guides in English and Spanish.
