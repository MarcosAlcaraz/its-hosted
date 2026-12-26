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
| `ITS_HOSTED_PRIVATE_BIND` | `127.0.0.1` | Address where private ports are published. Usually a LAN or Tailscale address of the server. |
| `ITS_HOSTED_PRIVATE_PORTS` | `20000-20099` | Range of private ports, at most 1000. Changing it means restarting the gateway. |
| `ITS_HOSTED_API_PORT` | `8470` | Port of the API on the server's `127.0.0.1`. |
| `ITS_HOSTED_EDGE_SUBNET` | `10.237.10.0/24` | Subnet of the `edge` network (published gateway listeners). |
| `ITS_HOSTED_CONTROL_SUBNET` | `10.237.11.0/24` | Subnet of the `control` network (server and probe listener). |
| `ITS_HOSTED_GATEWAY_EDGE_ADDRESS` | `10.237.10.2` | Gateway address on `edge`. It must be inside the edge subnet. |
| `ITS_HOSTED_GATEWAY_CONTROL_ADDRESS` | `10.237.11.2` | Gateway address on `control`. It must be inside the control subnet. |
| `ITS_HOSTED_SERVER_IMAGE` | `its-hosted/server:dev` | Server image. |

Change the subnets only if they clash with a network you already use.

## How the gateway is isolated

- The gateway binds its listeners to its own addresses on `edge` and `control`, never to all interfaces. It joins the
  network of each release to reach its services, but nothing listens there. So an app cannot reach another app, the
  probe listener or the server through the gateway.
- Its admin API is a Unix socket in a volume that only the server and the gateway mount.
- The server loads the whole gateway configuration at start and checks it every 10 seconds. If the gateway restarts
  empty, the server loads the routes of every running app again.
- If `ITS_HOSTED_PRIVATE_BIND` is a LAN address, apps can reach private ports like any other device on that LAN.
  Restricting the outgoing traffic of apps is planned for milestone 3.
