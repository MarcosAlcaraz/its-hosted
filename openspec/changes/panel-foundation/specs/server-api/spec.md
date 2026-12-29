## MODIFIED Requirements

### Requirement: Authenticated API
Every `/v1` route SHALL require a valid bearer token with the scope the route declares. On the API listener, `/healthz` SHALL be the only route without authentication and MUST NOT reveal versions or state. The panel has a listener of its own, and its owner routes MUST NOT exist on the API listener.

#### Scenario: Missing token
- **WHEN** a request to `/v1/server` has no token
- **THEN** it answers `401` with code `unauthorized`

#### Scenario: Insufficient scope
- **WHEN** a `read` token calls a route that needs `deploy`
- **THEN** it answers `403` with code `forbidden` and nothing changes

#### Scenario: Owner route on the API listener
- **WHEN** a client requests an owner route on the API listener
- **THEN** it does not exist there
