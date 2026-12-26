## MODIFIED Requirements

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
