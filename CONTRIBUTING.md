# Contributing

It's Hosted is at an early stage. Please open an issue before a large change: the [scope](docs/PRODUCT.md) is
deliberately small.

```bash
pnpm install
pnpm test && pnpm lint && pnpm typecheck && pnpm build
```

Needs Node.js 24 and pnpm. `pnpm test:docker` creates and removes containers, so it only runs with
`ITS_HOSTED_DISPOSABLE_DOCKER=1`. Use it on a throwaway machine, never on a server with real services.

Features start as an OpenSpec change in `openspec/changes/`. [AGENTS.md](AGENTS.md) lists the rules that apply to
people and agents alike. Contributions are accepted under [AGPL-3.0-or-later](LICENSE).
