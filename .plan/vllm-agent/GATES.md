# Gates: one `nifi` tool run by a model through vLLM

Run from the repository root.

- [x] Types are sound
      CHECK: pnpm typecheck
      EVIDENCE: 2026-12-16, a939bcd, exit 0
- [x] Unit tests pass with at least 90 % lines, statements, functions and branches
      CHECK: pnpm test:coverage
      EVIDENCE: 2026-12-16, a939bcd, 690 tests; 98.78 statements, 94.17 branches, 99.06 functions, 99.26 lines
- [x] The thresholds are 90 for all four numbers, not lower
      CHECK: grep -Eq "thresholds: \{ lines: 90, functions: 90, statements: 90, branches: 90 \}" vitest.config.ts
      EVIDENCE: 2026-12-16, a939bcd, exit 0
- [x] Claude sees exactly one tool, `nifi`, with nifi, user, password, request and allow_changes
      CHECK: pnpm exec vitest run test/mcp/server.test.ts
      EVIDENCE: 2026-12-16, a939bcd, exit 0
- [x] The password never reaches vLLM, and change tools are missing without allow_changes
      CHECK: pnpm exec vitest run test/agent
      EVIDENCE: 2026-12-16, a939bcd, exit 0
- [x] Every capability works on real NiFi 1.28, 2.2 and the cluster
      CHECK: pnpm test:e2e
      EVIDENCE: 2026-12-16, 90949ff and a939bcd, 108 of 108 in three runs
- [x] Nothing of the approval page, keys or web UI is left
      CHECK: ! git grep -nIE "approvals\.js|keys\.js|MCP_APPROVAL|elicit|ConnectPage|page Changes" -- src test README.md docker-compose.yml package.json
      EVIDENCE: 2026-12-16, a939bcd, no match
- [x] The image builds
      CHECK: docker build -q -t nifi-mcp:gate .
      EVIDENCE: 2026-12-16, a939bcd, built; the gate image was removed afterwards
