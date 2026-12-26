# It's Hosted

Ask your coding agent to host an app on **your own server**.

> Status: early development, without a release yet. To try it from source, see how to [run the server](deploy/README.md)
> and [connect a coding agent](docs/CLIENT.md) ([en español](docs/CLIENT.es.md)). What comes next is in the
> [roadmap](docs/ROADMAP.md).

"Publish this on my server" should be enough: It's Hosted packs the project folder, builds it as containers on
your machine, checks that it works and gives you an address. No Docker commands, DNS records or certificates to
handle by hand, and no public IP needed.

- **Works from a local folder.** No git remote or registry required.
- **Private by default.** Making an app public is a separate step that you approve in the panel.
- **No shell for the agent.** The MCP server offers a short list of validated operations.
- **A good neighbour.** It only touches what it created.
- **Built for one server:** a home machine or a VPS.

Works with MCP clients such as Claude Code, Codex and OpenCode.

License: [AGPL-3.0-or-later](LICENSE). By [Fernando Alcaraz](https://github.com/MarcosAlcaraz).
