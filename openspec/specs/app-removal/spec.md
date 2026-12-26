# app-removal Specification

## Purpose

Let only the owner of the server delete an app, with its name as confirmation.

## Requirements

### Requirement: Owner-only deletion
Deleting an app MUST NOT be possible with a client token. The admin CLI SHALL require the app name as confirmation.

#### Scenario: Wrong confirmation
- **WHEN** `app delete blog --confirm shop` runs
- **THEN** nothing is deleted

#### Scenario: Deletion
- **WHEN** the confirmation matches
- **THEN** its containers, networks, images and route are removed and the audit log keeps the record

#### Scenario: Build still ending
- **WHEN** an app is deleted while a cancelled build of it may still load its image
- **THEN** the deletion waits until that build has ended and removes the image as well
