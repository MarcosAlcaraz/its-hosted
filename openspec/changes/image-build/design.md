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
- Builds call `docker buildx build` with an argument array, never a shell, on a dedicated BuildKit container with memory and CPU limits that the server creates and records (see Implementation notes).
- Defaults: concurrency 1, 2 CPUs, 2 GiB, 15 minutes. All configurable.
- The Dockerfile must be inside the uploaded source. Entitlements such as `security.insecure` and `network.host` are never granted.
- Images are named after their app, service, release and build (see Implementation notes) and labelled with the instance id.
- The build cache has a size limit (default 10 GiB), and builds are refused when free disk is under 5 GiB.

## Risks / Trade-offs
- The BuildKit container itself runs privileged, as rootful BuildKit needs and as buildx's `docker-container` driver does. Rootless BuildKit is evaluated before the first public release.
- Builds have internet access because they install packages. A malicious dependency can read the project source.

## Implementation notes
- The queue lives in the `builds` table (migration 5), in request order. `enqueue` and `cancel` are synchronous so a
  caller runs them inside `reply.audited`; starting or aborting a build happens only after that commit, and a running
  build is cancelled through a stored `cancel_requested` flag that is read after the commit. Status changes of a running
  build are internal bookkeeping without an audit record. At start, the builder first waits until every command the
  previous process left running has ended (see below); only then do builds left `running` fail with `interrupted` and
  queued ones run, so a leftover never runs beside a new build. A caller may already wait for such a build while this
  recovery runs: once the `interrupted` result is committed, its waiters get it. When the server stops, running builds are aborted and
  waited for before the store closes; queued ones stay queued. Builds are started by the deploy pipeline, which cancels
  the builds of a release it abandons, so this change adds no route that queues or cancels a build.
- Each build has one deadline (`ITS_HOSTED_BUILD_TIMEOUT_SECONDS`), started when it leaves the queue. The disk check
  and its prune, the check and creation of the builder, the build and the prune after it share it, so together they never
  take longer than the limit; no command gets a time limit of its own. When it passes, the running command is stopped
  and the build fails with `build_timeout`, whichever step it was in, also when it passes after the image was built
  but before its id was collected. A prune after the build that the deadline stops
  does not change how the build ended.
- When the result of a build cannot be stored (the transaction that stores it rolls back), it is stored once more with
  a line saying the log is missing, and once more without any log; its failure summary then only names the service. If that fails too, the queue
  stops: no build starts or is queued, and every caller waiting for a build that has not ended gets
  `BuildQueueFailedError` instead of waiting forever. The next start fails that build with `interrupted`, as after a
  crash, and runs the queue again. The queue stops the same way when the transaction that moves the next build from
  `queued` to `running` fails: the build stays queued for the next start, and waiters of builds that are not running
  get `BuildQueueFailedError` at once; a build already running still ends and is stored.
- How a build ended is decided after its cache prune: a cancellation or a stop that arrives while pruning makes it
  `cancelled` or `interrupted`, and a cancellation committed before the result is stored wins even if its abort has not
  run yet.
- The build reads the context and Dockerfile from the manifest. Both must be paths inside the source without `..`.
  The source itself is the subfolder named by its id of the uploads folder the admin configured: before the manifest
  is read and before building, the server checks on disk that it is a folder and not a link (`not_found` otherwise),
  so a source folder replaced by a link to anywhere else is refused; the manifest is opened without following a link.
  Before building, the server checks that the context and Dockerfile are a folder and a regular file of that source
  with no link on the way (`invalid_manifest` otherwise). Each part of those paths is opened under the
  folder opened before it, without following a link, so what was checked stays open whatever is put in its place. Right
  before the build, the open context is copied the same way to a new folder inside `its-hosted-<instance>` in the system's temporary folder,
  outside the data folder, and Docker only gets the path of that copy: someone who can write in the data folder cannot
  change what it reads. Uploads only create folders and regular files, so anything else in the context, such as a link,
  fails the build (`invalid_manifest`). The copy stops between blocks of 1 MiB when the build is stopped or its
  deadline passes. The copy needs as much temporary space as the context (`low_disk` when there is
  not enough) and is removed after the build; a start removes those a crash left. The folder that
  holds the copies must belong to the server's user with mode `0700`, so everything in it was put there by the server: otherwise
  it is neither cleaned nor used, and builds fail with `builder_conflict`. The server's own user and root can
  still change the copy, as they can change the server itself. Opening under a folder uses `/proc/self/fd`, so the
  server needs Linux. The source is marked as used when the build is queued and when it starts,
  and the source sweep never removes a source that a queued or running build needs, however long it waited, including
  while the server was down.
- The image tag is `its-hosted-<instance>/<app>_<service>:<release>-<random part of the build id>`, not `its-hosted/<app>-<service>`: `_` cannot appear
  in names, so app `a-b` with service `c` and app `a` with service `b-c` never share a tag, and two installations on one
  engine never share one either. Loading an image moves its tag, also away from an image of someone else, and Docker has
  no way to load only when the tag is free. The 128 random bits make the tag new for every build, so no image has it
  before, whatever its labels. The deploy pipeline reads the tag from the build and never derives it. App and service names must end with a letter or digit to form a valid tag.
- `docker buildx` runs with an argument array, with only `PATH`, `HOME`, `TMPDIR` and the `DOCKER_*` variables of the
  server's environment, and the server's own `BUILDX_CONFIG`. A timeout or abort sends `SIGTERM` to its process group and `SIGKILL` after 3
  seconds: with the gateway's own 3 seconds to restore its routes, that fits in the 8 seconds the server takes at most to stop,
  so a build has ended and is stored before the server releases its lock. `--allow` is never passed and BuildKit runs without `--allow-insecure-entitlement`, so it refuses
  `RUN --network=host` and `RUN --security=insecure` (a `test:docker` test proves both refusals). The id written with `--iidfile` is stored as `imageId`; with Docker's containerd
  image store it may be the config digest rather than the id Docker shows, so the deploy pipeline checks how it resolves
  before relying on it.
- Each CLI call runs under a small Node runner (`node -e`) that leads the call's process group and holds an exclusive
  SQLite lock on a file in `<data>/build-runs` while it lives. When the server dies without stopping the call, even by
  `SIGKILL`, the runner sees its standard input close, sends `SIGTERM` to the group and `SIGKILL` after the grace time.
  When the CLI ends, for any reason, the runner reports its exit code and sends `SIGKILL` to the whole group, itself
  included: what the CLI left behind ends with the same signal that frees the lock, also after a cancellation.
  If the server was already gone when the runner took its lock, the CLI never starts. At the next start the builder
  waits until every lock in that folder can be taken, then removes it. Only a lock file that no longer exists counts
  as released without being taken; a lock that cannot be opened for another reason (such as running out of file
  descriptors) fails the start instead. This relies on the operating system releasing
  the lock and closing the pipe when a process ends; a process outside the runner's group (none is started) would not
  be covered.
- The server creates the BuildKit container itself, never buildx: `docker container create` names it
  `its-hosted-<instance>-<digest of its limits>-buildkit` and gives it this installation's labels (`its-hosted.instance`
  and `its-hosted.builder`), the default BuildKit image and command, the memory, swap
  and CPU limits, and a new anonymous volume, labelled too, for its state. It runs privileged, as BuildKit needs (see
  Risks), with no bind mount, device, added capability or shared host namespace, and without
  `--allow-insecure-entitlement`. A local tag is mutable: anyone with Docker access can give another image the tag
  `moby/buildkit:buildx-stable-1`. So before it creates the container the server pulls that tag from the registry
  (`docker image pull`), reads the digest the registry reported (`Digest: sha256:…`), looks up the immutable id of
  `moby/buildkit@<digest>` and creates the container from that digest reference, never from the tag: Docker refuses to
  give an image a digest reference with `docker tag`, so the reference resolves to what was pulled by it (a `test:docker` test gives
  another image the tag and checks that the container runs the pulled digest). Creating the
  container therefore needs the registry; an engine without it cannot create the builder. The tag, and so the BuildKit
  version, is the one buildx uses by default. The repository pins no digest of its own: the digest is fixed when the
  container is created and recorded, and only a new container, after the admin removed the old one, gets a newer one. The immutable id Docker prints, the digest, the image id and the image's entrypoint (the container must keep it) are written to
  `<data>/builder/<name>.container` (folder `0700`, file `0600`, written to a temporary file and renamed). Labels can be copied by anyone with Docker
  access, so they never prove ownership on their own: only the recorded id does. Before every build and every prune the
  recorded id is looked up (`docker container ls --filter id=<id>`) and inspected by that id: its name, labels, image
  reference and the immutable id of the image it runs (the recorded one), command, limits, single state mount and
  namespaces must be exactly those the server created, before it is started or used. A stopped container that
  passes is started by its id and the server waits until BuildKit answers (`buildctl debug workers`). A container that
  differs fails the build with `builder_conflict` and is never changed, started or removed; the prune is skipped the
  same way. When nothing is recorded, or the recorded container was removed, a container that already has the name is
  someone else's, whatever its labels or configuration: the build fails with `builder_conflict` and that container is
  left alone. Otherwise a new container is created and recorded. A prune never creates the container, so it never pulls
  the image. Checks run one at a time in the server, so two builds never both create it. If the server stops between
  Docker creating the container and the id being recorded, the next build finds an unrecorded container with the name
  and fails with `builder_conflict` until the admin removes it; the error says how.
- Builds and prunes go through a buildx builder with the `remote` driver, named after the container's id
  (`<name>-<first 12 characters of the id>`), whose endpoint is `docker-container://<full id>`: buildx reaches BuildKit
  with `docker exec -i <id> buildctl dial-stdio` (buildx's documented remote driver connection; buildx 0.13 or later for
  `buildx ls --format json`). Docker resolves a full id before any name, and an id is never reused, so a container put
  in place of the checked one, even with its name, labels and configuration, is never used: the build fails. The
  remote driver never creates or starts a container. The builder is stored in a buildx configuration only the server
  reads (`BUILDX_CONFIG=<data>/builder/buildx`), never in the one of the environment, and before each use it must be
  listed with that driver, a single node on that endpoint and no other options; `build` only runs on the builder of
  the container that passed the last check. A container's limits can still be changed in place with `docker update`;
  they are checked before every build and prune, but a change between that check and the build is not prevented,
  because Docker has no way to lock them. The server never removes a container or volume: changing the CPU or memory
  limits creates a new container, and the old one is left for the admin to remove with `docker container rm -v`.
- After each build that ran, the cache is pruned with `docker buildx prune --builder <name> --force --max-used-space
  <bytes>`. Free disk is read on the file system of the data directory. When Docker keeps its data on another disk, the
  check does not cover that disk; the installer change decides how to measure it. This check comes before the builder is checked or created, because creating it may pull the BuildKit
  image. When it is under the minimum, the cache is pruned first (without creating anything) and the build fails with
  `low_disk` only if that did not free enough. The same check runs again after the builder is prepared and
  once more after the source is copied, right before the build, because the image and state volume the preparation may add, and the copy, can take what was left above the minimum.
- Logs keep the first quarter of 1 MiB and the most recent rest, cut on whole lines, with a marker line that counts the
  bytes left out. The limit holds for the stored text as UTF-8, marker included: room for the marker is reserved, a
  multibyte character is only kept whole, and when malformed UTF-8 grows into replacement characters the text is cut
  further (those bytes are counted as left out too). When no whole line fits in the end part, as with one very long last line, the end of that line is
  kept after the marker. Terminal escapes, control characters and direction overrides are removed. Client token values
  (`ih_…`) are replaced with `[redacted]` as the output arrives, also when one is split between chunks (the few bytes
  that could start a token are held back until the next chunk), and again after removing control characters. The live
  log, the stored log and the failure summary all come from that text. Logs are stored in
  `build_logs` and removed with their builds by `removeRelease`. Every failed build has a failure summary, whatever its error code, also one a restart interrupted (its log is lost, so it has no lines). It holds the service, the step BuildKit
  reports as failed (found in the whole output as it comes, in bounded memory, so also when the log leaves its header out) and the last 80 lines, marked `untrusted`.
- `GET /v1/builds/:id` and `GET /v1/builds/:id/log` need the `read` scope.
- Settings: `ITS_HOSTED_BUILD_CONCURRENCY`, `ITS_HOSTED_BUILD_CPUS`, `ITS_HOSTED_BUILD_MEMORY_MIB`,
  `ITS_HOSTED_BUILD_TIMEOUT_SECONDS`, `ITS_HOSTED_BUILD_CACHE_MAX_MIB`, `ITS_HOSTED_BUILD_MIN_FREE_DISK_MIB`.
  `ITS_HOSTED_BUILD_TIMEOUT_SECONDS` is at most 2147483: Node runs a timer of more than 2^31 - 1 ms after about 1 ms, so
  a longer limit is refused when the configuration is read.
- The builder uses the installation's stored instance id, the one in the labels of its networks and containers.
- There is no server image in the repository yet. The image that ships the Docker CLI with buildx comes with the
  installer.
