# Architecture

```
MCP client (Claude Code, Codex, OpenCode)
      | stdio
apps/mcp      reads the project folder, packs it
      | HTTP API + token, through an SSH tunnel (or a private network)
apps/server   validation, state, builds, releases  ---  apps/panel (milestone 2)
      |
Docker engine ---- builder (BuildKit, limited)
      |
Caddy gateway ---- app networks, one per release
```

## Stack
TypeScript on Node.js 24, pnpm workspace, Fastify, zod, `node:sqlite`, dockerode, Vitest, ESLint. Panel: React + Vite.

| Path | Content |
|---|---|
| `packages/contracts` | zod schemas shared by server, MCP client and panel, including `its-hosted.yaml` |
| `packages/packer` | File selection and archives for uploads |
| `apps/server` | API, state, Docker engine, builds, routing, releases, admin CLI |
| `apps/mcp` | `its-hosted` command: MCP over stdio, packing, SSH tunnel |
| `apps/panel` | Web panel (milestone 2) |
| `deploy/` | Compose file and installer |

## Decisions

**D1. Everything is a container.** One model gives limits, isolation, logs, rollback and clean removal.

**D2. An app has 1 to 5 services.** A front end and a back end are one app and share a release.

**D3. One Docker network per release.** Services find each other by name without mixing two versions. Networks of
retired releases are removed. Docker's default address pools allow roughly 30 networks, so the server reports how many
are in use and fails with a clear message when they run out.

**D4. Two trusted networks.** `control` joins the server and Caddy's internal probe listener. `edge` holds Caddy's
published listeners. Caddy joins each release network to reach its services, but binds public and private listeners
only to its `edge` address and the probe listener only to its `control` address, so an app cannot reach another app or
the API through the gateway. The Caddy admin API listens on a Unix socket shared only with the server.

**D5. Private address = private port.** Each app gets a stable port in a configurable range (default 20000-20099)
published on `ITS_HOSTED_PRIVATE_BIND`, which defaults to `127.0.0.1` and is normally set to a LAN or Tailscale address.
It needs no DNS or certificates.

**D6. Transport is not exposure.** The API binds to `127.0.0.1`. The client opens an SSH tunnel with a key restricted to
that one port. A private network address also works. Clients always need a token.

**D7. The agent cannot approve itself.** Until the panel exists, deletion is only possible with the admin CLI on the
server, and there is no public exposure.

**D8. Own Cloudflare tunnel.** It's Hosted creates and manages its own tunnel. It never edits an existing `cloudflared`
configuration, so other published services are not at risk.

**D9. The panel has its own listener (milestone 2).** Clients and the owner use different ports, routes and credentials. The
panel is published by the gateway, so apps cannot reach it, and an agent's SSH tunnel cannot either.

**D10. No cookies in the panel (milestone 2).** Browsers send cookies to every port of a host, and apps are served on other
ports of the same address.

**D11. Approvals need the password (milestone 2).** An open session is not enough to approve or to delete.

## Trust boundaries
- **Server:** has the Docker socket, which equals root on the host. It validates everything and is never exposed to the internet.
- **MCP client and agent:** limited by the token scopes `read` and `deploy`.
- **Builds and apps:** untrusted. Limited CPU, memory and time. Containers share the host kernel, so this is for your own
  apps, not for code from strangers. Apps can still make outbound connections, including to your LAN; restricting that is
  a milestone 3 decision.
