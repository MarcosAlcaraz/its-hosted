## MODIFIED Requirements

### Requirement: Small fixed tool set
The client SHALL offer only the listed tools and MUST NOT offer command execution, publishing or secret values. It MAY offer to request a deletion, and MUST NOT offer to delete or to approve.

#### Scenario: List tools
- **WHEN** a client lists the tools
- **THEN** exactly the ten documented tools are returned

#### Scenario: Request a deletion
- **WHEN** an agent calls `request_app_deletion`
- **THEN** the result says that nothing was deleted yet and that the owner decides in the panel
