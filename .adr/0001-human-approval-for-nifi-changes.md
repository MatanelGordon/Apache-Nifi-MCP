# Changes to NiFi need a human approval that the AI client cannot give itself

The MCP server can change a production NiFi (start, stop, enable, disable, create
groups and ports, import from a registry bucket, connect components). Every change
is first turned into a *change request* that describes its effect in plain words,
and nothing is sent to NiFi until a person approves it. By default that happens on
the web page of the server, which the AI client has no access to. With
`MCP_APPROVAL=auto`, the client may also ask with its own prompt (elicitation).

**Status:** accepted

## Considered options

- *A `confirm: true` tool argument or a "call again with this token" step* —
  rejected: the model can supply both, so it is a convention and not a permission.
- *Relying on the MCP client's tool-permission dialog* — rejected: clients let
  people auto-approve tools, and it shows raw JSON instead of the effect.
- *Elicitation by default* — rejected: the answer comes from the client, so it is
  only as trustworthy as the client. Some answer automatically.

## Constraints this creates

- No MCP tool may call a NiFi mutation directly. All of them go through
  `src/changes/`, the only place that may import `src/nifi/mutations.ts`.
- A request may be approved only by someone signed in to the same NiFi with the
  same username as the connection that will run it. Otherwise a read-only user
  could approve work that runs with someone else's rights. On a NiFi without a
  login this proves nothing, because any username is accepted. The README says so.
- What runs is what was shown. Names are resolved to ids while planning, and every
  step is checked against the live flow again after the approval. If something has
  changed, nothing runs.
- Tool results must never contain anything that would let the model approve a
  request.
- There are no delete or empty-queue operations.
