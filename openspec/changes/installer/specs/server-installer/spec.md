## ADDED Requirements

### Requirement: One command
On a Linux server with a supported Docker, one command SHALL install the server and end with the address of the panel and a setup code.

#### Scenario: Clean server
- **WHEN** the owner runs the installer and accepts what it proposes
- **THEN** the panel opens at the printed address and accepts the code

#### Scenario: Requirement missing
- **WHEN** Docker is too old or a port is in use
- **THEN** it says what is wrong and how to correct it, and has created nothing

### Requirement: No surprises
The installer SHALL show every change to the machine before making it, and MUST NOT change files, accounts or containers that it did not create.

#### Scenario: Dry run
- **WHEN** it runs with `--dry-run`
- **THEN** it lists the changes and makes none

#### Scenario: Refused SSH configuration
- **WHEN** `sshd` refuses the new file, or an existing rule lifts one of the limits of the dedicated account
- **THEN** the file is taken away, SSH is not reloaded and the owner is told

#### Scenario: Other accounts
- **WHEN** the SSH file is installed
- **THEN** every line of it applies only to the dedicated account

### Requirement: Safe to repeat
Running the installer again SHALL keep the settings and apps, and update the server to the version of the clone.

#### Scenario: Same version
- **WHEN** it runs again without changes
- **THEN** no container is recreated and no setting changes

#### Scenario: Update that fails
- **WHEN** the new version does not become healthy
- **THEN** the previous version and its database are back, and the apps never stopped serving

#### Scenario: Change during an update
- **WHEN** an agent deploys or the owner changes something between the copy of the database and the end of the update
- **THEN** it is not accepted: there is no connection while the server is stopped, and otherwise code `updating`. So going back discards nothing that was accepted

#### Scenario: Deploy in progress
- **WHEN** an operation is running when the update starts
- **THEN** the update waits for it to end before it stops the server

### Requirement: Connect a client
The installer SHALL authorise a client's key so that it only reaches the API, and create its token.

#### Scenario: Add
- **WHEN** `client add laptop` gets a valid public key
- **THEN** the key opens no terminal, runs no command and reaches only the API, and the token is shown once

#### Scenario: Remove
- **WHEN** `client remove laptop` runs
- **THEN** its key and its token stop working and other clients keep theirs

### Requirement: Clean removal
Uninstalling SHALL remove only what belongs to this installation, and MUST keep its data unless the owner asks otherwise.

#### Scenario: Other software
- **WHEN** the server also runs containers of other software
- **THEN** they are not listed for removal nor touched
