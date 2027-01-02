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
arrangement inside it is not tidied. The model only decides that a label is a background.
Which components are on it comes from the geometry, without a limit, because a model that is
shown 20 of 25 or names two of three would have the block torn apart.

**What cannot move** is a fixed point of every option: remote process groups, which
`move_components` does not know, and whatever the user may not write. The layout is
computed as if all could move, then shifted so that one fixed component is where it really
is. If something would still lie on a fixed one, all of it goes beside them. A background with
a fixed part stays as a whole. So the metrics and the page show what an apply leaves behind,
and the answers name what stays. Write permission is part of the canvas fingerprint.

**Apply** takes a `preview_id` and the option letter the user chose. It dispatches the
existing `move_components` tool once per component, label or bent connection
(`src/agent/dispatch.ts`), each time with the argument check, scope check, decision
layer and revision check that a call from the model gets. No agent loop is involved.
Calls are counted where they are made, which is not the number of REST requests: one
call reads, writes and reads back. A canvas fingerprint (SHA-256) is checked before
the first write. A conflict is tried again three times, and the first lasting failure
stops the run.

**One run at a time** changes a group. Apply and undo hold a lock per NiFi address and group
id, from before the fingerprint is read until the run ends, so the second of two previews
fails the fingerprint check. The lock is one of the process. Against other processes and people
in NiFi, every write also checks the old place, in the same answer of NiFi that gives the
revision. A component that is somewhere else stops an apply and is skipped by an undo.

**Undo** is stored on disk for 24 h in `layout-undo-<uuid>.json`: positions, IDs, and the
address and username of the login, but no secrets. It is the option `"original"` of the
apply tool. It only works with the same login, and still works when the preview has
expired or the server has restarted.

- The record of everything the run is going to move is on disk **before the first move**. It is
  written to a file of its own, synced and renamed, so a crash leaves the whole record or none.
  Without it nothing moves. After the run it is cut down to what may have moved. If that
  write fails, the longer record stays, which an undo can use as well.
- Each entry has the old place and the one the layout gives. An undo writes only what still
  is at the latter. What is in its old place already needs nothing, and anything else was
  moved by somebody since, so it is reported and left alone. What an undo has restored leaves
  the record, so a second undo cannot touch it.
- The HTTP server keeps the files in `DATA_DIR`, and so does the stdio program when it is set.
  Without it, the data folder of the stdio program is temporary, so the files go to a folder of
  the user that stays (`src/mcp/undo-folder.ts`). Where that cannot be written, the answer says
  that the undo ends with the program. Each save removes files older than 24 h.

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
