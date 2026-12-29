## 1. Boot

- [ ] 1.1 Start a gateway that stopped with an error. Done when tests with the fake engine cover the wait between attempts, one stopped on purpose, each setting that differs, an unknown one and stopping the server meanwhile.
- [ ] 1.2 Remove `depends_on` and add `test:docker` tests: the first start and a later one fail because the address is missing, the address appears, and an app answers without help; and containers with copied labels and another mount, entrypoint, `CADDY_ADMIN` or a foreign network with a copied label are not started. Done when `deploy/compose.yaml` has no `depends_on` and the tests type-check and are in the CI Docker job. That job runs them, and has to pass before the change is merged.

## 2. Installer

- [ ] 2.1 Add checks, questions, `--dry-run` and settings. Done when tests with stand-ins cover each failed check, that a dry run writes nothing and that existing values are kept.
- [ ] 2.2 Add the installation and the setup code for the panel. Done when a second run changes nothing.
- [ ] 2.3 Add the SSH account and `client add|remove`. Done when tests cover a refused `sshd` file, an earlier rule that lifts a limit, an account that already exists, a key with options in it and a second key.
- [ ] 2.4 Add the hold, and the update with copy and return. Done when tests cover a change during the hold, a request that is paused before its transaction while the hold is set, an operation that does not end, a server that does not become healthy and the number of copies.
- [ ] 2.5 Add `status` and `uninstall`. Done when tests cover kept data, `--delete-data` and unrelated containers.

## 3. Use

- [ ] 3.1 Use the installer in the acceptance test in place of its manual steps, and add update and removal. Done when it type-checks and is in the CI Docker job. That job runs it, and has to pass before the change is merged.
- [ ] 3.2 Rewrite the guide in both languages around the installer, with updates, removal and manual steps at the end. Done when tests find each documented command and setting in the script.
- [ ] 3.3 Run every check. Done when `pnpm test`, `pnpm lint`, `pnpm typecheck` and `pnpm build` pass.
