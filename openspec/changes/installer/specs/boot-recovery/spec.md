## ADDED Requirements

### Requirement: Apps return after a restart
After the machine restarts, running apps SHALL be reachable again without help, also when the private address appears later than Docker.

#### Scenario: Late address
- **WHEN** the gateway cannot start because its private address does not exist yet
- **THEN** the server starts it again until it works, and the apps answer within 1 minute after the address exists

#### Scenario: Stopped on purpose
- **WHEN** the owner stops the gateway's container and it ends without an error
- **THEN** the server does not start it

#### Scenario: Foreign container
- **WHEN** the configured name belongs to a container that is not the gateway of this installation
- **THEN** it is not started
