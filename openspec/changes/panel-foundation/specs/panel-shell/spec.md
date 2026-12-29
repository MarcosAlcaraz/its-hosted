## ADDED Requirements

### Requirement: Web panel
The server SHALL serve a panel that works in current browsers, on a phone and with the keyboard alone, and loads nothing from other hosts.

#### Scenario: Offline from the internet
- **WHEN** the browser reaches the server but not the internet
- **THEN** the panel works completely

#### Scenario: Injected markup
- **WHEN** a name, message or log line contains HTML
- **THEN** it is shown as text

### Requirement: Two languages
Every text of the panel SHALL exist in English and Spanish.

#### Scenario: Browser in Spanish
- **WHEN** a browser that prefers Spanish opens the panel
- **THEN** it is in Spanish, and the owner can switch to English

### Requirement: Token management
The panel SHALL create, list and revoke client tokens, with the same rules as the admin CLI.

#### Scenario: Create
- **WHEN** the owner creates a token
- **THEN** its value is shown once and cannot be read again

### Requirement: Audit view
The panel SHALL show the audit log, newest first and in pages.

#### Scenario: Refused request
- **WHEN** an agent was refused an action
- **THEN** the owner sees the time, token name, action, target and outcome
