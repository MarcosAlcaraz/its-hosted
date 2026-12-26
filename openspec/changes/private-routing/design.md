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
- Every load sends a configuration that keeps the admin API on its Unix socket: a configuration without `admin` would move it to TCP port 2019. Caddy starts empty with `CADDY_ADMIN` set to that socket, in a volume only the server and Caddy mount.
- A route's upstream is a container name (`its-hosted-<instance>_<app>_<release>_<service>`). The generator accepts nothing else, so no route can lead to the server or the host, and a name is unique across the release networks Caddy joins, where a service alias such as `web` is not. Route and health paths only allow unreserved URL characters, because Caddy expands `{placeholders}` in matchers.
- Answers that Caddy makes itself on the probe listener (no route, connection refused) carry the header `X-Its-Hosted-Gateway`, which Caddy removes from the services' answers. A probe never takes Caddy's 502 for an answer of the service. Releases in probe paths must be unique across apps; the generator refuses a repeated release and service.
- The server checks Caddy's running configuration at start and every 10 seconds, and loads the generated one when they differ. That covers Caddy restarting empty. Loads run one at a time and read the state when they run, so the last change wins.
- Routes being served are stored per app (`gateway_routes`); a stopped app keeps its port and has no routes. Probe targets live only in memory: an unfinished release is cleaned up after a restart anyway.
- A service without a port also fails its probe when Docker restarts it during the 10 seconds (`restartCount`), so a crash loop cannot pass between two checks.
- If `ITS_HOSTED_PRIVATE_PORTS` changes so that an app's port falls outside it, the app moves to a free port in the new range, because the old one is no longer published.
- Published ports follow the network that gives the container its default route. `edge` gets `gw_priority` so they stay there when Caddy joins release networks.
- The compose file is checked through the output of `docker compose config`: a fixture written by `pnpm compose:fixture` for unit tests, and the live output in the Docker job.

## Risks / Trade-offs
- The whole port range is published when Caddy starts, so changing it needs a gateway restart.
- The bind-based isolation depends on Docker networking and therefore has a Docker test.
- When `ITS_HOSTED_PRIVATE_BIND` is a LAN address, an app can reach other apps' private ports through that address, like any device on the LAN. Outbound rules for apps are a milestone 3 decision.
- `gw_priority` needs Docker Engine 28 or later.
- Unit tests reach the fake admin API over loopback TCP, because some sandboxes refuse to create Unix sockets. Only the connection differs from production; the Docker test uses the real socket.
