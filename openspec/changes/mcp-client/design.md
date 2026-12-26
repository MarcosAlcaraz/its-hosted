## Context
The user's experience is asking an agent. The client connects the project folder to the server with few, clear tools. See `docs/ARCHITECTURE.md` for the overall design.

## Goals / Non-Goals

**Goals:**
- An agent can deploy, read an error, fix the project and deploy again.
- Nothing sensitive passes through the conversation.

**Non-Goals:**
- Remote MCP over HTTP.
- Tools for publishing, deleting or handling secrets.

## Decisions
- Tools: `server_status`, `list_apps`, `app_status`, `deploy`, `app_logs`, `rollback`, `stop_app`, `start_app`.
- `deploy` takes the project folder and `dry_run`. It waits up to 50 seconds and then returns the operation id; `app_status` accepts that id. This avoids client time limits.
- Without a manifest or Dockerfile, `deploy` returns what is missing and an example, so the agent creates the files in the project.
- The folder must be inside a root announced by the client or, if it announces none, the working directory. The home folder and `/` are always refused.
- The tunnel uses the system `ssh` with an argument array, `BatchMode=yes` and strict host key checking. The guide restricts the key with `restrict,port-forwarding,permitopen="127.0.0.1:<port>"`.
- Profiles live in the user's configuration folder. The token file must have mode `0600`. Tokens are never tool arguments.
- Untrusted text is returned in a separate, clearly delimited block. Tools carry read-only and destructive annotations.

## Risks / Trade-offs
- Clients differ in how they support roots and annotations. The server enforces scopes, so annotations are only a hint.
