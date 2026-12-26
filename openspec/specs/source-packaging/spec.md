# source-packaging Specification

## Purpose
Choose what leaves the developer's machine, keep secrets on it, and show the selection before sending.

## Requirements

### Requirement: Secrets stay local
The packer MUST exclude environment files and private keys even when ignore files try to include them.

#### Scenario: Forced include
- **WHEN** `.gitignore` contains `!.env`
- **THEN** `.env` is not in the archive

### Requirement: Inspectable selection
The packer SHALL return the file count, total size and largest files before anything is sent.

#### Scenario: Preview
- **WHEN** a folder is packed in preview mode
- **THEN** the summary is returned and no request is made
