# container-policy Specification

## Purpose
Run every app container with fixed limits and without any option that could reach the host.

## Requirements

### Requirement: Safe container definition
Every app container MUST run without privileged mode, host network, host PID, IPC or cgroup namespace, host bind mounts, devices, the Docker socket or published ports, and MUST have memory, CPU and PID limits.

#### Scenario: Default service
- **WHEN** a service is created without explicit resources
- **THEN** its definition has the default limits, `no-new-privileges` and the reduced capability list

#### Scenario: Above the maximum
- **WHEN** a service asks for more memory than the server allows per service
- **THEN** creation is refused with code `limit_exceeded` and no container exists

#### Scenario: Unsafe container at start
- **WHEN** a start is requested for a container that carries this installation's labels but whose stored configuration has privileged mode, a host mount, a device, a published port, a host namespace, an added capability, a missing limit or log limits other than the policy's
- **THEN** the start is refused with code `unsafe_definition` and the container is not started

#### Scenario: Unsafe volume at start
- **WHEN** a start is requested for a container that mounts a named volume, or a volume that uses another driver or local driver options
- **THEN** the start is refused with code `unsafe_definition` and the container is not started

#### Scenario: Volume declared by the image
- **WHEN** an image declares a volume and Docker created it as a plain anonymous volume
- **THEN** the container starts

### Requirement: Bounded logs
App container logs SHALL be rotated so that they cannot fill the disk.

#### Scenario: Rotation configured
- **WHEN** a container definition is produced
- **THEN** it sets a maximum log file size and count
