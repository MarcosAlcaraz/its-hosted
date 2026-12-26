# Product

**Promise:** "publish this on my server" works on a home server, even without a public IP, and without the
developer touching Docker, DNS or certificates.

**For:** developers with one home server or VPS who work with coding agents.

## Scope rule
A feature is accepted only if it is needed to deploy, see, expose, recover or remove an app on one server.

**In:** local folder deploys, front ends, back ends or both, logs, rollback, panel, secrets, approvals, private
access, Cloudflare Tunnel, persistent data, Postgres, backups.

**Out:** Kubernetes, several servers, billing, mail, a CI system, large app catalogues, hosting code from people
you do not trust.

## Acceptance test
On a clean Linux server: install, connect an agent, and publish an app with a front end and a back end from a local
folder without typing a Docker command. Then deploy a broken version: the working one keeps serving. Then roll back
to an earlier version.

## Concepts borrowed, code our own
Local folder deploys (Haloy, Levelrail), health-gated releases with rollback (Tugport, Levelrail), scoped agent
tokens with an audit log (Tugport), approvals and publishing without open ports (Levelrail). Hard parts are delegated
to BuildKit, Caddy, cloudflared and Tailscale.
