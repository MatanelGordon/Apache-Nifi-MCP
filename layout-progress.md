# Progress: canvas layout tools

Branch `feat/canvas-layout-v1`, issue #7 (open), draft PR, not to be merged by an agent.

| Mission | State |
|---|---|
| 1. Records reach LogAttribute on NiFi 1.28 and 2.2 | done, 20 on each |
| 2. Branches, nested group, bounded loop, one level at a time | done, 16 FlowFiles back and 8 out on each, child groups placed along the flow |
| 3. Background notes move with their processors, with live Qwen | done on both |
| 4. One call of `move_components` for each component | done, counted in unit tests |
| 5. Baseline, lint, types, credentials, lockfile | done. The unit suite passes on Windows: 1290 of 1290. The 13 failures of origin/main are fixed here |

Gates are in `GATES.md`, numbers and limits in `artifacts/manual-layout-evidence.md`.

## Not done

- No model has built a flow on this PC. Qwen is loaded with a context of 8192 tokens and the request needs 10110. The flows were built by the real tools with scripted calls.
- Apply was not run at the top level of NiFi, only in groups of the tests.
- What lies on a background note moves as one block. Its inside is not tidied.
- The cluster was not tested.
- Two arrows from the same component to the same other one get the same bends and lie on top of each other, also between two groups with several ports.
- Over stdio there is no preview page, and the answer says so. It has the metrics of each option and counts the kinds of notes, but not which note is which.
- Arrows from and to a remote process group were not tested.

## Fixed after the review of PR #8

| Comment | Problem | Now |
|---|---|---|
| 5122232746 (high) | A crash or a full disk in the middle of an apply lost the undo | The whole record is on disk before the first move, or nothing moves |
| 5122232758 | An undo overwrote what somebody had moved since | It writes only what still is where the layout put it, and reports the rest |
| 5122232761 | Two previews of a group could be applied at once and mix | One run at a time for each group, undo included |
| 5122232749 | An HTTP session could be closed during an apply | The layout tools count as a call in progress |
| 5122232763 | Over stdio, the undo ended with the program | It is in a folder of the user that stays |
| 5122232752 | Options moved what an apply cannot move | Those are fixed points, and named |
| 5122232755 | A background with more than 20 components was torn apart | Its members come from the geometry |
| 5122232764 | Names with line breaks could imitate lines of an answer | They are quoted, on one line |
| 5122232765 (low) | Bends were lost for a connection this user may not read | They are read from the entity. Needed for a true undo record |

Still open, all low: 5122232768 (arrows cut off on the page), 5122232770 (the hint in the system prompt), 5122232772
(the address of the page behind a proxy or a published port), and of 5122232773 the limit for previews in memory. Its
other half, old undo files, is fixed.

## Fixed after the first review

| Problem | Now |
|---|---|
| An arrow that ends at a port of a child group was left out of the layout, so the group ended up above what feeds it | `src/nifi/canvas.ts` takes the group that holds the port as the end of the arrow |
| The warning about a version-controlled group never appeared | It is read from the breadcrumb of the level, so groups inside a version-controlled one get it too |
| Over stdio the answer named a page that nobody serves | It names none and says why |
