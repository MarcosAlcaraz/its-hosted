# app-deploy Specification

## Purpose

Turn an uploaded source into a running release of an app, and give it the traffic only when it is healthy.

## Requirements

### Requirement: Health-gated switch
A new release SHALL receive traffic only after every service passes its probe. If any step fails, the previous release MUST keep serving and the failed containers and network SHALL be removed.

#### Scenario: Broken version
- **WHEN** a live app is deployed with a version that never becomes healthy
- **THEN** the address still serves the previous release and the operation fails with the service, reason and last log lines

#### Scenario: First deploy
- **WHEN** an app is deployed for the first time and is healthy
- **THEN** the operation succeeds with its private address

### Requirement: One operation per app
The server MUST NOT run two changing operations on the same app at once.

#### Scenario: Concurrent deploy
- **WHEN** a deploy is requested while another runs for that app
- **THEN** it answers `409` with code `app_busy` and the running operation id

### Requirement: Crash recovery
The server SHALL return to a consistent state after a crash at any step.

#### Scenario: Crash while probing
- **WHEN** the server stops during `probing` and starts again
- **THEN** the unfinished release is `failed` and cleaned up, and the previous one is live

### Requirement: Memory budget
A deploy SHALL be refused before starting containers when its limits do not fit the budget.

#### Scenario: Not enough memory
- **WHEN** the new release does not fit
- **THEN** it fails with code `insufficient_memory` and the previous release is untouched
