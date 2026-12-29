## ADDED Requirements

### Requirement: Visible memory budget
The server SHALL report the memory that apps may use together and how much of it is reserved, to the owner and to any token with the `read` scope.

#### Scenario: One running app
- **WHEN** an app with two services of 512 MiB runs under a budget of 2048 MiB
- **THEN** the budget is 2048 MiB and 1024 MiB are reserved

#### Scenario: Next deploy does not fit
- **WHEN** the free part of the budget is smaller than the current release of an app
- **THEN** the page of that app says that a deploy of the same size will be refused, and what can be changed
