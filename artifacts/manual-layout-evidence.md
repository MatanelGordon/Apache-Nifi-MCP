# Evidence: layout tools on real NiFi, 2027-01-02

This replaces an earlier version that called the work done while no FlowFile had reached LogAttribute, no
FlowFile had gone around the loop, and no background note had moved. It also counted REST requests as tool calls.

Raw data: `layout-evidence/nifi-<version>-{records,loop,notes}.json`, `-loop-preview.html` and `-notes-preview.html`, written by
`test/e2e/layout.test.ts` with `LAYOUT_E2E_EVIDENCE_DIR`. The ids in them belong to test groups that are deleted.

## What was real, and what was not

| Part | How |
|---|---|
| NiFi 1.28.0 and 2.2.0 | real, in the containers of this PC |
| Groups, ports, processors, controller services, connections, start and stop | the `nifi` MCP tool over HTTP, which ran its real tools (`create_processor`, `create_controller_service`, `connect`, `set_state`, ...). **A script chose the calls, not a model** |
| Preview, apply and undo | the MCP tools `nifi_layout_preview` and `nifi_layout_apply` over HTTP |
| Reading the labels | live `qwen/qwen3.5-9b` on LM Studio |
| Labels, back pressure of 200, emptying the queues of the test, deleting the test group | direct REST, because this server has no tools for them |

So this is not a flow that a model created. Live Qwen was tried for that with `pnpm test:models -t "from scratch"`
on NiFi 2.2 and **failed**: the request has 10110 tokens and the model is loaded with a context of 8192, so LM Studio
answered HTTP 400 and nothing was created. The README asks for 32k. LM Studio lists four models, of which only
Qwen is loaded.

## 1. Records (GenerateRecord, every second, 10 records)

| NiFi | GenerateRecord out | SplitRecord in / out | UpdateAttribute in / out | LogAttribute in | provenance DROP events |
|---|---|---|---|---|---|
| 1.28.0 | 2 | 2 / 20 | 20 / 20 | **20** | 20, each with `record.count=1` and `origin=layout-e2e` |
| 2.2.0 | 2 | 2 / 20 | 20 / 20 | **20** | 20, the same |

The earlier runs had 0 because GenerateRecord had no schema and was invalid. Now every component has to be valid
before the start, and the test fails when fewer than 20 records arrive.

## 2. Two branches, a nested group with ports, and a bounded loop

`hop` is `${hop:replaceNull(0):plus(1)}` and the exit `${hop:ge(3)}`. The earlier script used `ifNull`, which NiFi does not have.

| NiFi | even / odd branch | counter in | back through the loop | exit | LogAttribute in | `hop` at the end |
|---|---|---|---|---|---|---|
| 1.28.0 | 2 / 6 | 24 | **16** | **8** | 8 | 3 for all 8 |
| 2.2.0 | 4 / 4 | 24 | **16** | **8** | 8 | 3 for all 8 |

8 FlowFiles, 3 passes each: 24 = 16 + 8. Layout of the outer group: 14 components moved in 14 calls. Of the nested
group: 8 in 8. Each time the levels above and below stayed exactly as they were, and undo gave back every position and bend.
The outer group is the test's own. At the top level of NiFi there was only a preview, which moved nothing,
because other people's groups are there.

In the outer group the arrows of "Hop loop" and "Archive" end at ports inside them. Option B puts Even and Odd at y 1024,
Hop loop at 1312 and Archive at 1648, with 0 crossings and 2 bends in each arrow. Before the fix Hop loop was at 160 and
Even and Odd at 1072, and the new checks in the live test failed on both versions.

A version-controlled group, imported from the registry of the containers, and a group inside it both bring the warning
about local changes. The group around them does not. After a processor was moved by REST, NiFi listed "Position Changed" as
a local change, so the warning is true.

## 3. Notes, read by live Qwen

The same on both versions, with option B:

| Note | Kind | Before | After | Size | |
|---|---|---|---|---|---|
| "Checks that every order ..." | text | 2200, 180 | 656, 576 | 352 × 96 | 48 px beside Validate order (256, 576) |
| "Ingest" | background | 950, 1330 | **200, 160** | 452 × 248, kept | Fetch orders 1000, 1400 → 250, 230, still inside |
| "Delivery" | background | 50, 830 | **200, 864** | 452 × 498, kept | Store order → 250, 934 and Notify customer → 250, 1184, still inside |
| "TODO" | uncertain | 1300, 700 | 1300, 700 | 120 × 60 | stayed |

9 components moved in 9 calls, and undo gave all of them back. The preview page shows the kind, the ids of the
related components, the suggested place and the reason of each note.

Qwen used to answer "uncertain" for everything because it was thinking and the answer came back empty. Thinking is now
off, the answer has a JSON schema, and the question depends on whether components lie on the note. `pnpm eval:notes`
rose from 10 of 14, 11 of 14 and 12 of 21 with earlier wordings to **21 of 21**, 7 of them not used for the wording.
The cases include instructions hidden in notes. That is a small set, so a real canvas can still bring a wrong answer.

## 4. The findings of the review of PR #8, on real NiFi

Three more live tests, run on both versions with the fixes and, on 1.28.0, with `src` as of `956a345`, where all three failed.

| Test | With the fixes | Before |
|---|---|---|
| A remote process group at 200, 160 above three processors, then options B, C and D, each applied and undone | The group stayed, 0 overlaps promised and 0 found, and preview, page and answers name it | The preview gave it a new place and named nothing |
| Option B applied, then "Two" dragged to 7777, 8888 by REST, then undo | "Two" stayed and was reported, and everything else went back, also two bends that were there before. Dragged again, a second undo left it alone | The undo moved "Two" and reported success |
| Two previews of one group applied at the same time, B and C | One applied. The other: "The canvas changed since the preview". Undo gave back the canvas exactly | The second also moved components, then stopped early at "Two" |

### The three findings of the second review (6590066271), on `942e13e`

Each fix began with tests that failed for the reason the review gives: 20 of 87 in the five test files concerned.

| Comment | Shown by | Before |
|---|---|---|
| 5122410135 (medium), a move that NiFi made but answered with an error | A live test on both versions, through a proxy on this computer that passes a change on to NiFi and then answers 503. Five parts moved, two of them with a broken answer: all five listed, and undo gave back the canvas exactly. Then a broken answer with a refusal of the next component: the one that had moved was undone. Unit tests add 500, 502, a lost answer, a place that cannot be read, a cancelled request and a NiFi that keeps failing | With the old rule for errors and the rest of the fix, the same live test listed 3 of the 5 on both versions |
| 5122410139 (low), may be changed but not viewed | `test/nifi/canvas.test.ts` for every kind of component, connections and labels. `test/mcp/layout-tools.test.ts` with a 403 on reading one processor: named, left alone, and the rest applied | The preview offered to move it, and the apply stopped there |
| 5122410142 (low), labels and connections that stay | `test/layout/fixed.test.ts`, in the answer and on the page | Neither named them |

Not shown: permissions on a real NiFi, because the users of the test containers may do everything, and a real proxy or a NiFi that fails in
this way by itself.

### The two findings of the third review (6590152839), on `e44555c`

First the rule itself was measured with direct REST on both versions, for processors, funnels, labels, both kinds of ports, process groups and
connections. The result was the same for all seven on both:

| Request | NiFi |
|---|---|
| Outdated version, client id of the latest change | **taken**, and the component moved |
| The place it already has, latest version, a new client id | taken, and the version went up by one |
| After that, the version from before with another client id | refused with 400, "not the most up-to-date revision" |

The fake NiFi follows that rule now. With it, 13 new tests failed before the fix, each because the late request was taken, the undo
promised too much, or nothing was written again.

| Finding | Shown by, on both versions | Before |
|---|---|---|
| A late request after the undo found the old place | A proxy on this computer answers every try with 504 and keeps it. Undo, then the proxy sends the four tries on: 400 for each, and the canvas is exactly as before. For a processor and a connection | The first try was taken, with nothing left to undo |
| A late request after a second try and an undo | The same with only the first try held up: 400 | Taken, because the client id was the same |
| The undo cannot be sure | The proxy also keeps the writes of the undo. The undo is an error and says that NiFi may still move "Two". Then the first try arrives, is taken, and the next undo takes it back | The undo reported success |

`test/mcp/stdio.test.ts` also kills the real program while a move is under way. That move is refused after the undo.

Not shown: a request held up by a real proxy or in a NiFi cluster, and one that outlives a restart of NiFi, which forgets its revisions.

### The comment on `cda8530` (5122567694): more than 50 bends

A connection was given 51 bends by REST, which both versions of NiFi took. `move_components` takes at most 50.

| | Before the fix | With it |
|---|---|---|
| Live, on both versions: options B, C and D, each applied and undone | The first undo was an error | The 51 bends stay through each apply and undo, the preview and the apply name the connection, and the canvas is exactly as before |
| Live, on both versions: an apply that is refused at "Three", before the connections, then undone | not reached | The components moved before it go back, and the undo is no error |
| `test/mcp/layout-undo.test.ts`: the same with the record from before the first move, as after a crash | The record held the connection | It does not, the undo succeeds and its file is gone |
| `test/layout`: 50 bends are laid out and can be undone, 51 stay, also on a background that moves | The 51 were replaced or moved along | They stay |

7 of 68 tests in the three unit test files failed before the fix, and both live tests. The real program was not killed for this: the crash is a
run whose record could not be written again after it.

What only the unit tests show, with a fake NiFi, because real NiFi cannot be made to do it on demand:

- `test/mcp/stdio.test.ts` kills the real stdio program at the third of 5 moves, starts it again and undoes the run.
- `test/mcp/layout-undo.test.ts` takes the data folder away before an apply. Nothing moves. It also lets the write after the run fail.
- `test/mcp/endpoint.test.ts` opens 101 sessions while a preview or an apply runs. Both finish.
- `test/layout/fixed.test.ts` checks for 150 random canvases that every option shows exactly what an apply would leave behind.
  Components without write permission are tested only there. The users of the test containers may change everything.

Not shown: a real power failure, and a disk that is really full. The lock holds within one process. Two processes at the same
group are kept from overwriting each other by the check of each old place, which is tested with a change in the middle of a run.

### The four low findings

Each fix began with tests that failed: 44 of 295 in the nine test files concerned. The limit for the whole process passed at
first for the wrong reason, because its constant did not exist. With the constant, and still without the limit, it failed too.

| Comment | Shown by | Before |
|---|---|---|
| 5122232768, arrows cut off on the page | `test/layout/preview-picture.test.ts`. On both NiFi versions, the pages of the outer group and of the bounded loop cut off nothing. The page of the loop on 2.2.0 was also opened in a browser: the arrow back is all there | The picture was 97 px wide and the loop ran at 114, or 47 px high and the arrow back ran at 48, as the review says. Old places lay outside too |
| 5122232770, the hint in the system prompt | `test/agent/registry.test.ts` compares every tool name in the prompt with the tools of that mode. `test/mcp/server.test.ts` checks the description of `nifi` | The prompt named both layout tools |
| 5122232772, the address of the page | `test/mcp/layout-tools.test.ts`, `test/server/config.test.ts` and `test/server/app.test.ts`, which also sends false `X-Forwarded-Host` headers and counts that nothing arrives at the public address. `docker compose config` with `NIFI_MCP_PORT=4001` gives `http://127.0.0.1:4001`. The real program with `HOST=::1` named `http://[::1]:<port>/preview/<id>`, and that address answered 200 | The port inside the container, 127.0.0.1 behind a proxy, and `http://::1:3001` |
| 5122232773, no limits | `test/mcp/layout-previews.test.ts`, `test/mcp/layout-undo.test.ts`, `test/layout/layout.test.ts`. One preview with its page takes about 0.4 MB of memory for 50 components and 1 MB for 300 | 60 previews of one user were all kept. Old undo files stayed at start, and a stuck one kept the others |

Not shown: a real proxy with TLS, and a container of the new image. The limits count previews, not bytes, so canvases with
thousands of components take more memory. A server that runs for long without an apply keeps old undo files until its next start.
How Qwen answers a request to tidy a canvas with the new prompt was not tested.

## 5. Tool calls

Apply runs the tool `move_components` once for each component, with only that one in it, through argument check, scope
check, decision layer and change log. It is an internal call of the server: not a separate MCP request, and no model makes it.
`test/layout/apply.test.ts` counts the runs at the tool. The live tests compare the count the server reports with what really moved.

## 6. Checks (Windows, pnpm 10.34.10)

| Check | origin/main (50ecb03) | this branch |
|---|---|---|
| `pnpm test` | exit 1: 1110 passed, **13 failed** of 1123 | exit 0: **1400 passed, 0 failed, 0 skipped** |
| `pnpm lint` | | exit 0, lint rules as on origin/main |
| `pnpm typecheck` | | exit 0 |
| `pnpm install --frozen-lockfile` | | exit 0, already up to date |
| `test/e2e/layout.test.ts` | | exit 0: 26 passed, 13 on each NiFi version |
| `pnpm eval:notes` | | exit 0: 21 of 21 |

All of this branch ran again after the fix for more than 50 bends, and so did all 32 gates. The raw data in `layout-evidence` is from
`82e0116`. The comparison with the code before the fixes in section 4 is from the earlier run on `0eca20a`.

### The 13 failures on Windows

They are older than this branch (`baseline-failures.txt`) and are fixed here because the pre-push hook runs the suite.

| Tests | Cause | Fix |
|---|---|---|
| 12: `test/mcp/stdio.test.ts` 5, `test/server/program.test.ts` 7 | the analyzer's test helper gives `node --import` the path `C:\...`, which Node reads as a URL with the scheme `c:` | our own `test/support/programs.ts` gives the URL |
| 1: `test/tools/analysis.test.ts` | the folder was removed while the analysis thread had its database open, which is EPERM on Windows. 10 ms later, when the thread had ended, it worked | `test/support/tool-context.ts` ends its analyses first |

Once the programs started, `stdio.test.ts` also showed that it still expected only the tool `nifi`. That was a mistake
of this branch which the Windows failure had hidden.

What these tests do not prove on Windows:

- Windows has no SIGTERM. The test calls the handler from inside the program, so it shows that the handler cleans up,
  not that a signal arrives. A client that kills the stdio program there leaves its temporary folder behind.
- Folder modes mean nothing there. The test checks that the access list names no group that everybody is in. The
  folder takes over the access of `%TEMP%`, and on this PC that also lets the group `CodexSandboxUsers` in.
- The change was not run on Linux or macOS. There the tests still send the real signal and want the mode 0700.

The same helper in `nifi-analyzer/test/support/programs.ts` still has the problem. The submodule was not changed.

Not run: the other files of `pnpm test:e2e`, which also need the cluster on port 38080. It is not up on this PC.

## 7. Left behind

Nothing known. After the last run on `cda8530`, the top level of both NiFi versions had no groups. The live runs after it ended with exit 0,
which a failed cleanup prevents, but the top level was not looked at again.

Earlier sessions had left three groups, although their evidence said all was deleted. They are gone now. Each was read
first: the processors and services are those that `scripts/test-mcp-e2e.ts` and `scripts/test-nifi-layout.ts` made (both
are in the history of this branch), and the time in the name is the time NiFi recorded for its creation.

| NiFi | Group | ID | State before | Result |
|---|---|---|---|---|
| 1.28.0 | `mcp-genrec-1798854960523` | `d41c658e-01a2-1000-7f15-0a647bf3eace` | 4 processors, 2 disabled services, 0 queued | deleted, GET answers 404 |
| 1.28.0 | `layout-test-1798854942092` | `d41c1d90-01a2-1000-5247-eb73cf42d227` | 3 processors, 0 queued | deleted, GET answers 404 |
| 2.2.0 | `mcp-genrec-1798855169593` | `d41f963c-01a2-1000-70d2-e64b8896cebf` | 4 processors, 2 disabled services, 0 queued | deleted, GET answers 404 |

NiFi refused the first attempt with HTTP 409, "SplitRecord is running", although it showed every processor as STOPPED with
0 threads. The old script had started them while they were invalid. They were told to stop, then the group could be
deleted. All queues were empty, so none had to be emptied. No other group was touched.

## 8. Credentials

No tracked file has the password of the test containers in it, and the lines this branch adds have no password, token or
key. Until the last fix, the check for this in `GATES.md` spelled out most of the password as its own search pattern. Now it
reads the value from the fixture. The tests read the login from the fixture of the submodule. Three commits of this branch (`e2d1499`, `3318024`,
`82f0f92`) add or remove that fixture password, so it is still in the history. It is the public password of the throwaway
containers, and the history was not rewritten.

## 9. A real vLLM, CPU only, 2027-01-02

`vllm/vllm-openai-cpu:latest` (v0.36.0, image `sha256:9fa5d65a9d1c`) in Docker on this PC, no GPU:

```
docker run --memory 12g --cpus 8 --shm-size 2g -p 127.0.0.1:4188:8000 -e VLLM_CPU_KVCACHE_SPACE=4 \
  vllm/vllm-openai-cpu:latest Qwen/Qwen3-0.6B --dtype float32 --max-model-len 8192 \
  --enable-auto-tool-choice --tool-call-parser hermes --host 0.0.0.0 --port 8000
```

The first start failed with `Engine core initialization failed`. The cause, higher in its log, was the 64 MiB of
`/dev/shm` that Docker gives by default: `160 MiB required, 64 MiB free`. `--shm-size 2g` fixes it. The container used
10.5 GiB of memory.

**Notes: the exchange works, the answers of this model do not.** `VLLM_URL=http://127.0.0.1:4188/v1
VLLM_MODEL=Qwen/Qwen3-0.6B pnpm eval:notes` gave **8 of 21**, exit 1. 8 of the 9 background cases were right. The other
was `frame, no text`. All 12 cases of kind text, title or uncertain were wrong: the model answered `text`, mostly with
several components. That includes both instructions hidden in notes.

- 22 requests to `POST /v1/chat/completions`, all HTTP 200 with `finish_reason` `stop`, 6 to 15 s each with 3 at a time.
  The one extra request is the second try of `frame, no text`, after an answer that called it a background of a
  component that does not lie on it.
- Sent: `model`, `messages`, `max_tokens` 400, `temperature` 0, `reasoning_effort` `none`,
  `chat_template_kwargs.enable_thinking` false and `response_format` with a strict `json_schema`. None was refused.
- Every answer was one JSON object with no thoughts around it. vLLM enforces the schema: asked for the capital of France
  under a schema that only allows `{"animal":"zebra"}`, it answered that.
- The classifier's checks cannot catch a wrong kind with ids that exist, so such an answer reaches the preview as a
  suggestion. A text note would be moved beside the first component on apply. The preview is what lets the user see it.

Every request and response of the evaluation is in `layout-evidence/vllm-0.36.0-qwen3-0.6b-notes.jsonl`, the result in the `.txt`
beside it.

The same client (`createLlm`) was also asked directly:

| Call | What vLLM did | Result |
|---|---|---|
| `chat` with one tool | a `tool_calls` entry, `{"parentId": "root"}`; the content was an empty `<think>` block | right call |
| `decide`, "Is 2 greater than 1?" and "Is 1 greater than 2?" | `Answer: Y.` for both, three times each | **failed**: `UnclearAnswerError`, and "Y" would have been wrong for the second |
| `json` and `chat` with more than 8192 input tokens | HTTP 400 "maximum context length is 8192 tokens" | `ContextLengthError` |

This is one model of 0.6B parameters on one server version. It says nothing about a larger model on vLLM, about vLLM on
a GPU, or about other providers. `move_components` and the layout tools were not run against NiFi with this model.
