# build-logs Specification

## Purpose
Keep build logs small and give an agent what it needs to fix a failed build.

## Requirements

### Requirement: Actionable failure
A failed build SHALL report the service, the failing step and at most the last 80 log lines, marked as untrusted output. The full log SHALL be available through the API.

#### Scenario: Compile error
- **WHEN** `RUN pnpm build` fails for `web`
- **THEN** the result has service `web`, that step and the final log lines

### Requirement: Bounded logs
Stored logs MUST be limited in size and removed with their release.

#### Scenario: Very long log
- **WHEN** a build prints more than the limit
- **THEN** the start and the end are kept with a marker between them
