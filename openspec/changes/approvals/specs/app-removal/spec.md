## MODIFIED Requirements

### Requirement: Owner-only deletion
Deleting an app MUST NOT be possible with a client token alone. The owner SHALL be able to delete one with the admin CLI, repeating the app name, or in the panel with the password, directly or by approving a request.

#### Scenario: Wrong confirmation
- **WHEN** `app delete blog --confirm shop` runs
- **THEN** nothing is deleted

#### Scenario: Deletion
- **WHEN** the confirmation matches
- **THEN** its containers, networks, images and route are removed and the audit log keeps the record

#### Scenario: Deletion in the panel
- **WHEN** the owner deletes an app in the panel with the right password
- **THEN** the same is removed as with the admin CLI, and the record says that it came from the panel

#### Scenario: Build still ending
- **WHEN** an app is deleted while a cancelled build of it may still load its image
- **THEN** the deletion waits until that build has ended and removes the image as well
