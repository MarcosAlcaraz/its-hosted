## Context
Deploying must work from a local folder, without a git remote or a registry, and without leaking secrets or trusting the archive. See `docs/ARCHITECTURE.md` for the overall design.

## Goals / Non-Goals

**Goals:**
- Predictable uploads that the user can inspect.
- Hostile archives cannot escape their folder or fill the disk.

**Non-Goals:**
- Generating Dockerfiles. The agent writes them in the project, where the developer can review them.
- Git as a source.

## Decisions
- The manifest has `name`, optional plain `env`, and `services` (1 to 5). A service has `path`, `dockerfile`, optional `port`, `route`, `health`, `resources` and `env`.
- `env` is for public configuration. Names that look secret (`*_TOKEN`, `*_SECRET`, `*_PASSWORD`, `*_KEY`) are refused with a hint, because secrets arrive in milestone 2.
- Archive format: gzip-compressed tar, in path order with fixed timestamps, so equal content gives an equal digest.
- Always excluded: `.git`, `node_modules`, `.env` and `.env.*` except `.env.example`, private keys (`*.pem`, `*.key`, `id_*`) and `.ferrum`. `.gitignore` and `.dockerignore` are applied after that and cannot re-include them.
- Limits: 500 MiB compressed, 2 GiB extracted, 50 000 files. All configurable on the server.
- Only regular files and directories are accepted. Links are refused instead of resolved.

## Risks / Trade-offs
- Projects that rely on symlinks fail. The error lists the first links found.
