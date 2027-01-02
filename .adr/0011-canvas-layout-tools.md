# Canvas layout tools

**Status:** accepted

## Context

NiFi canvases accumulate overlapping or disorganised components over time. An AI
assistant managing a canvas needs a safe, reversible way to tidy positions without
mutating anything until the operator explicitly approves.

## Decision

Two new MCP tools: `nifi_layout_preview` and `nifi_layout_apply`.

**Preview** reads one process group, one level deep, and computes the layouts. It asks
the model about each label, unless `classify_notes` is false, and returns a temporary
view-only HTML page at `/preview/:id`. Only the HTTP server has that page. The stdio
program serves no HTTP, so its answer has the metrics and says that there is no page. The
preview has an unguessable UUID, expires with the same TTL as plan objects, and is
served from an in-memory cache. Nothing on the canvas changes.

**Labels** are data, never instructions. The server works out from the geometry which
components lie on a label, and only then offers `background` as an answer. An answer
with an invented ID, or a background without its components on it, is not used. After
three tries the label counts as uncertain and stays where it is. A background and the
components on it move as one rigid block: the label keeps its size and the
arrangement inside it is not tidied.

**Apply** takes a `preview_id` and the option letter the user chose. It dispatches the
existing `move_components` tool once per component, label or bent connection
(`src/agent/dispatch.ts`), each time with the argument check, scope check, decision
layer and revision check that a call from the model gets. No agent loop is involved.
Calls are counted where they are made, which is not the number of REST requests: one
call reads, writes and reads back. A canvas fingerprint (SHA-256) is checked before
the first write. A conflict is tried again three times, and the first lasting failure
stops the run. What may have moved is in the undo file by then.

**Undo** is stored on disk for 24 h in `layout-undo-<uuid>.json`: positions, IDs, and the
address and username of the login, but no secrets. It is the option `"original"` of the
apply tool. It only works with the same login, and still works when the preview has
expired or the server has restarted.

### Why separate tools (not one)

A single combined tool would need to run two sequential NiFi-touching operations
inside one call, making partial failure handling awkward. Separating preview
(read-only) from apply (destructive) aligns with the existing `plan` / `confirm`
pattern and lets the operator inspect the preview page before committing.

### Integration

- Registered alongside the `nifi` tool in `src/mcp/server.ts`.
- Services factory provides `previews` (in-memory store) and `previewHtmlCache`
  (Map keyed by preview ID).
- The Express app serves `GET /preview/:id`.
- Who creates the services says with `servesPreviewPages` whether it does. Without it no
  page is made and no address is given. The stdio program opens no port for one: that
  would be a second web server to protect. It writes no file either, because it may run
  in a container (`docker exec`), where the user cannot open it.
- The system prompt bullet points the layout tools for the AI client.
