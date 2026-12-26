# app-manifest Specification

## Purpose
Describe an app and its services in one file that the client and the server check in the same way.

## Requirements

### Requirement: Validated manifest
The system SHALL validate `its-hosted.yaml` with one shared schema and reject unknown fields. App and service names MUST match `^[a-z][a-z0-9-]{1,30}$`.

#### Scenario: Front end and back end
- **WHEN** a manifest has `web` with route `/` and `api` with route `/api`
- **THEN** it is valid and describes one app with two services

#### Scenario: Repeated route
- **WHEN** two services declare the same route
- **THEN** validation fails and names both services

#### Scenario: Secret-looking variable
- **WHEN** `env` contains `STRIPE_SECRET`
- **THEN** validation fails and the message does not include the value
