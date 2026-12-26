# gateway-isolation Specification

## Purpose
Keep apps from reaching the gateway or each other through it, and keep request data out of its log.

## Requirements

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

#### Scenario: Private bind that cannot serve clients
- **WHEN** the private bind address is an IPv6 address other than loopback, where Docker hides every client behind the edge address
- **THEN** the configuration is refused, while IPv4 addresses and IPv6 loopback are accepted

### Requirement: No request data in gateway logs
The gateway's log MUST NOT contain the URI or headers of a request it served or failed to serve.

#### Scenario: Proxy request fails
- **WHEN** a request with a secret in its query string and in a header fails in the reverse proxy
- **THEN** the gateway's log does not contain the secret
