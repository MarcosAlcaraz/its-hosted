## ADDED Requirements

### Requirement: Apps return after a restart
After the machine restarts, running apps SHALL be reachable again without help, also when the private address appears later than Docker.

#### Scenario: Late address
- **WHEN** the gateway cannot start because its private address does not exist yet
- **THEN** the server starts it again until it works, and the apps answer within 1 minute after the address exists

#### Scenario: Stopped on purpose
- **WHEN** the owner stops the running gateway's container
- **THEN** the server does not start it

#### Scenario: Foreign container
- **WHEN** the container with the configured name and labels has another image, entrypoint, command, environment, mount, capability or network than the gateway of this installation
- **THEN** it is not started

#### Scenario: First start without the address
- **WHEN** the containers are created before the private address exists
- **THEN** the server starts anyway, and starts the gateway once the address exists
