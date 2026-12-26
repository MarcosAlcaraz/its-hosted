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
- Container logs use the `local` driver with rotation: 10 MiB per file, 3 files.
- An ESLint rule forbids importing dockerode outside the engine.
- Object names join their parts with `_`: `its-hosted-<instance>_<app>_<release>[_<service>]`. App, release and service names cannot contain `_`, so two scopes never share a name (app `shop-api` with release `r1` and app `shop` with release `api-r1` stay apart).
- A service joins its release network only after the engine inspects it and finds this installation's label with the same app and release. The container definition then names the inspected network id, not the reusable name, and the id is kept in the `its-hosted.network` container label. Before a start, the engine checks that this network still exists with those labels and that Docker will attach nothing else; a network removed and created again under the same name is refused with `conflict`.
- Before a start, the engine checks the container's configuration as Docker stored it, not only its labels: anyone with Docker access can create a container with this installation's labels. It refuses privileged mode, host network or namespaces, mounts other than anonymous image volumes, devices, published ports, capabilities outside the reduced list, other security options, missing or excessive limits and unrotated logs, with `unsafe_definition`.
- Volumes have no id, so deleting one by name could hit a volume created under that name after the check. Own volumes carry `its-hosted.volume=<name>` besides the instance label, and the engine deletes them only with a volume prune filtered on both labels (`all=true`, Docker API 1.42 or later; older daemons reject the filter and the removal fails). Docker evaluates the labels as it deletes, so a replacement without them is kept. A volume without the name label is treated as foreign. Volume creation comes in a later change and must set this label.
- Images are removed with `noprune`, so Docker never deletes untagged parent images whose labels were not checked.

## Risks / Trade-offs
- Some images need more than the allowed capabilities and will fail. The failure is reported; there is no override in this milestone.
