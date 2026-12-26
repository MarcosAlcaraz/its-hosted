## Context
Developers should not need Docker or a registry, and a build must not starve a modest server. See `docs/ARCHITECTURE.md` for the overall design.

## Goals / Non-Goals

**Goals:**
- One build at a time by default.
- Errors that let an agent fix the project.

**Non-Goals:**
- Building without a Dockerfile. Railpack can be evaluated later.
- Pushing images to a registry.

## Decisions
- Builds call `docker buildx build` with an argument array, never a shell, using a dedicated `docker-container` builder with memory and CPU limits.
- Defaults: concurrency 1, 2 CPUs, 2 GiB, 15 minutes. All configurable.
- The Dockerfile must be inside the uploaded source. Entitlements such as `security.insecure` and `network.host` are never granted.
- Images are named `its-hosted/<app>-<service>:<release>` and labelled with the instance id.
- The build cache has a size limit (default 10 GiB), and builds are refused when free disk is under 5 GiB.

## Risks / Trade-offs
- The BuildKit container itself runs privileged, which is standard for this driver. Rootless BuildKit is evaluated before the first public release.
- Builds have internet access because they install packages. A malicious dependency can read the project source.
