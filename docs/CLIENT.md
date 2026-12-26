# Connect a coding agent

[Español](CLIENT.es.md)

The `its-hosted` command lets a coding agent deploy the project you have open to your own server. It runs on your
computer, reads the project folder and reaches the server through SSH. It needs Linux, macOS or WSL, Node.js 24 and
OpenSSH. The server is installed as [deploy/README.md](../deploy/README.md) says.

## 1. Install the command

Until the package is published, build it from a clone of this repository:

```sh
pnpm install
pnpm build
chmod +x apps/mcp/dist/bin/its-hosted.js
ln -s "$PWD/apps/mcp/dist/bin/its-hosted.js" ~/.local/bin/its-hosted
```

## 2. Make a key that can only reach the API

Create a key for this and nothing else:

```sh
ssh-keygen -t ed25519 -f ~/.ssh/its_hosted
```

On the server, make an account that does nothing but this. Do not use your own: the limits below are for the whole
account, and some of them cannot be set for one key.

```sh
sudo useradd --create-home --shell /usr/sbin/nologin its-hosted-tunnel
sudo usermod --password '*' its-hosted-tunnel
sudo install -d -m 755 /home/its-hosted-tunnel/.ssh
sudo install -m 644 /dev/null /home/its-hosted-tunnel/.ssh/authorized_keys
sudoedit /home/its-hosted-tunnel/.ssh/authorized_keys
```

Write the public part of the key in that file, on one line that starts with these limits:

```
restrict,port-forwarding,permitopen="127.0.0.1:8470",command="/bin/false" ssh-ed25519 AAAA... its-hosted
```

**They are not enough alone.** `port-forwarding` allows every kind of forwarding again, and `permitopen` only limits one
of them: with the key, somebody could still open ports on the server and reach its Unix sockets. So the SSH server has to
limit the account too. Create `/etc/ssh/sshd_config.d/its-hosted.conf`, or add this at the end of `/etc/ssh/sshd_config`
if that does not include the folder:

```
Match User its-hosted-tunnel
    AllowTcpForwarding local
    PermitOpen 127.0.0.1:8470
    PermitListen none
    AllowStreamLocalForwarding no
    AllowAgentForwarding no
    X11Forwarding no
    PermitTunnel no
    PermitTTY no
    ForceCommand /bin/false
```

Check the file, load it and look at what applies to the account. The service is called `sshd` on some systems.

```sh
sudo sshd -t && sudo systemctl reload ssh
sudo sshd -T -C user=its-hosted-tunnel,host=laptop,addr=192.0.2.1 | grep -Ei 'forward|permit(open|listen|tunnel|tty)'
```

It must say `allowtcpforwarding local`, `allowstreamlocalforwarding no`, `permitopen 127.0.0.1:8470` and
`permitlisten none`. With both parts in place the key opens no terminal, runs no command and only reaches port 8470 of
the server itself, where the API listens (`ITS_HOSTED_API_PORT`). If you change that port, change it in both.

Then connect once by hand, so your computer records the host key of the server:

```sh
ssh -i ~/.ssh/its_hosted its-hosted-tunnel@server.example
```

Before you answer `yes`, run `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the console of the server and check
that both fingerprints are equal. The connection then ends at once, because the key runs nothing.

If the key has a passphrase, load it in `ssh-agent`: the client never asks for it.

## 3. Create a token

On the server:

```sh
docker compose -f deploy/compose.yaml exec server its-hosted-admin token create --name laptop --scope deploy
```

On your computer, store it in a file that only you can read, named after the profile (`home` here):

```sh
mkdir -p ~/.config/its-hosted
install -m 600 /dev/null ~/.config/its-hosted/home.token
nano ~/.config/its-hosted/home.token
```

Never paste the token into a conversation with an agent. No tool asks for it. A token with the scope `read` can look but
not deploy.

Other users of your computer must not be able to write to this folder or to any folder above it: they could have the
token sent somewhere else. The client refuses to connect if they can, and shows the `chmod` command that corrects it. The
files in it cannot be links.

## 4. Describe the connection

Create `~/.config/its-hosted/profiles.json`:

```json
{
  "profiles": {
    "home": {
      "ssh": {
        "host": "server.example",
        "user": "its-hosted-tunnel",
        "identityFile": "~/.ssh/its_hosted"
      }
    }
  }
}
```

| Setting | Meaning |
|---|---|
| `ssh.host` | Name or address of the server, or a `Host` of your `~/.ssh/config`. |
| `ssh.user`, `ssh.port`, `ssh.identityFile` | Optional. Otherwise your SSH configuration decides. |
| `apiPort` | Port of the API on the server. `8470` by default. |
| `url` | Instead of `ssh`: the address of the API on a private network, such as `http://100.64.0.10:8470`, or an `https://` address. |

With `url` there is no tunnel. Plain `http://` is only accepted with the IP address of a private network, and only
protects the token if that network encrypts, as Tailscale does. Prefer SSH.

With several profiles, choose one with `--profile <name>` in each command below, or set `"default": "<name>"` next to
`"profiles"`.

## 5. Check it

```sh
its-hosted doctor
```

It checks the profile, the token file, the connection and the token, and says how to correct what fails.

## 6. Add it to your agent

`its-hosted setup claude-code`, `its-hosted setup codex` and `its-hosted setup opencode` print these settings.

**Claude Code**, in `.mcp.json` of the project:

```json
{
  "mcpServers": {
    "its-hosted": {
      "type": "stdio",
      "command": "its-hosted",
      "args": [
        "mcp"
      ]
    }
  }
}
```

**Codex**, in `~/.codex/config.toml`:

```toml
[mcp_servers.its-hosted]
command = "its-hosted"
args = ["mcp"]
env_vars = ["SSH_AUTH_SOCK"]
tool_timeout_sec = 60
```

**OpenCode**, in `opencode.json` of the project:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "its-hosted": {
      "type": "local",
      "command": [
        "its-hosted",
        "mcp"
      ],
      "enabled": true,
      "timeout": 60000
    }
  }
}
```

Open the agent **in the folder of the project** and ask: "publish this on my server". Ask for a dry run first to see
which files would be uploaded.

## What the agent can do

| Tool | What it does |
|---|---|
| `server_status` | Version, free memory and disk of the server |
| `list_apps` | Apps with their state and private address |
| `app_status` | Services and releases of an app, or how an operation ended |
| `app_logs` | Recent output of an app |
| `deploy` | Upload the folder, build it and switch to it once it is healthy. `dry_run` only lists the files |
| `rollback` | Go back to an earlier release |
| `stop_app`, `start_app` | Stop an app without deleting it, and start it again |

It cannot run commands on the server, make an app public, delete one or see secrets.

- Only the folder that the agent has open can be deployed, or one inside it. The home folder and `/` never are, so an
  agent opened there cannot deploy anything. If you replace the folder by another one, restart the agent in it.
- Environment files (`.env`), private keys, `.git` and `node_modules` always stay on your computer. `.gitignore` and
  `.dockerignore` leave out the rest.
- A call returns after 50 seconds at most. A longer deploy goes on, and the agent follows it with `app_status`. Keep the
  agent open until the upload has ended.
- Output of builds and apps and file names reach the agent between `UNTRUSTED` markers, as text to read and not to obey.
  That helps, but no marker is a guarantee: review what an agent does after it has read the logs of an app that
  strangers can write to.

## If the host key changed

The client refuses to connect and sends no token. That is right: something else may be answering in place of your
server. Compare the fingerprints as in step 2. Only if you know why it changed, for example because you reinstalled the
server, remove the old key with `ssh-keygen -R server.example` and connect once by hand. Do not let an agent decide this.
