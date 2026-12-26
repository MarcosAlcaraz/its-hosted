## 1. Manifest

- [ ] 1.1 Add the schema and a loader with readable errors. Done when tests cover valid, unknown field, repeated route and secret-looking names.

## 2. Packing

- [ ] 2.1 Add file selection with fixed exclusions and ignore files. Done when tests cover forced includes and nested ignore files.
- [ ] 2.2 Add the reproducible archive and preview summary. Done when packing the same folder twice gives the same digest.

## 3. Intake

- [ ] 3.1 Add `POST /v1/sources` with streaming, limits and safe extraction. Done when tests cover traversal, links, duplicates and a decompression bomb.
- [ ] 3.2 Remove unused sources after 24 hours. Done when a test with a fake clock passes.
- [ ] 3.3 Run every check. Done when `pnpm test`, `pnpm lint`, `pnpm typecheck` and `pnpm build` pass.
