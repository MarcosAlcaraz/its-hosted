## ADDED Requirements

### Requirement: Token lifecycle
The admin CLI SHALL create, list and revoke tokens. A token value MUST be shown only once and stored only as a hash.

#### Scenario: Create
- **WHEN** an admin runs `token create --name laptop --scope deploy`
- **THEN** the token is printed once and the database holds only its hash

#### Scenario: Revoke
- **WHEN** a token is revoked
- **THEN** the next request with it answers `401`
