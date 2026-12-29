## Why
Some actions should start in the conversation but be decided by the owner. Deleting an app is the first one. Publishing it
on the internet follows in milestone 3 and will use the same mechanism.

## What Changes
- Let an agent request an action that it cannot do. The owner approves or rejects it in the panel, with the password.
- Add the deletion of an app as the first such action, and let the owner delete one directly in the panel.
- Add the tools `request_app_deletion` and `approval_status`.

## Capabilities

### New Capabilities
- `approvals`: requests, decisions and their limits

### Modified Capabilities
- `app-removal`: deletion is also possible in the panel, directly or by approving a request
- `mcp-tools`: ten tools instead of eight

## Dependencies
- `app-secrets`

## Impact
`packages/contracts`, `apps/server`, `apps/panel`, `apps/mcp`, guides.
