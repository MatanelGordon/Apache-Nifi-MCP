# Gates: one `nifi` tool run by a model through vLLM

Run from the repository root.

- [ ] Types are sound
      CHECK: pnpm typecheck
- [ ] Unit tests pass with at least 90 % lines, statements, functions and branches
      CHECK: pnpm test:coverage
- [ ] The thresholds are 90 for all four numbers, not lower
      CHECK: grep -Eq "thresholds: \{ lines: 90, functions: 90, statements: 90, branches: 90 \}" vitest.config.ts
- [ ] Claude sees exactly one tool, `nifi`, with nifi, user, password, request and allow_changes
      CHECK: pnpm exec vitest run test/mcp/server.test.ts
- [ ] The password never reaches vLLM, and change tools are missing without allow_changes
      CHECK: pnpm exec vitest run test/agent
- [ ] Every capability works on real NiFi 1.28, 2.2 and the cluster
      CHECK: pnpm test:e2e
- [ ] Nothing of the approval page, keys or web UI is left
      CHECK: ! git grep -nIE "approvals\.js|keys\.js|MCP_APPROVAL|elicit|ConnectPage|page Changes" -- src test README.md docker-compose.yml package.json
- [ ] The image builds
      CHECK: docker build -q -t nifi-mcp:gate .
