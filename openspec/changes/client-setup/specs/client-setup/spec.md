## ADDED Requirements

### Requirement: Guided connection
One command SHALL take a computer from no configuration to a checked connection, and be safe to repeat.

#### Scenario: First time
- **WHEN** the user follows the command and authorises the key on the server
- **THEN** the profile exists and every check of `doctor` passes

#### Scenario: Another server
- **WHEN** a second profile is added
- **THEN** the first one is unchanged

### Requirement: Verified host key
The command MUST NOT trust a new host key until the user has typed the fingerprint shown on the server.

#### Scenario: Different fingerprint
- **WHEN** the typed fingerprint does not match
- **THEN** nothing is trusted, no token is stored and the command stops

### Requirement: Permissions corrected with consent
When a folder is writable by others, the command SHALL show the folder and the change, and make it only if the user agrees.

#### Scenario: Ubuntu default
- **WHEN** `~/.config` has mode `0775` and the user agrees
- **THEN** it becomes `0755` and the command goes on

#### Scenario: Refused
- **WHEN** the user does not agree
- **THEN** nothing changes and the command stops with the reason

### Requirement: Token stays private
The token SHALL be read without being shown, and MUST NOT be accepted as an argument.

#### Scenario: Token as an argument
- **WHEN** the token is passed on the command line
- **THEN** the command fails without repeating it and advises to revoke it
