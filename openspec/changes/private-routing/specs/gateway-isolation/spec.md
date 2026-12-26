## ADDED Requirements

### Requirement: No lateral path
Gateway listeners and the admin API MUST NOT be reachable from an app network.

#### Scenario: App tries the gateway
- **WHEN** a container in an app network connects to Caddy on any private, probe or admin port
- **THEN** the connection fails

#### Scenario: App tries the published private address
- **WHEN** private ports are published on a host address other than loopback and an app connects to that address
- **THEN** the app gets no answer, while a client of the host's network is served

#### Scenario: Listener on every interface
- **WHEN** the edge, control or private bind address is `0.0.0.0` or `::`
- **THEN** the configuration is refused
