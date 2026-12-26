# private-access Specification

## Purpose
Give each app one private address that stays the same across releases and restarts while the port range does not change.

## Requirements

### Requirement: Stable private address
Each app with a routed service SHALL keep the same private port across releases, and it SHALL be published only on the configured private address.

#### Scenario: New release
- **WHEN** an app is deployed again
- **THEN** its address does not change

#### Scenario: Range used up
- **WHEN** no port is free
- **THEN** the operation fails with code `no_free_port` and other apps are unaffected

#### Scenario: Port of a deleted app
- **WHEN** an app is deleted
- **THEN** its port goes to another app only after the gateway has stopped serving the deleted app, and when the gateway refuses or cannot receive the change the app keeps its port

#### Scenario: Range changed
- **WHEN** the server starts with a private port range that no longer contains an app's port
- **THEN** the app moves to a free port in the range before the gateway is rebuilt, and when too few ports are free no app moves and the server refuses to start

### Requirement: Path routing
The gateway SHALL send a request to the service with the longest matching route. A route matches its own path and every path below it, in whole segments.

#### Scenario: Back end route
- **WHEN** `/api/users` is requested and routes `/` and `/api` exist
- **THEN** the `/api` service receives `/api/users`

#### Scenario: Path that only starts with the same letters
- **WHEN** `/apiv2` is requested and routes `/` and `/api` exist
- **THEN** the `/` service receives `/apiv2`

### Requirement: Recovery
The gateway configuration SHALL be rebuilt from stored state when the server starts.

#### Scenario: Gateway restarted empty
- **WHEN** Caddy starts without configuration
- **THEN** the server loads the configuration of every running app

#### Scenario: Gateway recreated
- **WHEN** Caddy's container is recreated, for example after the private port range changed
- **THEN** the server, started with only its environment, uses Docker with the instance id it stored at its first start, joins Caddy to the release networks of the stored routes again before it loads them, and the apps are served on their ports in the new range

#### Scenario: Change before the next check
- **WHEN** Caddy's container was recreated and one app's routes or probe targets change before the next check
- **THEN** the server joins Caddy to the release networks of every app the loaded configuration keeps, and the other apps stay reachable

#### Scenario: Docker stalls while the server stops
- **WHEN** the server stops while Docker does not answer an inspection of Caddy's container or of a release network
- **THEN** the gateway stops without waiting for Docker's answer and joins no network

#### Scenario: Docker is joining a network while the server stops
- **WHEN** the server stops while Docker is joining Caddy to a release network
- **THEN** the server keeps its data directory locked until Docker has answered and joins no further network, and the next server finds that network joined

#### Scenario: Docker takes longer to join a network than the server has to stop
- **WHEN** the server was told to stop, its time to stop has passed and Docker is still joining Caddy to a release network
- **THEN** the process does not end and its data directory stays locked until Docker has answered, however often it is told to stop, and no further change is sent to Docker

#### Scenario: Refused change
- **WHEN** Caddy refuses or cannot receive a change of an app's routes
- **THEN** the stored routes stay as they were, and the previous release keeps its traffic

#### Scenario: Answer lost
- **WHEN** Caddy applies a change of an app's routes but its answer does not arrive
- **THEN** the server loads the stored routes again before it reports the failure

#### Scenario: Caddy stalls while the server stops
- **WHEN** the server stops during a change and Caddy answers neither the change nor the load of the stored routes after it
- **THEN** the gateway cancels that load at its own deadline, shorter than the server's stop budget, and stops

### Requirement: Resolvable upstreams
The gateway SHALL reach every service by a name that fits in one DNS label and that no other container answers to.

#### Scenario: Longest names
- **WHEN** an app, release and service each have the longest valid name
- **THEN** the gateway routes and probes the service

#### Scenario: Copied labels with another service's alias
- **WHEN** a container carries this installation's labels but its stored name or network aliases are not those of its own service, or its app, release or service label is not a valid name, such as another service's alias
- **THEN** the engine refuses to start it

#### Scenario: Upstream of another scope
- **WHEN** a route or probe target names a release network of another app, release or installation, or a release or service that is not a valid name
- **THEN** the gateway refuses it and loads nothing, and the alias it dials is always derived from the stored instance id, the route's app and the upstream's release and service
