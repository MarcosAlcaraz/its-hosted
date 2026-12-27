## Why
Connecting a computer means making a key, copying a token to a file with the right mode and writing JSON by hand. On
Ubuntu it then often stops, because `~/.config` is writable by the user's group.

## What Changes
- Add `its-hosted connect`, which makes the key, waits for the owner to authorise it, stores the token and checks everything.
- Offer to correct folder permissions, showing the change first.

## Capabilities

### New Capabilities
- `client-setup`: connecting a computer to a server

### Modified Capabilities
- None.

## Dependencies
- `installer`

## Impact
`apps/mcp`, client guide in English and Spanish.
