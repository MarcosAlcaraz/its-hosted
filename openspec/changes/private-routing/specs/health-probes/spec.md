## ADDED Requirements

### Requirement: Probe through the gateway
A release SHALL be probed through the gateway before it receives traffic, with a total time limit.

#### Scenario: Slow start
- **WHEN** the service answers `503` and then `200` within the limit
- **THEN** the probe succeeds

#### Scenario: Never healthy
- **WHEN** the service does not become healthy in time
- **THEN** the probe fails and reports the last status or connection error
