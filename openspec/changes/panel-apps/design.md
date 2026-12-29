## Context
`AppService` already does everything these pages need. The first real installation showed that two services with the
default limits take the whole budget of a small server during a deploy, and nobody sees it before a deploy is refused.

## Goals / Non-Goals

**Goals:**
- The owner finds out why an app fails in one page.
- Agent and owner see the same numbers about memory.

**Non-Goals:**
- Deploying from the browser, editing the manifest, or a terminal.
- Charts, history of metrics or alerts.
- Deleting apps (`approvals`).

## Decisions
- Owner routes call the same `AppService` methods as `/v1`, with `createdBy` null and source `panel` in the record. Nothing
  about releases is written twice.
- Operations are followed by asking every 2 seconds while one runs and every 15 seconds otherwise, and not at all while the
  tab is hidden. No open connections, so stopping the server stays simple.
- Rollback and stop ask for confirmation in the page. They do not need the password: an agent may do them too.
- Logs are shown as plain text in a block labelled as output of the app, without interpreting terminal escapes or links.
- `GET /v1/server` gains `apps: { memoryBudgetMiB, memoryReservedMiB }`. It is an added field, so older clients keep
  working. `server_status` shows it, and says that a new release needs its memory next to the current one.
- The page of an app shows whether its next deploy fits: the memory of the current release compared with what is free.
- The default limit of a service stays at its current value: lowering it would break apps that already run.

## Risks / Trade-offs
- An operation started by an agent appears up to 15 seconds late. That is acceptable for one owner.
