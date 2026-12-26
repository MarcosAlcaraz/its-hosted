## Context
The server needs Docker, but unrestricted Docker access equals root. One module must enforce the limits for everything else. See `docs/ARCHITECTURE.md` for the overall design.

## Goals / Non-Goals

**Goals:**
- No caller can express an unsafe container.
- Everything above the engine is testable without Docker.

**Non-Goals:**
- Building images and routing traffic.
- Rootless Docker support. It is evaluated before the first public release.

## Decisions
- The interface accepts a typed `ServiceSpec` without raw Docker options, so unsafe settings have no field.
- Labels: `its-hosted.instance`, `.app`, `.release`, `.service`. The instance id is random and created at first start.
- Defaults: 512 MiB of memory, 1 CPU, 256 PIDs, `no-new-privileges`, all capabilities dropped except `CHOWN`, `DAC_OVERRIDE`, `FOWNER`, `SETGID`, `SETUID` and `NET_BIND_SERVICE`, which common images need to start.
- Containers get a private IPC and cgroup namespace. The cgroup mode is always set, because the daemon default is the host namespace on cgroup v1 hosts.
- Container logs use the `local` driver with rotation: 10 MiB per file, 3 files.
- An ESLint rule forbids importing dockerode outside the engine.
- Object names join their parts with `_`: `its-hosted-<instance>_<app>_<release>[_<service>]`. App, release and service names cannot contain `_`, so two scopes never share a name (app `shop-api` with release `r1` and app `shop` with release `api-r1` stay apart).
- A service joins its release network only after the engine inspects it and finds this installation's label with the same app and release. The container definition then names the inspected network id, not the reusable name, and the id is kept in the `its-hosted.network` container label. The endpoint also carries the id as `NetworkID`: Docker stores the endpoint under the network name and, at start, looks it up by `NetworkID`, falling back to the name only when the id is empty. Before a start, the engine checks that this network still exists with those labels, that the network mode is its id and that the only endpoint is pinned to that id; a name-only binding, or a network removed and created again under the same name, is refused with `conflict`. If the network is replaced after this check, Docker finds no network with the pinned id and the start fails.
- Before a start, the engine checks the container's configuration as Docker stored it, not only its labels: anyone with Docker access can create a container with this installation's labels. It refuses privileged mode, host network or namespaces, mounts other than anonymous image volumes, devices, published ports, capabilities outside the reduced list, other security options, a cgroup namespace other than private, missing or excessive limits, and logs not rotated at exactly the policy values (10 MiB, 3 files), with `unsafe_definition`. The fake applies the same check to the definitions it stores.
- Volumes have no id, so deleting one by name could hit a volume created under that name after the check. Own volumes carry `its-hosted.volume=<name>` besides the instance label, and the engine deletes them only with a volume prune filtered on both labels (`all=true`, Docker API 1.42 or later; older daemons reject the filter and the removal fails). Docker evaluates the labels as it deletes, so a replacement without them is kept. The prune cannot filter on the volume name, so it would also delete a differently named volume carrying the same labels (a copy made with them, for example). The engine first lists the volumes those labels select and refuses with `conflict`, deleting nothing, unless the checked volume is the only one. A volume without the name label, or whose name label is not its own name, is treated as foreign. Volume creation comes in a later change and must set this label.
- Images are removed with `noprune`, so Docker never deletes untagged parent images whose labels were not checked.

## Risks / Trade-offs
- A volume with the same labels created between the listing and the prune would be deleted too. Only someone with Docker access, who could delete the volume directly, can do that; the engine reports it with `engine_failed` instead of success.
- Some images need more than the allowed capabilities and will fail. The failure is reported; there is no override in this milestone.
