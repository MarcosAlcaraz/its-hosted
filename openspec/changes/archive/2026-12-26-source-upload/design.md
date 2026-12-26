## Context
Deploying must work from a local folder, without a git remote or a registry, and without leaking secrets or trusting the archive. See `docs/ARCHITECTURE.md` for the overall design.

## Goals / Non-Goals

**Goals:**
- Predictable uploads that the user can inspect.
- Hostile archives cannot escape their folder or fill the disk.

**Non-Goals:**
- Generating Dockerfiles. The agent writes them in the project, where the developer can review them.
- Git as a source.

## Decisions
- The manifest has `name`, optional plain `env`, and `services` (1 to 5). A service has `path`, `dockerfile`, optional `port`, `route`, `health`, `resources` and `env`.
- `env` is for public configuration. Names that look secret (`*_TOKEN`, `*_SECRET`, `*_PASSWORD`, `*_KEY`) are refused with a hint, because secrets arrive in milestone 2.
- Archive format: gzip-compressed tar, in path order with fixed timestamps, so equal content gives an equal digest.
- Always excluded: `.git`, `node_modules`, `.env` and `.env.*` except `.env.example`, private keys (`*.pem`, `*.key`, `id_*`) and `.ferrum`. A folder with one of these names is left out with everything in it. `.gitignore` and `.dockerignore` are applied after that and cannot re-include them.
- Limits: 500 MiB compressed, 2 GiB extracted, 50 000 files. All configurable on the server.
- Only regular files and directories are accepted. Links are refused instead of resolved, hard links too: a file with
  more than one name could give an environment file or a key an ordinary name and bypass the fixed exclusions.
- Services are keyed by name under `services`. Paths in the manifest (`path`, and `dockerfile` relative to it) cannot be
  absolute or contain `..`. `route` and `health` need a `port`. `resources` uses the engine's names (`memoryMiB`, `cpus`,
  `pids`). The loader reports YAML errors by line, column and code only, never the text around them, which may hold a value.
  Validation messages name only declared fields and keys that pass their own check (service and variable names). Other
  keys appear as `*` or are counted ("has 2 fields that are not known"), and a repeated route is reported only when the
  route and the service names are valid, so a message never repeats text the schema did not accept.
- `.gitignore` and `.dockerignore` are read in every folder and apply to that folder and below, with git's precedence (deeper
  and later rules win). Both use gitignore rules, matched case-sensitively like git without `core.ignoreCase`, so a `.dockerignore` pattern without `/` also matches in subfolders, which
  can leave out more than Docker would. The preview lists the files that look like secrets and stayed local. An ignore
  file is opened once, like an archive file (no links followed, `O_NONBLOCK`), and read through that descriptor only if
  it is a regular file with one name; otherwise it is not read, and the walk reports it unless a rule leaves it out.
  All rules are rewritten relative to the project folder and kept in one list, deeper ones last, so a folder that a deeper
  file includes again comes back with its content. The selection was compared with `git ls-files` on 400 random projects.
- A tar must close with its end marker. Without it the archive was cut short and is refused, even in a complete gzip.
- Manifest keys must be text: a plain `true` or `1` would silently replace the service named `"true"` or `"1"`.
- The archive holds regular files only, in path order, with owner 0, mode 0644 or 0755, the time 1980-01-01 and PAX headers
  for long paths. Each file is opened without following links and with `O_NONBLOCK`, so a file replaced by a pipe cannot
  hang packing, and the open file must still be a regular file with one name, the size selected and the same device and
  inode as at selection, so another file renamed over the path (an excluded environment file of the same size) is
  refused. Where the file system reports no inode numbers, the other checks are all that is left.
  Node cannot open a path relative to an open folder, so a parent folder replaced between selection and packing is not
  detected; the packer runs as the developer on their own files, so whoever can replace it can already read them.
- `POST /v1/sources` (scope `deploy`) takes `application/gzip` and streams it: compressed bytes are counted and hashed,
  then decompressed and parsed entry by entry. The extracted size and file count are checked from each header before its
  body is written, and the decompressed tar is also capped (extracted limit plus 4 KiB per entry), so headers and padding
  cannot be used to inflate it. The file count covers every file and folder created, including the parent folders a
  path needs without naming them; folders are made one at a time, after counting. A path longer than 4095 bytes (Linux's
  `PATH_MAX`) is refused before it is split, and a path deeper than the file budget left is refused before its folders
  are listed, so a long PAX path costs no more than its length. `./` and its other spellings stand for
  the folder itself: allowed once, counted like any entry, refused as a repeated path. Each chunk is written until the
  file has taken all of it. Entries are written with `O_EXCL | O_NOFOLLOW` into a new folder under `sources/.staging`,
  then the folder is renamed to `sources/<id>`, with a random id that never changes, and recorded with `reply.audited`.
  On any failure the folder is removed before the answer. The extractor reads the request through a stream of its own,
  so a failed extraction never destroys the request and its connection. A request already closed before its end when
  extraction starts (the client left while the staging folder was made) fails as ended early. A refusal sent before the body ends carries
  `Connection: close`, the unread rest is read and dropped, and the connection closes once the answer is sent. Answers: `201`, `400 invalid_archive`, `413 source_too_large`.
  Error texts are fixed: entry names never appear in answers, logs or the audit log.
- Server limits: `ITS_HOSTED_SOURCE_MAX_BYTES`, `ITS_HOSTED_SOURCE_MAX_EXTRACTED_BYTES`, `ITS_HOSTED_SOURCE_MAX_FILES`.
- A source unused for 24 hours is removed by an hourly sweep that reads the injected clock: its record is deleted in one
  transaction, then its folder. A later change marks a source as used (`markUsed`) in the same transaction as the work that
  needs it. The sweep is internal bookkeeping and has no audit record. At start the server empties `sources/.staging`,
  removes folders without a record and records without a folder. Only folders named like a generated id (`src_` and 32
  hex digits) count: any other entry was not made by the server and is left alone. When the server stops, running uploads are cut short
  (`503 interrupted`) and their folders removed before the store closes. This holds from the start of extraction until
  the source is committed: the service checks the stopping state before and after moving the folder into place, and
  `commit` refuses once stopping has begun.

## Risks / Trade-offs
- Projects that rely on symlinks fail. The error lists the first links found in its `paths` field, apart from its fixed
  message: file names are untrusted text and never part of a message.
- `id_*` also matches ordinary files such as `id_utils.ts`. They stay local and are listed in the preview.
- Each upload is bounded, but a token with the `deploy` scope can upload many sources within 24 hours. Free disk space is
  reported by `GET /v1/server`.
