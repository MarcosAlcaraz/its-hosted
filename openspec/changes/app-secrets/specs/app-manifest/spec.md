## ADDED Requirements

### Requirement: Declared secrets
A manifest SHALL be able to list the names of the secrets that an app or a service needs. It MUST NOT hold their values.

#### Scenario: Valid list
- **WHEN** service `api` has `secrets: [STRIPE_SECRET]`
- **THEN** the manifest is valid

#### Scenario: Also in env
- **WHEN** a name is in `env` and in `secrets` of the same service
- **THEN** validation fails and names the variable

#### Scenario: Value in the list
- **WHEN** an entry of `secrets` is not a valid variable name, such as `STRIPE_SECRET=abc`
- **THEN** validation fails and the message does not repeat the entry
