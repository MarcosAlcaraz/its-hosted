## ADDED Requirements

### Requirement: See apps
The panel SHALL list every app with its state, private address and current release, and SHALL NOT show anything that this installation did not create.

#### Scenario: Unrelated containers
- **WHEN** the server also runs containers of other software
- **THEN** they do not appear

### Requirement: Explain failures
The page of an app SHALL show why its last release failed, with the service, the reason and the last lines, labelled as output of the app.

#### Scenario: Broken version
- **WHEN** a deploy failed because a service never became healthy
- **THEN** the page shows that service, the reason and its last lines, and that the previous release still serves

### Requirement: Operate apps
The owner SHALL be able to roll back, stop and start an app, with the same checks as a client.

#### Scenario: Roll back
- **WHEN** the owner chooses a kept release and confirms
- **THEN** it becomes live only after it is healthy

#### Scenario: Agent at work
- **WHEN** an operation is already changing the app
- **THEN** the action is refused and the page shows the running operation
