## Context
Decision D7: the agent cannot approve itself. An MCP client may ask its user for confirmation, but not every client does and
the server cannot tell, so the decision is made elsewhere.

## Goals / Non-Goals

**Goals:**
- What the owner approves is exactly what happens, once.
- An action for milestone 3 can be added without changing this mechanism.

**Non-Goals:**
- Rules that approve automatically, approving by mail or chat, several approvers.
- Approval for deploys, rollbacks and stops.

## Decisions
- A request stores the kind, the app with its creation id, the live release at that moment, the token that asked and when it
  expires: 24 hours. States: `pending`, `approved`, `rejected`, `expired`, `cancelled`.
- **The password again.** Approving, and deleting directly, needs the owner's password in the same request. An open session,
  or an agent that controls the browser of the owner, is not enough. Rejecting needs no password. Failures count for the
  limit of attempts of `owner-access`.
- **Bound to what was seen.** Approving checks in one transaction that the request is pending, that the app has the same
  creation id and the same live release, and that no operation runs. It then stores the decision, the operation and the
  audit record together. If the app changed, the request becomes `cancelled` and has to be made again.
- **Facts come from the server.** The page shows the app, address, releases and what will be lost, read from the state. It
  shows no text from the agent, which could be written to convince.
- Kinds are a closed list in code, each with a schema for its data, a description in both languages and the function that
  starts it. There is no generic action.
- One pending request for each token, app and kind: asking again with the same token returns the same one. Another token
  gets a request of its own, which it can follow and which does not end with the first token. At most 10 pending for each
  token. Revoking a token cancels its pending requests. When the owner approves one, the others for the same app and kind
  become `cancelled` in the same transaction. The panel shows them together.
- `request_app_deletion` returns at once with the id and where the owner decides. It does not wait. `approval_status` reads
  the state, for requests of the same token only.
- The deletion itself is the operation that exists already. The admin CLI keeps working without the panel.
- The panel shows the number of pending requests on every page. Nothing is sent outside.

## Risks / Trade-offs
- The owner has to open the panel. That is the purpose.
- An agent with root or Docker access on the server can go around this. The guide recommends running agents elsewhere or
  without those rights.
