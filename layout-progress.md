# Progress: canvas layout tools

Branch `feat/canvas-layout-v1`, issue #7 (open), draft PR, not to be merged by an agent.

| Mission | State |
|---|---|
| 1. Records reach LogAttribute on NiFi 1.28 and 2.2 | done, 20 on each |
| 2. Branches, nested group, bounded loop, one level at a time | done, 16 FlowFiles back and 8 out on each, child groups placed along the flow |
| 3. Background notes move with their processors, with live Qwen | done on both |
| 4. One call of `move_components` for each component | done, counted in unit tests |
| 5. Baseline, lint, types, credentials, lockfile | done. The unit suite passes on Windows: 1400 of 1400. The 13 failures of origin/main are fixed here |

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
| 5122232768 (low) | The page cut off loops, arrows that lead back and old places | The picture is as large as all that is drawn in it |
| 5122232770 (low) | The system prompt sent the model behind `nifi` to tools it does not have | The hint is in the description of `nifi`, which the AI client reads |
| 5122232772 (low) | The address of the page was wrong behind a published port or a proxy, and invalid for IPv6 | `MCP_PUBLIC_URL`, which Docker Compose fills in with the published port, and brackets |
| 5122232773 (low) | Nothing limited the previews in memory, and old undo files stayed until the next apply | 20 for each NiFi user and 100 in all. Old files also go at start, and one that is stuck does not keep the others |

No finding of that review is open.

## Fixed after the second review of PR #8 (6590066271)

| Comment | Problem | Now |
|---|---|---|
| 5122410135 (medium) | A move that NiFi made but answered with 500 or 503 was missing from the answer and from the undo | The component is read back. What stays uncertain stops the run, is called uncertain, and keeps the whole undo record |
| 5122410139 (low) | What this user may modify but not view was offered as movable, and every apply stopped there | It is a fixed point, and named |
| 5122410142 (low) | Labels and connections that have to stay were not named | The answer and the page name them |

Still open: an uncertain move uses up its preview.

## Fixed after the third review of PR #8 (6590152839)

| Finding | Problem | Now |
|---|---|---|
| `src/layout/apply.ts` (low) | An undo forgot a move that NiFi could still carry out | The undo writes the component in its old place again, which makes NiFi refuse the late move. Without a confirmation the entry stays, and the answer says so |
| `src/nifi/positions.ts` (low) | NiFi took an outdated request, because all requests had the same client id | Each position request has its own |
| found on the way | The same could happen after the program was killed in the middle of an apply | A record that does not say how the run ended counts as uncertain as a whole |

Still open: NiFi forgets its revisions when it restarts, so a request that was held up through a restart can fit again. And nothing takes back
a late move when nobody asks for the undo, or only after 24 hours.

## Fixed after the comment on `cda8530` (5122567694)

| Problem | Now |
|---|---|
| A layout could replace more than 50 bends of a connection, which no undo can write again because `move_components` takes at most 50. After a crash before that connection, every undo failed at it | Such a connection keeps its bends in every option, has no undo entry, and is named in the preview, on the page and after an apply |

Still open: an undo record that an older version of this branch wrote can hold such a connection. Its undo takes back the rest and says
each time that this one failed, until the record ends after 24 hours.

## Fixed after the first review

| Problem | Now |
|---|---|
| An arrow that ends at a port of a child group was left out of the layout, so the group ended up above what feeds it | `src/nifi/canvas.ts` takes the group that holds the port as the end of the arrow |
| The warning about a version-controlled group never appeared | It is read from the breadcrumb of the level, so groups inside a version-controlled one get it too |
| Over stdio the answer named a page that nobody serves | It names none and says why |
