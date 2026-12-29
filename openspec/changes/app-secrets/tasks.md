## 1. Declare and store

- [ ] 1.1 Add `secrets` to the manifest. Done when tests cover a name in both places, a repeated name and the message for a secret in `env`.
- [ ] 1.2 Add the encrypted store and key file. Done when tests cover a moved row, a wrong key, file mode and that the database file does not contain the value.
- [ ] 1.3 Add the owner routes and the CLI. Done when tests cover set, replace, remove, a value that is too short, a value as argument and records without the value.

## 2. Use

- [ ] 2.1 Refuse a deploy with missing secrets before the build. Done when a test shows that no build was queued.
- [ ] 2.2 Pass values to the containers and add "apply". Done when tests cover a deploy, a rollback, a changed value and a failed "apply" that keeps the current release.
- [ ] 2.3 Remove values from logs and failures. Done when tests cover one line, several lines, a value cut by the line limit, an engine error, a stored failure, and an old value that a running container still prints.
- [ ] 2.4 Add a `test:docker` test: the service that declares the secret has it, and the other service and the image do not. Done when it type-checks and is in the CI Docker job. That job runs it, and has to pass before the change is merged.

## 3. Panel and guides

- [ ] 3.1 Add the secrets of an app to its page, with pasting. Done when component tests cover missing ones, saving and that the field is emptied.
- [ ] 3.2 Show names in `app_status` and `missing_secrets` in `deploy`, update the guides in both languages with the limit of the filter. Done when tool tests pass and no result has a value.
- [ ] 3.3 Run every check. Done when `pnpm test`, `pnpm lint`, `pnpm typecheck` and `pnpm build` pass.
