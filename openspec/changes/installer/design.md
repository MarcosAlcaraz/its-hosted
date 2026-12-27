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
- **SSH:** makes the account and the `sshd_config.d` file of the client guide, for any port. It validates with `sshd -t`
  before the reload, compares the effective settings of another account before and after, and takes its file away again if
  either differs. It only touches files with its own marker.
- `client add <name> <public key>` authorises the key with its limits, creates the token and prints it once with the
  fingerprint of the host key. `client remove` does the opposite.
- **Update:** builds the new image under its commit, stops the server, copies the database, starts and waits for `/healthz`
  and the panel. If that fails, it restores the previous image and the copy together, because an older server may not
  understand a newer database. The apps keep serving meanwhile. The last 3 copies are kept.
- **Uninstall** lists what it will remove by this installation's labels and Compose project, and asks for the name of the
  server. It keeps the data unless `--delete-data` is given.
- **Boot:** the check that runs every 10 seconds already restores the routes of a gateway that answers. It now also starts
  the gateway's container when it is stopped with an error. It uses the immutable id of the configured container and first
  checks its Compose project, service and image, as it must be the one of this installation. It waits longer after each failure,
  up to 1 minute. A container that ended without an error was stopped on purpose and stays so.
  This needs no change on the host. Setting `net.ipv4.ip_nonlocal_bind` would also work, but changes the whole machine.
- The server itself is published on loopback only, so it always starts.
- Tests: the decisions of the script run in `pnpm test` with stand-ins for `docker`, `sshd` and `systemctl` in the `PATH`.
  The real installation, update, failed update and removal run in the CI job with Docker.

## Risks / Trade-offs
- A build on a small server takes some minutes. Milestone 5 replaces it with published images.
- The first seconds after a boot can pass without the apps, until the address exists and the next check runs.
