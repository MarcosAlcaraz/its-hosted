# resource-ownership Specification

## Purpose
Keep the engine from changing or listing Docker objects that this installation did not create.

## Requirements

### Requirement: Only own objects
The engine SHALL list, stop and remove only containers, networks and images that carry this installation's instance label. It MUST NOT delete volumes.

#### Scenario: Foreign container
- **WHEN** a removal is requested for a container without the label
- **THEN** it is refused with code `not_owned` and the container is untouched

#### Scenario: Listing
- **WHEN** the host runs unrelated containers
- **THEN** they do not appear in any result

#### Scenario: Image removal
- **WHEN** an own image is removed
- **THEN** its untagged parent images are kept

### Requirement: Two installations
The engine MUST NOT treat objects of another It's Hosted instance as its own.

#### Scenario: Other instance
- **WHEN** a container carries a different instance id
- **THEN** it is treated as foreign

### Requirement: Release network isolation
A service MUST join only the network created for its own app and release, and MUST NOT join a network that replaced it.

#### Scenario: Similar names
- **WHEN** app `shop-api` has release `r1` and app `shop` has release `api-r1`
- **THEN** each release gets its own network and container names, and a service of one never joins the other's network

#### Scenario: Replaced network
- **WHEN** a release network is removed and created again under the same name after a service was created on it
- **THEN** starting the service is refused with code `conflict` and the container is not started

#### Scenario: Network bound by name only
- **WHEN** a start is requested for a container whose stored network mode or endpoint names the release network without its id
- **THEN** the start is refused with code `conflict` and the container is not started

#### Scenario: Network replaced during the start
- **WHEN** the release network is replaced after the engine checked it and before Docker starts the container
- **THEN** Docker finds no network with the pinned id and the container joins no network
