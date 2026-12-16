# Changes to NiFi need a human approval that the AI client cannot give itself

The MCP server can change a production NiFi (start, stop, enable, disable, create
groups and ports, import from a registry bucket, connect components). Every change
is first turned into a *change request* that describes its effect in plain words,
and nothing is sent to NiFi until a person approves it. By default that happens on
the web page of the server, which the AI client has no access to. With
`MCP_APPROVAL=auto`, the client may also ask with its own prompt (elicitation).

**Status:** superseded by ADR-0003 (2026-12-15)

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
- What runs is what was shown. Names are resolved to ids while planning. After the
  approval the whole plan is made again and compared: its words, its warnings and a
  digest of everything in NiFi it relies on. If anything differs, nothing runs.
- A change of a whole group sends NiFi the list of components with their revisions.
  Without it NiFi picks them itself, and NiFi 2 then also arms the invalid ones,
  which start on their own as soon as they are valid.
- Text from NiFi, the registry or the AI client is never shown as it is. It could
  contain quotes, line breaks or invisible characters that imitate an approval.
- Tool results must never contain anything that would let the model approve a
  request.
- There are no delete or empty-queue operations.
