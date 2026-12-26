## ADDED Requirements

### Requirement: Stable private address
Each app with a routed service SHALL keep the same private port across releases, and it SHALL be published only on the configured private address.

#### Scenario: New release
- **WHEN** an app is deployed again
- **THEN** its address does not change

#### Scenario: Range used up
- **WHEN** no port is free
- **THEN** the operation fails with code `no_free_port` and other apps are unaffected

#### Scenario: Range changed
- **WHEN** the server starts with a private port range that no longer contains an app's port
- **THEN** the app moves to a free port in the range before the gateway is rebuilt, and when too few ports are free no app moves and the server refuses to start

### Requirement: Path routing
The gateway SHALL send a request to the service with the longest matching route.

#### Scenario: Back end route
- **WHEN** `/api/users` is requested and routes `/` and `/api` exist
- **THEN** the `/api` service receives `/api/users`

### Requirement: Recovery
The gateway configuration SHALL be rebuilt from stored state when the server starts.

#### Scenario: Gateway restarted empty
- **WHEN** Caddy starts without configuration
- **THEN** the server loads the configuration of every running app

#### Scenario: Refused change
- **WHEN** Caddy refuses or cannot receive a change of an app's routes
- **THEN** the stored routes stay as they were, and the previous release keeps its traffic
