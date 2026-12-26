## ADDED Requirements

### Requirement: Safe container definition
Every app container MUST run without privileged mode, host network, host PID or IPC namespace, host bind mounts, devices, the Docker socket or published ports, and MUST have memory, CPU and PID limits.

#### Scenario: Default service
- **WHEN** a service is created without explicit resources
- **THEN** its definition has the default limits, `no-new-privileges` and the reduced capability list

#### Scenario: Above the maximum
- **WHEN** a service asks for more memory than the server allows per service
- **THEN** creation is refused with code `limit_exceeded` and no container exists

### Requirement: Bounded logs
App container logs SHALL be rotated so that they cannot fill the disk.

#### Scenario: Rotation configured
- **WHEN** a container definition is produced
- **THEN** it sets a maximum log file size and count
