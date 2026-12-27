## ADDED Requirements

### Requirement: Requests change nothing
A client with the `deploy` scope SHALL be able to request an action that needs approval. The request alone MUST NOT change the app.

#### Scenario: Request
- **WHEN** an agent requests the deletion of `blog`
- **THEN** the app keeps running, and the agent gets the id of the request and where the owner decides

#### Scenario: Asked twice
- **WHEN** a token requests the same deletion while its own request is pending
- **THEN** the existing request is returned

#### Scenario: Two agents
- **WHEN** two tokens request the same deletion and the first token is revoked
- **THEN** the request of the second one is still pending and that token can read its state

### Requirement: Only the owner decides
Approving SHALL need an owner session and the owner's password in the same request. No client token can approve.

#### Scenario: Open session only
- **WHEN** an approval is sent with a valid session and without the right password
- **THEN** it is refused and the request stays pending

### Requirement: Approve what was shown
An approval SHALL start the action once, and only if the app is still the one the request was made for.

#### Scenario: App changed
- **WHEN** a new release went live after the request
- **THEN** the approval is refused, the request is `cancelled` and nothing is deleted

#### Scenario: Name used again
- **WHEN** the app was deleted and another one with the same name exists
- **THEN** the approval does not touch it

#### Scenario: Approved twice
- **WHEN** two approvals of one request arrive together
- **THEN** one operation starts

### Requirement: Requests end
A pending request SHALL expire after 24 hours, and be cancelled when its token is revoked.

#### Scenario: Old request
- **WHEN** the owner approves a request after 24 hours
- **THEN** it is refused and nothing happens

### Requirement: Facts, not persuasion
The panel SHALL describe a request only with data of the server, and MUST NOT show text supplied by the client.

#### Scenario: Deletion
- **WHEN** the owner opens a request to delete `blog`
- **THEN** it shows the app, its address, the token that asked and what is lost
