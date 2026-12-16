# Gates: phase 3 fixes from the code review (p3-fixes)

Run from the repository root, with Node 24.

- [ ] A change tool only changes what the request names; MCP_CHANGE_SCOPE=any switches the check off
      CHECK: pnpm exec vitest run test/agent/scope.test.ts test/tools/targets.test.ts
- [ ] stdio uses a private data folder per process and removes it at the end
      CHECK: pnpm exec vitest run test/mcp/stdio.test.ts -t "data folder"
- [ ] The HTTP server warns when anyone can reach it without a token
      CHECK: pnpm exec vitest run test/server/app.test.ts -t "warns"
- [ ] set_parameters records the components a failed update left stopped
      CHECK: pnpm exec vitest run test/tools/parameters.test.ts -t "left stopped"
- [ ] A cancelled call stops waiting for the list of models
      CHECK: pnpm exec vitest run test/agent/llm.test.ts -t "list of models when the call is cancelled"
- [ ] A step NiFi refused is not listed as a change, and its text stays on one line
      CHECK: pnpm exec vitest run test/tools/changes.test.ts -t "refused"
- [ ] A session with a call in progress is neither swept nor evicted
      CHECK: pnpm exec vitest run test/mcp/endpoint.test.ts -t "call in progress"
- [ ] Long waits of change tools send progress every 5 s
      CHECK: pnpm exec vitest run test/agent/heartbeat.test.ts
- [ ] Types are sound
      CHECK: pnpm typecheck
- [ ] Unit tests pass with at least 90 % for all four numbers
      CHECK: pnpm test:coverage
