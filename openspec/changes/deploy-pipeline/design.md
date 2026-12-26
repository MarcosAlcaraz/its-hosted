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

## Risks / Trade-offs
- Both versions run at the same time during the switch and need memory for both. If they do not fit, the deploy fails before touching the running release.
- Two versions may briefly share an external database. This is documented for the user.
