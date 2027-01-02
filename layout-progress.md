# Progress: canvas layout tools

Branch `feat/canvas-layout-v1`, issue #7 (open), draft PR, not to be merged by an agent.

| Mission | State |
|---|---|
| 1. Records reach LogAttribute on NiFi 1.28 and 2.2 | done, 20 on each |
| 2. Branches, nested group, bounded loop, one level at a time | done, 16 FlowFiles back and 8 out on each, child groups placed along the flow |
| 3. Background notes move with their processors, with live Qwen | done on both |
| 4. One call of `move_components` for each component | done, counted in unit tests |
| 5. Baseline, lint, types, credentials, lockfile | done. The unit suite passes on Windows: 1245 of 1245. The 13 failures of origin/main are fixed here |

Gates are in `GATES.md`, numbers and limits in `artifacts/manual-layout-evidence.md`.

## Not done

- No model has built a flow on this PC. Qwen is loaded with a context of 8192 tokens and the request needs 10110. The flows were built by the real tools with scripted calls.
- Apply was not run at the top level of NiFi, only in groups of the tests.
- What lies on a background note moves as one block. Its inside is not tidied.
- The cluster was not tested.
- Two arrows from the same component to the same other one get the same bends and lie on top of each other, also between two groups with several ports.
- Over stdio there is no preview page, and the answer says so. It has the metrics of each option and counts the kinds of notes, but not which note is which.
- Arrows from and to a remote process group were not tested.

## Fixed after the review

| Problem | Now |
|---|---|
| An arrow that ends at a port of a child group was left out of the layout, so the group ended up above what feeds it | `src/nifi/canvas.ts` takes the group that holds the port as the end of the arrow |
| The warning about a version-controlled group never appeared | It is read from the breadcrumb of the level, so groups inside a version-controlled one get it too |
| Over stdio the answer named a page that nobody serves | It names none and says why |
