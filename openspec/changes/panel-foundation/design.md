## Context
See `docs/ARCHITECTURE.md`. Clients use an API on the loopback of the host with tokens. Apps are served on other ports of
the same address the panel will use, and may be compromised.

## Goals / Non-Goals

**Goals:**
- The owner signs in from a browser on the private network or through SSH.
- Neither an agent's token, nor its tunnel, nor an app can act as the owner.

**Non-Goals:**
- Several users, roles, single sign-on or recovery by mail.
- Reaching the panel from the internet, and certificates.
- Pages for apps (`panel-apps`).

## Decisions
- **Two listeners in one process.** The API stays as it is. The panel has its own Fastify instance, with the static files
  and the owner routes under `/panel/v1`. Owner routes do not exist on the API listener and client tokens are not accepted
  on the panel. The SSH account of a client may only open the API's port, so its tunnel cannot reach the panel.
- **Through the gateway.** The panel listens on the server's `control` address only. Caddy publishes it on
  `ITS_HOSTED_PRIVATE_BIND`, port `ITS_HOSTED_PANEL_PORT` (default 8471, outside the range of the apps), and proxies to it.
  The gateway already refuses connections that come from the edge subnet, so apps cannot reach the panel by the private
  address either. The route of the panel is loaded before those of the apps and does not depend on them.
- **No cookies.** Browsers send cookies to every port of a host, so an app at `http://<address>:20000` would receive the
  session of a panel at `http://<address>:8471` ([RFC 6265, section 8.5](https://www.rfc-editor.org/rfc/rfc6265#section-8.5)).
  The session value is kept in `sessionStorage`, which belongs to one origin including its port, and is sent in the
  `Authorization` header. This also leaves nothing for cross-site requests to use. The cost: each tab signs in.
- **Script injection** is the remaining risk, so the panel sends
  `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
  `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`. There is no inline script or style and nothing
  from other hosts. ESLint forbids `dangerouslySetInnerHTML`.
- **Password:** 12 to 128 characters, stored with scrypt from `node:crypto` (N=2^15, r=8, p=3, 16 random bytes of salt).
  One is computed at a time, with a short queue, so sign-in attempts cannot use up the memory. A setup does not depend on
  how full that queue is, but only one request per code may be in it: others with the same code get `too_many_attempts`.
  A new code always has its place, and one that stopped being valid while it waited computes nothing.
- **Setup and reset** are the same: `its-hosted-admin owner setup` prints a random code valid for 15 minutes and one use.
  Only its hash is stored. Using it sets the password and ends every session. A new code replaces the previous one.
- **Sessions:** 32 random bytes, stored as SHA-256. They end after 12 hours without use, after 7 days, on sign-out and on a
  password change.
- **Attempts:** after 5 wrong passwords from one address, it waits 1 minute, doubling up to 15. This slows guessing and is not
  what protects the account: the length of the password is. Several clients can look like one address. With a loopback bind
  or through SSH, all do, because Docker translates them, and then they share the wait. So there is always another way in:
  `owner setup` on the server clears every wait. Codes are 128 random bits and have a count of their own, so wrong passwords
  cannot block the setup. Wrong codes cannot either: a right one is accepted also during their wait. An address is
  forgotten a day after its last failure.
  The address is `X-Forwarded-For` as Caddy sets it, and only from the gateway's control address. The gateway overwrites
  what the client sent.
- **Owner actions in the audit log** have source `panel` and no token name. The routes use the same `reply.audited` and
  `config.body` as the API, so records and redaction are the same code. The panel also records the reads it refuses,
  which the API does not: only the owner has something to read there, so each one is somebody else or an ended session.
  Redaction covers the values of sessions like those of client tokens.
- **Static files** are read into memory at start from a fixed folder of the image and served by exact name, so no request
  path ever becomes a file path. No new server dependency.
- **Panel:** React and Vite, one style sheet with variables, light and dark by the system's setting, no component library
  and no router package. Texts are in two dictionaries with the same keys, which the types enforce. The language is the
  browser's and can be changed.
- All development packages that the panel needs in this milestone (Testing Library, jsdom, Playwright) are added here, so
  later changes do not touch the lockfile.
- Playwright runs in the CI job with Docker, not in `pnpm test`.

## Risks / Trade-offs
- The panel is plain HTTP. On loopback through SSH or on an encrypted network such as Tailscale that is enough. On a plain
  LAN, others on it could read the password: the guide says so and recommends one of the other two.
- Who has root or Docker access on the server can create a setup code. That is the owner by definition. An agent that runs
  on the server with those rights is not limited by anything here, and the guide says so.
- If the gateway is down the panel is too. The admin CLI keeps working.
