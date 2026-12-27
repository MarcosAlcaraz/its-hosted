# Roadmap

Only the active milestone has full OpenSpec changes. The next ones are specified when the previous one is in use, so they
start from what we learned.

## Milestone 0: foundation (by hand, one pull request)
Workspace, scripts `test`, `test:docker`, `lint`, `typecheck` and `build`, dependencies of milestone 1, empty packages,
CI on GitHub with a Docker job, contribution and security policies. It comes first because every automated run starts by
installing the workspace.

## Milestone 1: deploy from an agent, privately

| # | Change | Delivers | Depends on | Wave |
|---|---|---|---|---|
| 1 | `server-core` | API, state, tokens with scopes, audit log | - | 1 |
| 2 | `docker-engine` | Safe container operations, ownership labels, fake engine | - | 1 |
| 3 | `source-upload` | Manifest, packing rules, safe extraction | 1 | 2 |
| 4 | `private-routing` | Caddy gateway, private ports, probes | 1, 2 | 2 |
| 5 | `image-build` | Limited build queue and build logs | 2, 3 | 3 |
| 6 | `deploy-pipeline` | Releases, health gate, rollback, stop, start, delete | 4, 5 | 4 |
| 7 | `mcp-client` | MCP tools over SSH, first end-to-end use | 6 | 5 |

**Exit:** the acceptance test in `PRODUCT.md`, with manual installation and a private address.

## Milestone 2: panel and control

| # | Change | Delivers | Depends on | Wave |
|---|---|---|---|---|
| 1 | `panel-foundation` | Owner account, panel listener, tokens, audit log | - | 1 |
| 2 | `panel-apps` | Apps, releases, logs and actions in the panel, memory budget | 1 | 2 |
| 3 | `installer` | Install, update, connect clients, uninstall, recovery after a restart | 1 | 2 |
| 4 | `app-secrets` | Secrets written by the owner, never seen by the agent | 2 | 3 |
| 5 | `client-setup` | `its-hosted connect` | 3 | 3 |
| 6 | `approvals` | Requests from the agent, decided by the owner; deletion | 4 | 4 |

**Exit:** someone else can install and manage it without help.

## Milestone 3: public exposure
`cloudflare-tunnel` (own tunnel, DNS, approval), `tailscale-funnel`, `direct-https` for a VPS, outbound network rules.
**Exit:** an app is public from a server behind CGNAT.

## Milestone 4: data
`persistent-volumes`, `managed-postgres`, `backup-restore` with tested restores.
**Exit:** an app with data survives a lost container and a restore drill.

## Milestone 5: first public release
`git-source` with branch previews, compatibility tests with each MCP client, security review, English and Spanish docs,
published images and npm package.
