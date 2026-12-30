# Show the checked changes before the client confirms them

The client's permission prompt can show a request and `allow_changes` before
the model inside the server has chosen any tools. A person may want to see the
actual steps first, especially when the request leaves a choice to that model.

**Status:** accepted, extends ADR-0003 and ADR-0004

## Decision

With `allow_changes=true` and `dry_run=true`, the model calls the usual tools.
Each change tool prepares a change against live NiFi. Only the server can run
the write returned by that check. The server lists the steps from those checks
and issues a random `plan_id`. It keeps the tool names, validated arguments,
summaries and digests. It discards the functions that would write, since those
carry a signed-in client and an old view of the flow.

Confirmation needs `allow_changes=true` too, so a call that promises to read
can never execute a plan. The client sends `confirm_plan_id` and repeats the
address, username and request. The server checks a digest of those three fields
before sign-in. The password may change. After sign-in the server checks again
and takes the plan in one synchronous operation, before starting any work.
Two confirmations racing each other can run it only once.

The model gets no second turn. Before each write the server validates the
arguments again, checks the request's scope and prepares the change anew.
A name can now lead to another id and the latest registry version can have
changed. The summary and the digest of what the change relies on must still
match. Creating a child uses its own new revision. For that write the server
checks the parent’s identity, location, parameter context and execution engine.
A change to the parent’s revision alone does not invalidate a sibling addition.
The server runs the freshly checked change and keeps the usual log.
At the first error it stops. Earlier writes stay in NiFi.

## Considered options

- Asking the model again could choose different tools or different arguments.
- Simulating the result of earlier writes would require predicting NiFi's ids,
  validation and state changes. Each step must be possible on the live flow.
  An identical call counts once. Settings already in place need no step.
  A failed live check at any point ends the dry run without an id. Changes that
  overlap, such as adding a port and stopping its group, need separate plans. Other
  interactions can still surface when a later step is checked at confirmation.
- Keeping plans on disk would keep potentially sensitive tool arguments across
  restarts. Plans expire after `MCP_PLAN_TTL_MINUTES` (15 by default).
- A single limit lets one busy caller fill the store. Each normalized NiFi
  address and username has its own limit of `MCP_PLANS_PER_USER` pending plans
  (20 by default, from 1 to 100). A password change leaves that limit in place.
  When saving a plan at that limit, the server first removes that user's oldest
  plan for that NiFi. If the process still holds 100 plans, it removes the
  oldest plan across all users.
- The owner considered a byte limit on the size of one plan and decided it was
  unnecessary.

## Consequences

Direct changes still work by default. `MCP_REQUIRE_PLAN=true` requires both
calls. `MCP_READ_ONLY=true` prevents both. The client can supply the id itself,
so a person still needs to check the steps and match the id in the client's
permission prompt. Auto-approval skips that human check.
