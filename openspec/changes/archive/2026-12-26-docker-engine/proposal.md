## Why
The server needs Docker, but unrestricted Docker access equals root. One module must enforce the limits for everything else.

## What Changes
- Add a `ContainerEngine` interface with a dockerode implementation and an in-memory fake.
- Add a policy that turns a service description into a safe container definition.
- Add ownership labels and refuse to touch objects without them.

## Capabilities

### New Capabilities
- `container-policy`: limits and forbidden options for app containers
- `resource-ownership`: only objects created by this installation are managed

### Modified Capabilities
- None.

## Dependencies


## Impact
`apps/server/src/engine`. Other modules may not import dockerode.
