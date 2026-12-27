## ADDED Requirements

### Requirement: One owner account
The installation SHALL have one owner, whose password is set with a one-time code that only the admin CLI creates. The password and the code MUST be stored only as hashes.

#### Scenario: First setup
- **WHEN** the owner enters a valid code and a password of 12 characters or more
- **THEN** the password is set, the code stops working and the owner is signed in

#### Scenario: Expired or used code
- **WHEN** a code older than 15 minutes or already used is entered
- **THEN** it is refused with the same answer as a wrong one and nothing changes

#### Scenario: Reset
- **WHEN** the owner sets a new password with a new code
- **THEN** every earlier session ends

### Requirement: Owner and clients are separate
A client token MUST NOT work on the panel, and an owner session MUST NOT work on the API of the clients.

#### Scenario: Token of an agent
- **WHEN** a `deploy` token calls an owner route on either listener
- **THEN** it is refused and nothing changes

### Requirement: Sessions are safe from apps
The session MUST NOT be stored or sent in a way that an app on another port of the same address could receive.

#### Scenario: App on the same address
- **WHEN** a signed-in owner opens an app served at the panel's address on another port
- **THEN** the request carries no session value and the panel has set no cookie

#### Scenario: Session ends
- **WHEN** a session has had no use for 12 hours, is 7 days old or was signed out
- **THEN** the next request with it answers `401`

### Requirement: Limited attempts
The server SHALL delay sign-in attempts from an address, as the gateway sees it, after repeated failures. The owner SHALL always be able to end the wait from the server.

#### Scenario: Guessing
- **WHEN** an address has failed 5 times
- **THEN** its next attempt is refused with code `too_many_attempts` and the seconds to wait, even with the right password

#### Scenario: Another address
- **WHEN** one address is waiting and the gateway sees the owner at a different one
- **THEN** the owner can sign in

#### Scenario: Shared address
- **WHEN** every client is seen at the same address, as with a loopback bind, and it is waiting
- **THEN** a new setup code from the admin CLI works at once and ends the wait

### Requirement: Private panel
The panel SHALL be published only on the configured private address, and an app MUST NOT be able to connect to it.

#### Scenario: App tries the panel
- **WHEN** a container of an app connects to the panel by the private address or by the gateway's or server's internal addresses
- **THEN** it gets no answer

### Requirement: Owner actions are recorded
Each change made in the panel, each sign-in and each refused attempt SHALL be in the audit log with source `panel`, without passwords, codes or session values.

#### Scenario: Wrong password
- **WHEN** a sign-in fails
- **THEN** a record with outcome `denied` exists and does not contain what was typed
