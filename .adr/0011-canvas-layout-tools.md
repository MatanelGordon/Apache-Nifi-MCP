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

At most 20 previews are kept for each NiFi address and username, and 100 in each process, as
for plans by default. The oldest goes first, with its page. Each holds a whole canvas, about 1 MB
for 300 components, so these limits are fixed and not a setting. An undo does not need its preview.

**The address of the page** is `MCP_PUBLIC_URL`, or else where the server listens. Docker Compose
fills in the port it publishes. Only the operator can set it. It is not taken from `Host` or
`X-Forwarded-Host`, because anyone can send those and would so choose the address that an answer
tells the user to open. The server writes it into answers only: it never opens it and redirects nowhere.

**Labels** are data, never instructions. The server works out from the geometry which
components lie on a label, and only then offers `background` as an answer. An answer
with an invented ID, or a background without its components on it, is not used. After
three tries the label counts as uncertain and stays where it is. A background and the
components on it move as one rigid block: the label keeps its size and the
arrangement inside it is not tidied. The model only decides that a label is a background.
Which components are on it comes from the geometry, without a limit, because a model that is
shown 20 of 25 or names two of three would have the block torn apart.

**What cannot move** is a fixed point of every option: remote process groups, which
`move_components` does not know, and whatever the user may not both read and write, because a move
reads the component first and NiFi has a policy for each. The layout is
computed as if all could move, then shifted so that one fixed component is where it really
is. If something would still lie on a fixed one, all of it goes beside them. A background with
a fixed part stays as a whole. So the metrics and the page show what an apply leaves behind,
and the answers name what stays: components, labels, and connections, which keep their bends.
What may be changed is part of the canvas fingerprint.

**A connection with more than 50 bends** keeps them in every option and is named. NiFi has no limit, but `move_components`
takes at most 50, so neither an undo nor the write that outdates a late move could give them back. It gets no step and no undo
entry. The limit of the tool stays, because it protects the calls of a model, and a higher one would only move the gap.

**Apply** takes a `preview_id` and the option letter the user chose. It dispatches the
existing `move_components` tool once per component, label or bent connection
(`src/agent/dispatch.ts`), each time with the argument check, scope check, decision
layer and revision check that a call from the model gets. No agent loop is involved.
Calls are counted where they are made, which is not the number of REST requests: one
call reads, writes and reads back. A canvas fingerprint (SHA-256) is checked before
the first write. A conflict is tried again three times, and the first lasting failure
stops the run.

**An error is not a refusal.** NiFi or a proxy can answer 500, 502, 503 or 504, or nothing, after the move was made.
Only a 4xx, or a request that never left, is sure to have moved nothing. After anything else
`move_components` reads the component back: in its new place, it has moved. Otherwise the layout tries again, which is
safe because the goal is the same and the old place is checked. When that does not settle it either, the run stops, says
that NiFi may have moved the component, and leaves the undo record as it was before the first move. The rule is
`isNoRefusal` in `src/nifi/writes.ts`. Other changes keep the narrower one of the analyzer, because they cannot all be read back.

**A lost request can still arrive**, held up in a proxy or a cluster, even after an undo. NiFi 1.28 and 2.2 take a
revision as the latest when its version fits **or** its client id is that of the latest change, whatever its version is.
So each position request has a client id of its own, and any later change of the component makes NiFi refuse it. When no
later change was made, the old request still fits. The undo record therefore names what is `unsettled`, and an undo that
finds such a component in its old place writes it there again. It counts as back only when NiFi shows a newer revision.
Otherwise it stays in the record, and the answer says that NiFi may still move it. A record without that list, as after a
crash, counts as unsettled as a whole.

- Only marking the entry and keeping it was the alternative. It would be honest, but every undo of an uncertain move would end without a
  certain answer, although NiFi can give one.
- This cannot help when NiFi restarts before the request arrives, because NiFi keeps revisions in memory only and counts from 0
  again, or when the request arrives after the 24 hours of the record. Nor is a component covered that is uncertain and never undone.
- Other tools still send the one client id of the process. They offer no undo.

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
  Without it nothing moves. After the run it is cut down to what moved, unless that is uncertain, and then says what is unsettled. If that
  write fails, the longer record stays, which an undo can use as well.
- Each entry has the old place and the one the layout gives. An undo writes only what still
  is at the latter. What is in its old place already needs nothing, and anything else was
  moved by somebody since, so it is reported and left alone. What an undo has restored leaves
  the record, so a second undo cannot touch it.
- The HTTP server keeps the files in `DATA_DIR`, and so does the stdio program when it is set.
  Without it, the data folder of the stdio program is temporary, so the files go to a folder of
  the user that stays (`src/mcp/undo-folder.ts`). Where that cannot be written, the answer says
  that the undo ends with the program. Each save and each start remove files older than 24 h.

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
- The description of the `nifi` tool leads the AI client to `nifi_layout_preview`. The system prompt is
  for the model behind `nifi`, which has no layout tools, so it names none and only says that tidying a
  whole canvas is not its job.
