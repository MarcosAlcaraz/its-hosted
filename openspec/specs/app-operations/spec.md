# app-operations Specification

## Purpose

Go back to a kept release, read recent logs, and stop and start an app.

## Requirements

### Requirement: Rollback
A rollback SHALL use a kept release and the same health gate.

#### Scenario: Previous release
- **WHEN** rollback is requested without a target
- **THEN** the last successful release before the current one becomes live

#### Scenario: Release no longer kept
- **WHEN** the target images were removed
- **THEN** it fails with code `release_unavailable` and lists the available ones

### Requirement: Bounded logs
App logs SHALL be returned per service with a line limit and marked as untrusted output.

#### Scenario: Default request
- **WHEN** logs are requested without options
- **THEN** at most 200 recent lines per service are returned

### Requirement: Stop and start
A stopped app SHALL stay stopped after a server restart and keep its address.

#### Scenario: Restart
- **WHEN** the server restarts while an app is stopped
- **THEN** the app is still stopped
