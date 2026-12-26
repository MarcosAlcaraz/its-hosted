# Deploy

[Español](README.es.md)

`compose.yaml` runs the It's Hosted server and its Caddy gateway. Until the installer exists (milestone 2), build the
server image yourself and set `ITS_HOSTED_SERVER_IMAGE`.

```sh
docker compose -f deploy/compose.yaml up -d
```

## Private addresses

Each app gets a private port that stays the same across deploys. It is published only on `ITS_HOSTED_PRIVATE_BIND`.
Open `http://<ITS_HOSTED_PRIVATE_BIND>:<port>/` from a device that can reach that address. You do not need DNS or
certificates.

## Settings

Set them in the environment or in an env file next to `compose.yaml`. Every setting has a default.

| Variable | Default | Meaning |
|---|---|---|
| `ITS_HOSTED_PRIVATE_BIND` | `127.0.0.1` | Address where private ports are published. Usually a LAN or Tailscale IPv4 address of the server. `0.0.0.0` and `::` are refused. |
| `ITS_HOSTED_PRIVATE_PORTS` | `20000-20099` | Range of private ports, at most 1000. Changing it means restarting the gateway and the server. At start, apps outside the new range move to free ports in it; if there are not enough, the server refuses to start and moves none. |
| `ITS_HOSTED_API_PORT` | `8470` | Port of the API on the server's `127.0.0.1`. |
| `ITS_HOSTED_EDGE_SUBNET` | `10.237.10.0/24` | Subnet of the `edge` network (published gateway listeners). |
| `ITS_HOSTED_CONTROL_SUBNET` | `10.237.11.0/24` | Subnet of the `control` network (server and probe listener). |
| `ITS_HOSTED_GATEWAY_EDGE_ADDRESS` | `10.237.10.2` | Gateway address on `edge`. It must be inside the edge subnet. `0.0.0.0` and `::` are refused. |
| `ITS_HOSTED_GATEWAY_CONTROL_ADDRESS` | `10.237.11.2` | Gateway address on `control`. It must be inside the control subnet. `0.0.0.0` and `::` are refused. |
| `ITS_HOSTED_SERVER_IMAGE` | `its-hosted/server:dev` | Server image. |

Change the subnets only if they clash with a network you already use.

## How the gateway is isolated

- The gateway binds its listeners to its own addresses on `edge` and `control`, never to all interfaces. It joins the
  network of each release to reach its services, but nothing listens there. So an app cannot reach another app, the
  probe listener or the server through the gateway.
- Its admin API is a Unix socket in a volume that only the server and the gateway mount.
- The server loads the whole gateway configuration at start and checks it every 10 seconds. If the gateway restarts
  empty, the server loads the routes of every running app again. If the gateway container is recreated, for example
  after `ITS_HOSTED_PRIVATE_PORTS` changed, it first joins it to the networks of those releases again.
- The gateway's log leaves out failed requests and proxy errors, because their addresses and headers can carry
  secrets.
- When `ITS_HOSTED_PRIVATE_BIND` is a LAN or Tailscale address, apps could reach it too. Docker sends their traffic
  through its NAT, so it reaches the gateway from the `edge` network's own address. The gateway closes every
  connection from the edge subnet without an answer, while devices on the LAN or the tailnet keep their own address
  and are served. Docker would forward every client of an IPv6 bind from that address, so nothing would be served:
  the server refuses to start with an IPv6 address other than `::1`. Use an IPv4 address.
