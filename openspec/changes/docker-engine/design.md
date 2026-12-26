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

## Risks / Trade-offs
- Some images need more than the allowed capabilities and will fail. The failure is reported; there is no override in this milestone.
