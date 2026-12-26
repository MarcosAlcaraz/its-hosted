## ADDED Requirements

### Requirement: No lateral path
Gateway listeners and the admin API MUST NOT be reachable from an app network.

#### Scenario: App tries the gateway
- **WHEN** a container in an app network connects to Caddy on any private, probe or admin port
- **THEN** the connection fails
