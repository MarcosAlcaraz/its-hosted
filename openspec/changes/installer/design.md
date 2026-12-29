## Context
The server needs only Docker. Published images and packages come in milestone 5, so the installer builds from the clone it
is in. On a real server, Docker started its containers about a second before Tailscale had its address. The gateway could
not bind, Docker did not try again, and every app was unreachable until someone started it by hand. Tailscale's service
was already active by then, so ordering the services does not solve it.

## Goals / Non-Goals

**Goals:**
- From a clone to an open panel with one command and at most three questions.
- Running it again is safe, and is also how to update.

**Non-Goals:**
- Installing Docker or Tailscale, changing a firewall, Windows or macOS as a server.
- Updating by itself, and downloading images.

## Decisions
- **POSIX shell**, because the host may have nothing but Docker. Commands: `install` (default), `client add|remove`,
  `status` and `uninstall`. `--dry-run` prints each change and makes none, `--yes` takes the defaults.
- **Shows before it acts.** It prints every file, account and container that it will create and asks once. It never runs
  something downloaded, and the guide does not suggest `curl | sh`.
- **Checks first:** Linux, Docker 28 or later with Compose and buildx, free disk, free ports and subnets that do not clash.
  Nothing is created if one fails.
- **Questions:** the private address (it offers loopback, Tailscale and LAN addresses it finds, and says for a LAN that the
  traffic is not encrypted), the memory for apps (it offers half of what is available now) and whether to prepare the
  account for SSH clients.
- Settings are in `deploy/.env` with mode `0600`. Values that the owner changed are kept, and unknown ones are not touched.
- **SSH:** makes the account and the `sshd_config.d` file of the client guide, for any port. The file
  is fixed text: one `Match User` block with the literal name of the dedicated account, closed by `Match all`, and nothing
  outside it. So by its form it applies to no other account, whatever other `Match` rules exist. The installer refuses if
  the account exists and is not its own. An earlier rule of the owner can still win for the dedicated account, because
  `sshd` keeps the first value, so before the reload it runs `sshd -t` and reads the effective settings of that account
  with `sshd -T -C`. If a limit is missing, it takes its file away and does not reload. It only touches files with its
  own marker.
- `client add <name> <public key>` authorises the key with its limits, creates the token and prints it once with the
  fingerprint of the host key. `client remove` does the opposite.
- **Hold:** a row in the database, set and removed with `its-hosted-admin hold on|off`. Every change is already one
  transaction with its audit record (`reply.audited`), and that transaction now reads the hold first. SQLite runs writing
  transactions one after another, so each change either commits before the hold, and is seen by the wait below, or finds it
  and answers `503` with code `updating`. Operations are stored in the transaction that accepts them, so none can start
  unseen. While held, the server starts no build or clean-up of its own. It only loads the routes, so the apps keep serving.
  The copy of the database includes the hold, so it is also in force after going back, until the installer removes it.
- **Update:** builds the new image under its commit, sets the hold, waits until no operation runs (after 10 minutes it
  gives up and changes nothing), stops the server, copies the database, starts the new one, waits for `/healthz` and the
  panel, and removes the hold. Nothing is accepted between the copy and that moment, so going back loses no change.
  While the server is stopped, a request gets no connection. While it runs under the hold, it gets `503`. If that fails, it restores the previous image and the copy together, because an older server may not
  understand a newer database. The apps keep serving meanwhile. The last 3 copies are kept.
- **Uninstall** lists what it will remove by this installation's labels and Compose project, and asks for the name of the
  server. It keeps the data unless `--delete-data` is given.
- **Boot:** the check that runs every 10 seconds already restores the routes of a gateway that answers. It now also starts
  the gateway's container when Docker could not start it: it is not running and `State.Error` is not empty. The exit code is
  not used, because Caddy never ran. After `docker stop` there is no such error, so the container stays stopped. A crash of
  Caddy itself is left to its restart policy. It waits longer after each failure, up to 30 seconds.
- **What may be started.** Labels and names can be copied, so the server reads the stored configuration of the container and
  compares it with what the Compose file of this version defines, by equality and not by a list of what is forbidden: the
  id of the image that the configured reference has now, entrypoint, command, user, the environment (the image's own plus
  `CADDY_ADMIN`), mounts, root, capabilities, security options, namespaces, devices and ports. Its networks must be `edge`
  and `control` of this installation, by id and with their configured addresses, and release networks whose
  id is the one stored for a release of an app here. Labels are not enough. A field that Docker reports and the comparison does not know counts as a difference when it is not empty or its default,
  as the engine already does for apps. It then starts that immutable id. Docker can change only limits, the restart policy
  and networks of an existing container, so it compares the networks again after the start and stops the container if
  one is not expected. On any difference it logs which setting differs, without its value.
- **The server does not depend on the gateway.** `depends_on` is removed from the Compose file, and the installer starts the
  server first. It already works without a gateway that answers. So the one that repairs is there also on the first start.
  This needs no change on the host. Setting `net.ipv4.ip_nonlocal_bind` would also work, but changes the whole machine.
- The server itself is published on loopback only, so it always starts.
- Tests: the decisions of the script run in `pnpm test` with stand-ins for `docker`, `sshd` and `systemctl` in the `PATH`.
  The real installation, update, failed update and removal run in the CI job with Docker.

## Risks / Trade-offs
- A build on a small server takes some minutes. Milestone 5 replaces it with published images.
- The first seconds after a boot can pass without the apps, until the address exists and the next check runs.
