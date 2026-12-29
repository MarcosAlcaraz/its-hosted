## 1. Connect

- [ ] 1.1 Add the folder check and its correction. Done when tests cover `~/.config` with mode `0775`, a refusal, a folder of someone else and one outside the home.
- [ ] 1.2 Add the key and the host key check with stand-ins for OpenSSH. Done when tests cover an existing key, a different fingerprint and a changed known key.
- [ ] 1.3 Store the token and the profile. Done when tests cover hidden input, an invalid token, other profiles kept and an interruption.

## 2. Use

- [ ] 2.1 Use `connect` in the acceptance test against the real installer. Done when it type-checks and is in the CI Docker job. That job runs it, and has to pass before the change is merged.
- [ ] 2.2 Rewrite the client guide in both languages, with the manual steps at the end. Done when a test finds each documented option in the command.
- [ ] 2.3 Run every check. Done when `pnpm test`, `pnpm lint`, `pnpm typecheck` and `pnpm build` pass.
