## Why
The owner needs to see what runs, why something failed and how to go back, without asking an agent.

## What Changes
- Add the list of apps and a page for each app with services, releases, address and logs.
- Add rollback, stop and start in the panel.
- Show how much memory the apps have reserved, to the owner and to clients.

## Capabilities

### New Capabilities
- `panel-apps`: seeing and operating apps in the panel
- `server-capacity`: memory reserved by apps and what is left

### Modified Capabilities
- None.

## Dependencies
- `panel-foundation`

## Impact
`apps/panel`, owner routes in `apps/server`, `GET /v1/server`, the `server_status` tool.
