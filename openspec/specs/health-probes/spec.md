# health-probes Specification

## Purpose
Give traffic to a new release only after it answered through the same gateway that will serve it.

## Requirements

### Requirement: Probe through the gateway
A release SHALL be probed through the gateway before it receives traffic, with a total time limit.

#### Scenario: Traffic after the probe
- **WHEN** an app's routes are switched to a new release
- **THEN** each routed service of the release is probed through the gateway, each service without a port must keep running, and the routes change only when every check passed

#### Scenario: Failed or timed-out probe
- **WHEN** a check of the new release fails or reaches its time limit
- **THEN** the previous release keeps the traffic and its stored routes, and the release's probe targets are removed

#### Scenario: Probe target that could not be removed
- **WHEN** Caddy refuses or cannot receive the removal of a release's probe targets
- **THEN** the next check of the running configuration removes them

#### Scenario: Two activations of one app
- **WHEN** an app's activation starts while an earlier one is still probing
- **THEN** it waits for the earlier one, and the app ends with the release activated last

#### Scenario: Cancelled activation
- **WHEN** the caller cancels an activation before its routes are stored, even while Caddy loads them
- **THEN** the previous release keeps the traffic and its stored routes

#### Scenario: Route without a probe
- **WHEN** a route to a service the app does not serve yet is set without an activation
- **THEN** it is refused with `GATEWAY_NOT_PROBED` and nothing is loaded

#### Scenario: Slow start
- **WHEN** the service answers `503` and then `200` within the limit
- **THEN** the probe succeeds

#### Scenario: Never healthy
- **WHEN** the service does not become healthy in time
- **THEN** the probe fails and reports the last status or connection error

#### Scenario: Request never settles
- **WHEN** an HTTP request of a probe neither answers nor fails, whatever its own time limit
- **THEN** the probe stops waiting for it at the attempt's time limit, cancels it, and fails at the total limit

#### Scenario: Docker does not answer
- **WHEN** an inspection of a service without a port has not answered when the time limit is reached
- **THEN** the probe fails at the limit, cancels the inspection and ignores a later report
