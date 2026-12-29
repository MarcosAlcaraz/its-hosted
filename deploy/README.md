# Deploy

[Español](README.es.md)

`compose.yaml` runs the It's Hosted server and its Caddy gateway. You need Linux with Docker Engine 28 or later and its
Compose plugin. Until the installer exists (milestone 2), build the server image from a clone of this repository:

```sh
docker build -f deploy/Dockerfile -t its-hosted/server:dev .
docker compose -f deploy/compose.yaml up -d
```

## Private addresses

Each app gets a private port that stays the same across deploys. It is published only on `ITS_HOSTED_PRIVATE_BIND`.
Open `http://<ITS_HOSTED_PRIVATE_BIND>:<port>/` from a device that can reach that address. You do not need DNS or
certificates.

## Open the panel

The panel is where you, the owner, see the server, the tokens and the audit log. It is at
`http://<ITS_HOSTED_PRIVATE_BIND>:8471/`.

1. Get a setup code on the server. It works once, for 15 minutes:

   ```sh
   docker compose -f deploy/compose.yaml exec server its-hosted-admin owner setup
   ```

2. Open the panel, choose “First time here, or forgot the password?” and enter the code and a password of 12 characters
   or more.

With the default `ITS_HOSTED_PRIVATE_BIND`, only the server itself can open that address. From your computer, use SSH with
your own account, not the one that your agents connect with, and then open `http://127.0.0.1:8471/`:

```sh
ssh -L 8471:127.0.0.1:8471 you@server
```

- **The panel uses plain HTTP.** SSH and Tailscale encrypt the connection. On a plain LAN, others on the same network
  could read your password, so use one of those two.
- Forgot the password? Get a new code and use it the same way. That signs you out everywhere.
- After 5 wrong passwords from one address, the panel makes it wait: 1 minute at first, up to 15. Through SSH, or with a
  loopback bind, everybody has the same address and shares the wait. A new setup code ends every wait at once.
- Your session belongs to one tab. It ends when you close the tab, after 12 hours without use and after 7 days.
- Whoever has root or Docker access on the server can create a setup code, and so become the owner. An agent that runs
  there with those rights is not limited by anything here.

## Settings

Set them in the environment or in an env file next to `compose.yaml`. Every setting has a default.

| Variable | Default | Meaning |
|---|---|---|
| `ITS_HOSTED_PRIVATE_BIND` | `127.0.0.1` | Address where private ports are published. Usually a LAN or Tailscale IPv4 address of the server. `0.0.0.0` and `::` are refused. |
| `ITS_HOSTED_PRIVATE_PORTS` | `20000-20099` | Range of private ports, at most 1000. Changing it means restarting the gateway and the server. At start, apps outside the new range move to free ports in it; if there are not enough, the server refuses to start and moves none. |
| `ITS_HOSTED_APPS_MEMORY_MIB` | three quarters of the machine's memory | Memory, in MiB, that the containers of all apps may use together. |
| `ITS_HOSTED_API_PORT` | `8470` | Port of the API on the server's `127.0.0.1`. |
| `ITS_HOSTED_PANEL_PORT` | `8471` | Port of the panel on `ITS_HOSTED_PRIVATE_BIND`. It must be outside the range of private ports and cannot be `8470`. |
| `ITS_HOSTED_EDGE_SUBNET` | `10.237.10.0/24` | Subnet of the `edge` network (published gateway listeners). |
| `ITS_HOSTED_CONTROL_SUBNET` | `10.237.11.0/24` | Subnet of the `control` network (server and probe listener). |
| `ITS_HOSTED_GATEWAY_EDGE_ADDRESS` | `10.237.10.2` | Gateway address on `edge`. It must be inside the edge subnet. `0.0.0.0` and `::` are refused. |
| `ITS_HOSTED_GATEWAY_CONTROL_ADDRESS` | `10.237.11.2` | Gateway address on `control`. It must be inside the control subnet. `0.0.0.0` and `::` are refused. |
| `ITS_HOSTED_SERVER_CONTROL_ADDRESS` | `10.237.11.3` | Server address on `control`, where the gateway finds the panel. It must be inside the control subnet. `0.0.0.0` and `::` are refused. |
| `ITS_HOSTED_SERVER_IMAGE` | `its-hosted/server:dev` | Server image. |

Change the subnets only if they clash with a network you already use.

## Deploys and rollbacks

- A deploy builds a new release and starts it next to the current one. The new release gets the traffic only when all
  its services are healthy. If anything fails, it is removed and the current release keeps serving.
- **Both releases run at the same time for a short while**, and both need memory. If they do not fit in
  `ITS_HOSTED_APPS_MEMORY_MIB`, the deploy is refused and nothing changes.
- If your app uses an external database, both versions may use it at the same moment. Make each version work with the
  data of the one before it. For example, add a column in one deploy and stop using the old one in a later deploy.
- **Data written inside a container is lost on each deploy and rollback.** Keep it in a service outside the app.
- A service with a route, or with a port and a health path, must answer over HTTP. Any other service must keep running.
- The last 5 successful releases are kept. A rollback starts one of them again, with its images and its configuration,
  through the same checks. It does not undo changes in an external database.
- A stopped app stays stopped when the server restarts, and keeps its address.
- A container that is stopped gets 5 seconds to end by itself. Then Docker ends it.
- The It's Hosted server stops within a few seconds. Only while Docker is still making a change does it wait longer, up to
  the 2 minutes of `stop_grace_period`. Do not kill it earlier: the next server could start before the change is made.

## Delete an app

Clients cannot delete apps. Use the admin CLI inside the running server, and repeat the name of the app:

```sh
docker compose -f deploy/compose.yaml exec server its-hosted-admin app delete blog --confirm blog
```

This removes its containers, networks, images, releases and private address. It cannot be undone. The audit log keeps
the record.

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
