## Context
`server-connection` defines what is safe. This change makes it easy to reach that state, and relaxes nothing.

## Goals / Non-Goals

**Goals:**
- From the installed command to a working `doctor` in one guided step for each side.

**Non-Goals:**
- Publishing the npm package (milestone 5), and changing the server from the client.

## Decisions
- `its-hosted connect <profile> --host <host> [--user] [--port]` runs only in a terminal, asks and can be repeated. It
  changes nothing that is already right. It is not an MCP tool.
- Steps: check the folders, make an ed25519 key for this purpose with `ssh-keygen`, print the exact `client add` command for
  the server, read the token without showing it, compare the host key, write both files and run `doctor`.
- **Host key:** it gets the key with `ssh-keyscan`, shows its fingerprint and asks the user to compare it with the one that
  `client add` printed. Only the typed fingerprint, not a "yes", adds it to `known_hosts`. One that is already known and
  differs stops the command.
- **Permissions:** a group that can write to `~/.config` is refused by `server-connection`, because the client cannot tell
  who is in it. `connect` and `doctor` name the folder, and `connect` offers to run `chmod go-w` on it after showing its
  mode. It only does that to folders of the user inside their home.
- The token is read from the terminal, never from an argument or the environment, and is never shown.
- Files are written to a temporary name in the same folder with mode `0600` and then renamed. Other profiles are kept.
- `ssh-keygen` and `ssh-keyscan` belong to OpenSSH, which is already needed.

## Risks / Trade-offs
- The user moves two texts between two computers: the public key and the token. Avoiding it would need another way in.
