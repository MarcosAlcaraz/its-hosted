## Context
This joins the pieces: a source becomes a running release, and a bad release never replaces a good one. See `docs/ARCHITECTURE.md` for the overall design.

## Goals / Non-Goals

**Goals:**
- The running release keeps serving until the new one is healthy.
- Every state is recoverable after a crash.

**Non-Goals:**
- Persistent volumes. Until milestone 4, data written inside a container is lost on each deploy, and the API says so.
- Approvals in a panel.

## Decisions
- States: `building`, `starting`, `probing`, `switching`, `live`, and finally `retired` or `failed`. One operation per app at a time.
- Order: build all services, create the release network, start containers, connect the gateway, probe every service, load the new routes, drain for 10 seconds, remove the old containers and network.
- At start, the server compares stored state with Docker. Unfinished releases are cleaned up and `live` ones are started again.
- The images and configuration of the last 5 releases are kept. Rollback starts a new release from a stored one and passes through the same health gate.
- Memory is checked before starting: the sum of app limits plus the new release must fit the configured budget.
- Deletion exists only as `app delete <name> --confirm <name>` in the admin CLI.
- Release names are `r<id>`, with an id that is unique in the installation and never used twice. A name can therefore never mean two releases, not even after an app was deleted and created again.
- The store decides whether an app is busy: an app has at most one queued or running `app.*` operation. The admin CLI is another process, so a lock in memory would not be enough. Inside the server, everything that touches the containers of one app, recovery included, also runs one at a time.
- Memory is reserved in the transaction that accepts the operation, so two deploys cannot both take the last of it, and `insufficient_memory` and `app_busy` are answers to the request, before anything changes. A release gives its memory back only when its containers are stopped or removed. The budget is `ITS_HOSTED_APPS_MEMORY_MIB`, or three quarters of the machine's memory.
- The routes and the change of the live release are stored in one transaction, after Caddy loaded the routes. A crash leaves either the old release live or the new one, so at start every unfinished release is `failed` and removed. A stop of the server cancels operations without cleaning up, and the next start recovers as after a crash.
- The ids of the network, containers and images of a release are stored, and only those containers are started. Labels only serve to find leftovers. A live release whose containers or network are gone or changed is created again from its stored configuration and probed again.
- Services with a route are probed over HTTP. So are services with a port and a health path but no route. Any other service must keep running, because HTTP says nothing about a port that may speak another protocol.
- `stop` takes the traffic away and stops the containers without removing them. `start` runs the same containers again behind the same probes. The private port stays with the app, and every app has one, also when it has no route.
- The default target of a rollback is the newest successful release before the current one, which may be the one that an earlier rollback left. Failed releases never count as one of the 5, and the last 5 of them are kept without images, for their reason and build logs.
- `app delete` runs in another process than the server that owns the containers and the gateway, so it stores a queued `app.delete` operation and the server does the work. If no server starts it within 15 seconds, the CLI withdraws it, and it can no longer run. The traffic goes first; from then on the deletion only goes forward, and the server finishes it after a failure or a restart. The audit log gets one record of the request and one when the app is gone.

## Risks / Trade-offs
- Both versions run at the same time during the switch and need memory for both. If they do not fit, the deploy fails before touching the running release.
- Two versions may briefly share an external database. This is documented for the user in `deploy/README.md`.
