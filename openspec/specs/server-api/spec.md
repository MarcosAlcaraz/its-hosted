# server-api Specification

## Purpose
Give every client one authenticated HTTP API with validated configuration, predictable errors and long operations that
survive a lost connection.

## Requirements

### Requirement: Authenticated API
Every `/v1` route SHALL require a valid bearer token with the scope the route declares. `/healthz` SHALL be the only route without authentication and MUST NOT reveal versions or state.

#### Scenario: Missing token
- **WHEN** a request to `/v1/server` has no token
- **THEN** it answers `401` with code `unauthorized`

#### Scenario: Insufficient scope
- **WHEN** a `read` token calls a route that needs `deploy`
- **THEN** it answers `403` with code `forbidden` and nothing changes

### Requirement: Safe configuration
The server MUST validate its configuration at start and refuse to start on an invalid value. The API address SHALL default to `127.0.0.1`.

#### Scenario: Invalid value
- **WHEN** `ITS_HOSTED_API_PORT` is `abc`
- **THEN** the process exits with a non-zero code and names the variable

### Requirement: Durable operations
The server SHALL store long operations so a client can read their result after reconnecting.

#### Scenario: Restart during an operation
- **WHEN** the server restarts while an operation is running
- **THEN** that operation is reported as `failed` with code `interrupted`

#### Scenario: Second server on the same data
- **WHEN** a second server starts with the data directory of a running one
- **THEN** it refuses to start and the running server's operations are unchanged

### Requirement: Server status
`GET /v1/server` SHALL return the version, uptime and free memory and disk to any token with the `read` scope.

#### Scenario: Read status
- **WHEN** a `read` token requests `/v1/server`
- **THEN** it receives those values and nothing about software not managed by this installation

### Requirement: Safe logs
Logs MUST NOT contain error messages, stacks, request URLs, query strings or headers. A request is logged by method, route pattern and status; an error by its type and code.

#### Scenario: Credential in a URL
- **WHEN** a request URL carries a token in its path or query
- **THEN** no log line contains it
