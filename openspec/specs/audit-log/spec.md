# audit-log Specification

## Purpose
Keep a durable record of who changed what, without storing secret values.

## Requirements

### Requirement: Every change is recorded
The server SHALL record each state-changing request with time, token name, action, target and outcome, including refused ones. Records MUST NOT contain secret values or token values.

#### Scenario: Refused request
- **WHEN** a `read` token tries to deploy
- **THEN** a record with outcome `denied` exists

#### Scenario: Secret in input
- **WHEN** a request body contains a field marked as secret in its schema
- **THEN** the record holds the field name and not its value

#### Scenario: Record cannot be written
- **WHEN** the record of a change cannot be written
- **THEN** the change is not applied and the client receives `500` with code `internal`
