# Changes run at once; the MCP client's permission prompt is the human gate

The user decided on 2026-12-15 that the server should simply do what it is asked: no web
page, no waiting for an approval. An AI client calls one tool, `nifi`, and the change is
made within that call. This supersedes ADR-0001.

**Status:** accepted, supersedes ADR-0001

## Considered options

- *Keep the approval page (ADR-0001)* — rejected by the user: one more place to look, and
  the AI client waits for minutes.
- *Elicitation in the client* — rejected: not every client supports it, and it adds a second
  prompt to the client's own permission prompt.

## Consequences

- The person approves the `nifi` call in their MCP client, as for any other tool. A client
  set to allow the tool always runs changes without asking. The README says so.
- The tool has `allow_changes`, false by default. Only then does the internal model get the
  change tools. It is not a permission, because the calling model sets it. It keeps an
  instruction hidden in flow data from turning a question into a change.
- Once changes are allowed, a change may only touch what the request names: the component
  itself or a group that contains it (for parameters: the context or the parameter). The
  server checks this before a change tool runs, so an instruction hidden in flow data cannot
  reach another component. Something new at the top level may be named by its own name (an
  imported flow by the flow's name); deeper down, the group it goes into must be named.
  `MCP_CHANGE_SCOPE=any` switches the check off.
- `MCP_READ_ONLY=true` removes the change tools for everyone.
- What changed is listed by the server from its own log, not by a model.
- Every change is still checked against the live flow first (`src/changes/`), and a start,
  stop, enable or disable is read back until NiFi reports it, and tried again when it did not
  take.
- There are still no delete or empty-queue operations. Settings of processors and
  parameters can now be changed; cluster settings cannot.
