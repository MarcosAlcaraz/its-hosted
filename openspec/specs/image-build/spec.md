# image-build Specification

## Purpose
Build images from uploaded sources on the server without starving it or reading anything outside the source.

## Requirements

### Requirement: Limited builds
Builds SHALL run in the dedicated builder with CPU, memory and time limits, and no more than the configured number at once.

#### Scenario: Two requests
- **WHEN** two builds are requested with concurrency 1
- **THEN** the second is `queued` until the first finishes

#### Scenario: Timeout
- **WHEN** a build passes the time limit
- **THEN** it is stopped and fails with code `build_timeout`

### Requirement: Confined Dockerfile
The build MUST use a Dockerfile and context inside the uploaded source, and MUST NOT grant insecure entitlements.

#### Scenario: Dockerfile outside
- **WHEN** the manifest points to `../Dockerfile`
- **THEN** the build is refused with code `invalid_manifest`

### Requirement: Disk protection
A build SHALL be refused when free disk is below the configured minimum.

#### Scenario: Low disk
- **WHEN** free space is under the minimum
- **THEN** the operation fails with code `low_disk` before building
