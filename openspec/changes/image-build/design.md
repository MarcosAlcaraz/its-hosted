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

## Implementation notes
- The queue lives in the `builds` table (migration 3), in request order. `enqueue` and `cancel` are synchronous so a
  caller runs them inside `reply.audited`; starting or aborting a build happens only after that commit, and a running
  build is cancelled through a stored `cancel_requested` flag that is read after the commit. Status changes of a running
  build are internal bookkeeping without an audit record. At start, the builder first waits until every command the
  previous process left running has ended (see below); only then do builds left `running` fail with `interrupted` and
  queued ones run, so a leftover never runs beside a new build. When the server stops, running builds are aborted and
  waited for before the store closes; queued ones stay queued. Builds are started by the deploy pipeline, which cancels
  the builds of a release it abandons, so this change adds no route that queues or cancels a build.
- How a build ended is decided after its cache prune: a cancellation or a stop that arrives while pruning makes it
  `cancelled` or `interrupted`, and a cancellation committed before the result is stored wins even if its abort has not
  run yet.
- The build reads the context and Dockerfile from the manifest. Both must be paths inside the source without `..`;
  before building, the server checks on disk that they are a folder and a regular file of the source with no link on
  the way (`invalid_manifest` otherwise). The source is marked as used when the build is queued and when it starts,
  and the source sweep never removes a source that a queued or running build needs, however long it waited, including
  while the server was down.
- The image tag is `its-hosted-<instance>/<app>_<service>:<release>`, not `its-hosted/<app>-<service>`: `_` cannot appear
  in names, so app `a-b` with service `c` and app `a` with service `b-c` never share a tag, and two installations on one
  engine never share one either. App and service names must end with a letter or digit to form a valid tag.
- `docker buildx` runs with an argument array, with only `PATH`, `HOME`, `TMPDIR` and the `DOCKER_*`/`BUILDX_CONFIG`
  variables of the server's environment. A timeout or abort sends `SIGTERM` to its process group and `SIGKILL` after 10
  seconds. `--allow` is never passed. The id written with `--iidfile` is stored as `imageId`; with Docker's containerd
  image store it may be the config digest rather than the id Docker shows, so the deploy pipeline checks how it resolves
  before relying on it.
- Each CLI call runs under a small Node runner (`node -e`) that leads the call's process group and holds an exclusive
  SQLite lock on a file in `<data>/build-runs` while it lives. When the server dies without stopping the call, even by
  `SIGKILL`, the runner sees its standard input close, sends `SIGTERM` to the group and `SIGKILL` after the grace time.
  If the server was already gone when the runner took its lock, the CLI never starts. At the next start the builder
  waits until every lock in that folder can be taken, then removes it. This relies on the operating system releasing
  the lock and closing the pipe when a process ends; a process outside the runner's group (none is started) would not
  be covered.
- The builder is named `its-hosted-<instance>-<digest of its limits>`. Before every build and every prune the server
  checks it: `docker context inspect` gives the endpoint of the current context, `docker buildx ls --format json`
  (buildx 0.13 or later) must list the name with the `docker-container` driver, a single node on that endpoint, exactly
  the server's driver options and no buildkitd configuration file, and after `buildx inspect --bootstrap` the BuildKit
  container must run with the expected memory, swap and CPU limits as Docker reports them. A builder with the name that
  differs, including one someone created first, fails the build with `builder_conflict` and is never changed or
  removed; the prune is skipped the same way. When the name is not listed the builder is created with those options on
  that endpoint. Only builders with this name are read from the list; others are never reported. The check is done just
  before each use, but buildx has no immutable builder id to act on: someone with Docker access can still replace the
  builder between the check and the build. Docker access already allows replacing images and containers, so this is
  accepted and not prevented. The server never removes a builder: changing the CPU or memory limits creates a new one,
  and the old one is left for the admin to remove with `docker buildx rm`.
- After each build that ran, the cache is pruned with `docker buildx prune --builder <name> --force --max-used-space
  <bytes>`. Free disk is read on the file system of the data directory. When Docker keeps its data on another disk, the
  check does not cover that disk; the installer change decides how to measure it. When it is under the minimum, the cache is pruned first and the build fails with `low_disk` only if
  that did not free enough.
- Logs keep the first quarter of 1 MiB and the most recent rest, cut on whole lines, with a marker line that counts the
  bytes left out. When no whole line fits in the end part, as with one very long last line, the end of that line is
  kept after the marker. Terminal escapes, control characters and direction overrides are removed. Client token values
  (`ih_…`) are replaced with `[redacted]` as the output arrives, also when one is split between chunks (the few bytes
  that could start a token are held back until the next chunk), and again after removing control characters. The live
  log, the stored log and the failure summary all come from that text. Logs are stored in
  `build_logs` and removed with their builds by `removeRelease`. A failure summary holds the service, the step BuildKit
  reports as failed and the last 80 lines, marked `untrusted`.
- `GET /v1/builds/:id` and `GET /v1/builds/:id/log` need the `read` scope.
- Settings: `ITS_HOSTED_BUILD_CONCURRENCY`, `ITS_HOSTED_BUILD_CPUS`, `ITS_HOSTED_BUILD_MEMORY_MIB`,
  `ITS_HOSTED_BUILD_TIMEOUT_SECONDS`, `ITS_HOSTED_BUILD_CACHE_MAX_MIB`, `ITS_HOSTED_BUILD_MIN_FREE_DISK_MIB`.
- The instance id is created at the first start and kept in the `settings` table.
- There is no server image in the repository yet. The image that ships the Docker CLI with buildx comes with the
  installer.
