# Gates: canvas layout tools on real NiFi

Issue #7. Each box was ticked after a run somebody watched. The live gates need NiFi 1.28 (`localhost:18443`),
NiFi 2.2 (`localhost:28443`), NiFi Registry (`localhost:18081`) and `qwen/qwen3.5-9b` on LM Studio (`localhost:5000`). Without them they fail.
They need exit code 0, which a failed cleanup prevents, and the number of tests that passed, because vitest also
ends with 0 when a filter matches nothing.
`pnpm` has to be the pinned 10.34.10. What ran and what came out is in `artifacts/manual-layout-evidence.md`.

## Real flows (`test/e2e/layout.test.ts`, on both NiFi versions)

- [x] Records really go from GenerateRecord through SplitRecord and UpdateAttribute into LogAttribute (at least 20), and the flow can be laid out and back
      CHECK: out=$(pnpm test:e2e test/e2e/layout.test.ts -t "moves records from GenerateRecord" 2>&1) && echo "$out" | grep -E "Tests +2 passed"
      EVIDENCE: 2027-01-02, exit 0, 2 passed. LogAttribute in 20 on each version

- [x] FlowFiles go around the bounded loop and leave at 3 hops, and one level is laid out at a time with the others untouched
      CHECK: out=$(pnpm test:e2e test/e2e/layout.test.ts -t "bounded loop" 2>&1) && echo "$out" | grep -E "Tests +2 passed"
      EVIDENCE: 2027-01-02, exit 0, 2 passed. 16 back, 8 out on each version

- [x] A child group goes below the processors that feed its ports and above what it feeds, and its arrows get bends
      CHECK: out=$(pnpm exec vitest run test/nifi/canvas.test.ts test/mcp/layout-tools.test.ts -t "child group" 2>&1) && echo "$out" | grep -E "Tests +2 passed"
      EVIDENCE: 2027-01-02, exit 0, 2 passed. The live test of the bounded loop checks the same: Even and Odd at y 1024, Hop loop 1312, Archive 1648 on each version

- [x] The preview of a version-controlled group, and of a group inside one, warns about local changes, and that of the group around it does not
      CHECK: out=$(pnpm test:e2e test/e2e/layout.test.ts -t "warns in a version-controlled group" 2>&1) && echo "$out" | grep -E "Tests +2 passed"
      EVIDENCE: 2027-01-02, exit 0, 2 passed

- [x] Over stdio the preview names no page, and apply and undo work. Over HTTP the page it names is served
      CHECK: out=$(pnpm exec vitest run test/mcp/stdio.test.ts test/server/app.test.ts -t "preview page" 2>&1) && echo "$out" | grep -E "Tests +3 passed"
      EVIDENCE: 2027-01-02, exit 0, 3 passed

- [x] With live Qwen, both background notes move with their processors and keep their size, the text ends up beside its processor, the unclear note stays, and undo restores all
      CHECK: out=$(pnpm test:e2e test/e2e/layout.test.ts -t "moves background notes" 2>&1) && echo "$out" | grep -E "Tests +2 passed"
      EVIDENCE: 2027-01-02, exit 0, 2 passed. Ingest 950, 1330 to 200, 160 and Delivery 50, 830 to 200, 864 on each version

- [x] Outdated previews, other logins, and unknown ids and options are refused, and a preview of the top level moves nothing
      CHECK: out=$(pnpm test:e2e test/e2e/layout.test.ts -t "refuses an outdated|previews the top level" 2>&1) && echo "$out" | grep -E "Tests +4 passed"
      EVIDENCE: 2027-01-02, exit 0, 4 passed

## Review of PR #8

- [x] On real NiFi, options go around a remote process group, an undo leaves alone what somebody dragged since, and only one of two previews applied at once wins
      CHECK: out=$(pnpm test:e2e test/e2e/layout.test.ts -t "around a remote process group|somebody has moved since|two previews of a group" 2>&1) && echo "$out" | grep -E "Tests +6 passed"
      EVIDENCE: 2027-01-02, exit 0, 6 passed

- [x] The undo record is on disk before the first move, nothing moves without it, and no undo overwrites a later change
      CHECK: out=$(pnpm exec vitest run test/mcp/layout-undo.test.ts 2>&1) && echo "$out" | grep -E "Tests +25 passed"
      EVIDENCE: 2027-01-02, exit 0, 25 passed

- [x] An undo works after the stdio program ended or was killed in the middle of an apply, and the answer says when it will not
      CHECK: out=$(pnpm exec vitest run test/mcp/stdio.test.ts -t "the undo of a layout" 2>&1) && echo "$out" | grep -E "Tests +4 passed"
      EVIDENCE: 2027-01-02, exit 0, 4 passed

- [x] One run at a time changes a group, and an HTTP session with a layout call in progress is never closed
      CHECK: out=$(pnpm exec vitest run test/mcp/layout-locks.test.ts test/mcp/layout-lifecycle.test.ts test/mcp/endpoint.test.ts -t "the lock of a canvas|two previews of a group|do not undo while|layout tool in progress" 2>&1) && echo "$out" | grep -E "Tests +8 passed"
      EVIDENCE: 2027-01-02, exit 0, 8 passed

- [x] Every option shows what an apply would leave behind, with nothing on what cannot move
      CHECK: out=$(pnpm exec vitest run test/layout/fixed.test.ts 2>&1) && echo "$out" | grep -E "Tests +17 passed"
      EVIDENCE: 2027-01-02, exit 0, 17 passed

- [x] A background keeps everything that lies on it, and no name from the flow starts a line of its own
      CHECK: out=$(pnpm exec vitest run test/layout/classify.test.ts test/mcp/layout-tools.test.ts -t "takes what is on a background|inside their line" 2>&1) && echo "$out" | grep -E "Tests +7 passed"
      EVIDENCE: 2027-01-02, exit 0, 7 passed

- [x] The pictures on the preview page cut off nothing: no loop, arrow that leads back, old place or note
      CHECK: out=$(pnpm exec vitest run test/layout/preview-picture.test.ts 2>&1) && echo "$out" | grep -E "Tests +7 passed"
      EVIDENCE: 2027-01-02, exit 0, 7 passed. The live test of the bounded loop checks the same on the pages of each version

- [x] The system prompt names no tool that its model does not have, and the description of `nifi` leads to the layout preview in fewer than 800 characters
      CHECK: out=$(pnpm exec vitest run test/agent/registry.test.ts test/mcp/server.test.ts -t "the system prompt|what AI clients see" 2>&1) && echo "$out" | grep -E "Tests +15 passed"
      EVIDENCE: 2027-01-02, exit 0, 15 passed

- [x] The address of the page comes from `MCP_PUBLIC_URL` or from where the server listens, never from a header. What is no plain web address is refused at start
      CHECK: out=$(pnpm exec vitest run test/mcp/layout-tools.test.ts test/server/app.test.ts test/server/config.test.ts -t "address of the preview page|public address|MCP_PUBLIC_URL|preview address" 2>&1) && echo "$out" | grep -E "Tests +34 passed"
      EVIDENCE: 2027-01-02, exit 0, 34 passed

- [x] Previews are limited for each NiFi user and for the process, and undo files that are too old go at start as well as at each save
      CHECK: out=$(pnpm exec vitest run test/mcp/layout-previews.test.ts test/mcp/layout-undo.test.ts test/layout/layout.test.ts -t "layout previews|at start|clears away" 2>&1) && echo "$out" | grep -E "Tests +11 passed"
      EVIDENCE: 2027-01-02, exit 0, 11 passed

## Second review of PR #8

- [x] On real NiFi, what moved although 503 came back is listed and undone, also when the next change is refused
      CHECK: out=$(pnpm test:e2e test/e2e/layout.test.ts -t "although 503 came back" 2>&1) && echo "$out" | grep -E "Tests +2 passed"
      EVIDENCE: 2027-01-02, exit 0, 2 passed. 5 parts moved on each version, 2 of them with a broken answer

- [x] A move whose answer broke or got lost is never called unmoved, and stays in the undo until it is known where the component is
      CHECK: out=$(pnpm exec vitest run test/layout/apply.test.ts test/mcp/layout-undo.test.ts test/tools/move-components.test.ts -t "answer is an error or gets lost|answered with an error|but answered" 2>&1) && echo "$out" | grep -E "Tests +21 passed"
      EVIDENCE: 2027-01-02, exit 0, 21 passed

- [x] What this user may not both view and modify is a fixed point, and components, connections and labels that stay are named
      CHECK: out=$(pnpm exec vitest run test/nifi/canvas.test.ts test/mcp/layout-tools.test.ts test/layout/fixed.test.ts -t "what may be moved|change but not read|preview of a canvas with components that cannot move" 2>&1) && echo "$out" | grep -E "Tests +12 passed"
      EVIDENCE: 2027-01-02, exit 0, 12 passed

## Third review of PR #8

- [x] On real NiFi, a move that arrives only after the undo is refused. While that is not sure, the undo keeps it, says so, and takes it back once it arrives
      CHECK: out=$(pnpm test:e2e test/e2e/layout.test.ts -t "arrives only after the undo|nothing can rule it out" 2>&1) && echo "$out" | grep -E "Tests +4 passed"
      EVIDENCE: 2027-01-02, exit 0, 4 passed. 400 for each late request on both versions, and 200 for the one that the undo could not rule out

- [x] No position request is taken after a later change of the component, and an undo forgets an uncertain move only when NiFi confirms a newer revision, also after a kill
      CHECK: out=$(pnpm exec vitest run test/tools/move-components.test.ts test/mcp/layout-undo.test.ts test/mcp/stdio.test.ts test/layout -t "reaches NiFi late|reaches NiFi only after|cannot arrive after|unsettled" 2>&1) && echo "$out" | grep -E "Tests +19 passed"
      EVIDENCE: 2027-01-02, exit 0, 19 passed

## Comment on `cda8530`

- [x] On real NiFi, a connection with 51 bends keeps them and is named, and an apply that ended and one that stopped early can both be undone
      CHECK: out=$(pnpm test:e2e test/e2e/layout.test.ts -t "keeps an arrow with 51 bends" 2>&1) && echo "$out" | grep -E "Tests +2 passed"
      EVIDENCE: 2027-01-02, exit 0, 2 passed

- [x] A connection with more than 50 bends gets no step and no undo entry, one with 50 does, and the undo works after an apply that ended, stopped early or left only the first record
      CHECK: out=$(pnpm exec vitest run test/layout/apply.test.ts test/layout/fixed.test.ts test/mcp/layout-undo.test.ts -t "more bends than|50 bends|51 bends|too many bends" 2>&1) && echo "$out" | grep -E "Tests +7 passed"
      EVIDENCE: 2027-01-02, exit 0, 7 passed

## Model

- [x] Live Qwen reads at least 19 of the 21 labels of the evaluation rightly
      CHECK: out=$(VLLM_URL=http://localhost:5000/v1 VLLM_MODEL=qwen/qwen3.5-9b pnpm eval:notes 2>&1) && echo "$out" | grep -E "^(19|20|21) of 21 right"
      EVIDENCE: 2027-01-02, exit 0, 21 of 21

## Tool calls

- [x] `move_components` itself runs once for each component with only that one in it, counted at the tool and not at the REST API
      CHECK: out=$(pnpm exec vitest run test/layout/apply.test.ts test/mcp/layout-tools.test.ts 2>&1) && echo "$out" | grep -E "Tests +53 passed"
      EVIDENCE: 2027-01-02, exit 0, 53 passed

## Code

- [x] `pnpm lint` passes with the lint rules of origin/main
      CHECK: git diff --quiet origin/main -- .oxlintrc.json && pnpm lint
      EVIDENCE: 2027-01-02, exit 0

- [x] `pnpm typecheck` passes
      CHECK: pnpm typecheck
      EVIDENCE: 2027-01-02, exit 0

- [x] The whole unit suite passes on Windows, which the pre-push hook needs: none failed and none skipped
      CHECK: rm -f node_modules/.unit.json; pnpm test --reporter=json --outputFile=node_modules/.unit.json >/dev/null 2>&1 && node -e 'const r=JSON.parse(require("fs").readFileSync("node_modules/.unit.json","utf8"));console.log(r.numPassedTests+" passed, "+r.numFailedTests+" failed, "+r.numPendingTests+" skipped");process.exit(r.numFailedTests||r.numPendingTests||r.numPassedTests<1400?1:0)'
      EVIDENCE: 2027-01-02, exit 0. 1400 passed, 0 failed, 0 skipped

- [x] The 13 tests that fail on Windows on origin/main (`artifacts/baseline-failures.txt`) pass here, and hooks, lint rules and the analyzer are as on origin/main
      CHECK: git diff --quiet origin/main -- lefthook.yml .oxlintrc.json nifi-analyzer && test -z "$(git -C nifi-analyzer status --porcelain)" && out=$(pnpm exec vitest run test/mcp/stdio.test.ts test/server/program.test.ts test/tools/analysis.test.ts test/support/programs.test.ts test/support/tool-context.test.ts 2>&1) && echo "$out" | grep -E "Tests +30 passed"
      EVIDENCE: 2027-01-02, exit 0, 30 passed

- [x] The lockfile fits `package.json` with the pinned pnpm
      CHECK: test "$(pnpm --version)" = 10.34.10 && pnpm install --frozen-lockfile --lockfile-only
      EVIDENCE: 2027-01-02, exit 0

- [x] No tracked file of this repository has the password of the test containers in it, also not without its last character. The check reads it from the fixture and prints only file names
      CHECK: node -e 'const {spawnSync}=require("child_process");const fixture=require("fs").readFileSync("nifi-analyzer/test/e2e/seed.ts","utf8");const values=new Set([...fixture.matchAll(/password: \x27([^\x27]+)\x27/g)].map(m=>m[1]));const runs=[...values].map(v=>spawnSync("git",["grep","-lIF","-e",v.slice(0,-1),"--","."],{encoding:"utf8"}));console.log(values.size+" fixture passwords, found in: "+(runs.map(r=>r.stdout.trim()).filter(Boolean).join(", ")||"no file"));process.exit(values.size>0&&runs.every(r=>r.status===1)?0:1)'
      EVIDENCE: 2027-01-02, exit 0. 1 fixture password, found in no file
