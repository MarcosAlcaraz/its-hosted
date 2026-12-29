## ADDED Requirements

### Requirement: Only the owner writes values
Secret values SHALL be written in the panel or with the admin CLI. A client token MUST NOT write or read them, and nobody can read a stored value back.

#### Scenario: Agent asks for a secret
- **WHEN** a client reads the status of an app
- **THEN** it gets the names and whether each one is set, and never a value

#### Scenario: Value as an argument
- **WHEN** `secret set` gets a value as an argument
- **THEN** it fails, does not repeat the value and explains how to pass it

### Requirement: Encrypted at rest
Values MUST be stored encrypted, bound to their app and name, with a key that is not in the database.

#### Scenario: Copy of the database
- **WHEN** someone has the database file without the key file
- **THEN** it does not contain the value in readable form

### Requirement: Missing secrets stop a deploy
A deploy SHALL fail before building when a declared secret has no value.

#### Scenario: First deploy
- **WHEN** `STRIPE_SECRET` is declared and not set
- **THEN** it fails with code `missing_secrets`, the name and where the owner writes it, and nothing is built

### Requirement: Least exposure
A service SHALL get only the secrets it declares, when its container is created. Values MUST NOT be part of a build, an image or the stored release.

#### Scenario: Two services
- **WHEN** only `api` declares `STRIPE_SECRET`
- **THEN** `web` does not have it

### Requirement: Changes apply safely
A changed value SHALL reach the app only with a new release that passes the health gate.

#### Scenario: Wrong value
- **WHEN** the owner applies a value with which the app does not become healthy
- **THEN** the current release keeps serving and the failure is shown

### Requirement: Values are removed from output
Every exact occurrence of a secret value of an app SHALL be replaced in logs, failures, results and errors before they are stored or leave the server. This includes replaced values that a container still has. Values shorter than 8 characters MUST be refused.

#### Scenario: App prints its secret
- **WHEN** an app logs the value of `STRIPE_SECRET`
- **THEN** clients and the panel see `[secret STRIPE_SECRET]`

#### Scenario: Value replaced while the app runs
- **WHEN** the owner replaces a value, and the container created with the old one logs it
- **THEN** the old value is replaced in the output too

#### Scenario: Short value
- **WHEN** the owner writes a value of 4 characters
- **THEN** it is refused, with the advice to use `env` for settings that are not secret
