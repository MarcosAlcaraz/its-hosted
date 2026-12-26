# server-connection Specification

## Purpose

Connect the MCP client to the server's API without a remote shell, and protect the token it uses.

## Requirements

### Requirement: Restricted tunnel
The client SHALL reach the API through SSH without opening a remote shell, and MUST fail when the host key is unknown or has changed.

#### Scenario: Changed host key
- **WHEN** the server key does not match
- **THEN** the connection fails, no token is sent and the message explains what to verify

### Requirement: Protected credentials
The client MUST refuse a token file that other users can read, and MUST NOT print tokens.

#### Scenario: Open permissions
- **WHEN** the token file has mode `0644`
- **THEN** the client stops and shows the command that fixes it
