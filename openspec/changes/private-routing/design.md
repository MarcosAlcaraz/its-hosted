## Context
A deployed app needs a stable private address, and the server must check a new version through the same path that real traffic will use. See `docs/ARCHITECTURE.md` for the overall design.

## Goals / Non-Goals

**Goals:**
- Switching versions is one atomic configuration load.
- The gateway does not weaken the isolation between apps.

**Non-Goals:**
- Domains, TLS and public access (milestone 3).

## Decisions
- The full Caddy configuration is generated from the store and loaded through its admin API on a Unix socket. There are no incremental edits, so a restart rebuilds the same state.
- Caddy has fixed addresses on `edge` and `control`. Listeners bind to those addresses, never to all interfaces.
- Ports come from `ITS_HOSTED_PRIVATE_PORTS` (default 20000-20099), are stored per app and are reused only after the app is deleted.
- Routes match by longest path prefix. The prefix is kept when the request is forwarded.
- Probe listener: `/probe/<release>/<service>/<path>` on the control network. HTTP health needs a 2xx or 3xx answer; without `health`, any HTTP answer is enough. Services without `port` must stay running for 10 seconds.

## Risks / Trade-offs
- The whole port range is published when Caddy starts, so changing it needs a gateway restart.
- The bind-based isolation depends on Docker networking and therefore has a Docker test.
