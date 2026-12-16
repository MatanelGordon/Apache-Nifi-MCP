# Gates: phase 3 fixes from the code review (p3-fixes)

Run from the repository root, with Node 24.

- [x] A change tool only changes what the request names; MCP_CHANGE_SCOPE=any switches the check off
      CHECK: pnpm exec vitest run test/agent/scope.test.ts test/tools/targets.test.ts
      EVIDENCE: 2026-12-16, gate-check.sh exit 0 at e4c36c2 (688 tests; coverage 98.78 / 94.17 / 99.06 / 99.26)
- [x] stdio uses a private data folder per process and removes it at the end
      CHECK: pnpm exec vitest run test/mcp/stdio.test.ts -t "data folder"
      EVIDENCE: 2026-12-16, gate-check.sh exit 0 at e4c36c2 (688 tests; coverage 98.78 / 94.17 / 99.06 / 99.26)
- [x] The HTTP server warns when anyone can reach it without a token
      CHECK: pnpm exec vitest run test/server/app.test.ts -t "warns"
      EVIDENCE: 2026-12-16, gate-check.sh exit 0 at e4c36c2 (688 tests; coverage 98.78 / 94.17 / 99.06 / 99.26)
- [x] set_parameters records the components a failed update left stopped
      CHECK: pnpm exec vitest run test/tools/parameters.test.ts -t "left stopped"
      EVIDENCE: 2026-12-16, gate-check.sh exit 0 at e4c36c2 (688 tests; coverage 98.78 / 94.17 / 99.06 / 99.26)
- [x] A cancelled call stops waiting for the list of models
      CHECK: pnpm exec vitest run test/agent/llm.test.ts -t "list of models when the call is cancelled"
      EVIDENCE: 2026-12-16, gate-check.sh exit 0 at e4c36c2 (688 tests; coverage 98.78 / 94.17 / 99.06 / 99.26)
- [x] A step NiFi refused is not listed as a change, and its text stays on one line
      CHECK: pnpm exec vitest run test/tools/changes.test.ts -t "refused"
      EVIDENCE: 2026-12-16, gate-check.sh exit 0 at e4c36c2 (688 tests; coverage 98.78 / 94.17 / 99.06 / 99.26)
- [x] A session with a call in progress is neither swept nor evicted
      CHECK: pnpm exec vitest run test/mcp/endpoint.test.ts -t "call in progress"
      EVIDENCE: 2026-12-16, gate-check.sh exit 0 at e4c36c2 (688 tests; coverage 98.78 / 94.17 / 99.06 / 99.26)
- [x] Long waits of change tools send progress every 5 s
      CHECK: pnpm exec vitest run test/agent/heartbeat.test.ts
      EVIDENCE: 2026-12-16, gate-check.sh exit 0 at e4c36c2 (688 tests; coverage 98.78 / 94.17 / 99.06 / 99.26)
- [x] Types are sound
      CHECK: pnpm typecheck
      EVIDENCE: 2026-12-16, gate-check.sh exit 0 at e4c36c2 (688 tests; coverage 98.78 / 94.17 / 99.06 / 99.26)
- [x] Unit tests pass with at least 90 % for all four numbers
      CHECK: pnpm test:coverage
      EVIDENCE: 2026-12-16, gate-check.sh exit 0 at e4c36c2 (688 tests; coverage 98.78 / 94.17 / 99.06 / 99.26)
