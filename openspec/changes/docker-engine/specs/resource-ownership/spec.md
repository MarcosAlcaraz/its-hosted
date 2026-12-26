## ADDED Requirements

### Requirement: Only own objects
The engine SHALL list, stop and remove only containers, networks, volumes and images that carry this installation's instance label.

#### Scenario: Foreign container
- **WHEN** a removal is requested for a container without the label
- **THEN** it is refused with code `not_owned` and the container is untouched

#### Scenario: Listing
- **WHEN** the host runs unrelated containers
- **THEN** they do not appear in any result

### Requirement: Two installations
The engine MUST NOT treat objects of another It's Hosted instance as its own.

#### Scenario: Other instance
- **WHEN** a container carries a different instance id
- **THEN** it is treated as foreign
