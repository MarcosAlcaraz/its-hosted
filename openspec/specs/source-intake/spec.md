# source-intake Specification

## Purpose
Receive an uploaded project without letting its archive write outside its folder or exhaust the server.

## Requirements

### Requirement: Confined extraction
The server MUST reject an archive with absolute paths, parent traversal, links, devices or duplicate entries, and MUST leave no files from it.

#### Scenario: Traversal
- **WHEN** an archive contains `../../etc/cron.d/x`
- **THEN** the upload fails with code `invalid_archive` and nothing is written outside the staging folder

### Requirement: Bounded extraction
The server SHALL stop as soon as a size or file count limit is passed.

#### Scenario: Decompression bomb
- **WHEN** a small archive expands beyond the extracted limit
- **THEN** extraction stops, the partial folder is removed and the code is `source_too_large`
