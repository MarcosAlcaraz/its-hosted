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
- The tunnel is `ssh -W 127.0.0.1:<port>`: the input and output of one `ssh` process are one connection to the API. There is
  no local port, which another program could take over between two calls to receive the token, and nothing is left behind
  when the client is killed, because `ssh` then ends with its input. Idle connections are kept and used again, so a call
  does not log in each time. Each call first asks for `/healthz` without a token, and only then sends a request with it.
- Options of `ssh` that matter for safety are on the command line, where the user's configuration cannot change them: no
  shared connection (`ControlPath=none`), no other forwardings, no agent, no local or remote command. The values of a
  profile are checked so none can become an option or be expanded.
- What `ssh` writes is compared with known messages and never shown. The user gets fixed text for a changed or unknown host
  key, a refused key and an unreachable server.
- The guide also adds `command="/bin/false"` to the key, because `restrict` alone still allows commands.
- Direct mode takes `https://`, or `http://` only with the IP address of a private network, because the token travels with
  every request and a name could lead anywhere. Redirects are not followed.
- Profiles are in `profiles.json` and the token of each in `<profile>.token` next to it. Both must belong to the user, and
  others must not be able to write the profiles: they could have the token sent elsewhere. Owner and mode are read from the
  open file. Where they cannot be checked (Windows), the client refuses to connect. Both files are read for each call.
- The home folder, `/` and what is above the home folder cannot be roots either, so a client opened in the home folder can
  deploy nothing, instead of everything in it. A folder that holds the tokens, or is inside that one, is refused too. When
  a client that supports roots does not answer with them, nothing is deployed: the working directory only counts if the
  client announces none.
- The manifest and each Dockerfile must be among the files the packer selected, so one that an ignore file leaves out counts
  as missing. After the selection the folder must still be the one that was allowed (same path without links, device and
  inode). Node cannot open files relative to an open folder, so a folder that is replaced and put back in between is only
  noticed by the packer, which refuses any file that is not the one selected.
- The archive is written straight into the request, without a temporary copy, and the digest that the server answers is
  compared with the packer's. An upload may take longer than a call can: it then goes on in the client, and the call returns
  an id of the client (`dep_...`) that `app_status` accepts like the one of an operation. When the client stops or the call
  is cancelled, the upload is cut short and nothing is deployed. There is one upload per app at a time. One that makes no
  progress for a few minutes is given up.
- `app_status` with an operation waits up to 50 seconds too, so an agent does not have to ask in a loop.
- The client never repeats a request that changes something. When its answer is lost, the result says that the server may
  have accepted it and how to find out. When a connection is reset, `ssh` can write the same before it has logged in and
  after, so that text does not count as proof that nothing was sent.
- The marker of an untrusted block has a random value for each block, so the text cannot close it. Terminal escapes,
  invisible characters and token values are removed from everything a tool returns, and file names are written as JSON.
- This package checks the arguments itself, because the errors of the SDK repeat them. `describeIssue`, `describeError`,
  `sanitize` and the redaction of token values moved from the server to `packages/contracts`, so both sides use the same.

## Risks / Trade-offs
- Tests use a stand-in for `ssh`, because the checks run without network. The first use against a real server is part of
  the exit of milestone 1.
- The doctor cannot tell whether a token has the scope `deploy` without asking for a change, so it only says that a deploy
  needs it.
- Clients differ in how they support roots and annotations. The server enforces scopes, so annotations are only a hint.
