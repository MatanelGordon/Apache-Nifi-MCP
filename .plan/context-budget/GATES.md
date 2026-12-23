# Gates for the agent context budget

- [x] The budget keeps the request, order and tool pairs, favours recent results and is stable on a second pass
      CHECK: pnpm exec vitest run test/agent/context.test.ts
      EVIDENCE: 2026-12-23, 6 tests passed
- [x] The model sees bounded histories, progress is reported and the last call has no tools
      CHECK: pnpm exec vitest run test/agent/loop.test.ts test/mcp/nifi-tool.test.ts
      EVIDENCE: 2026-12-23, 38 tests passed
- [x] The documented setting has a default, rejects bad values and reaches the server through Compose
      CHECK: pnpm exec vitest run test/server/config.test.ts && grep -q AGENT_CONTEXT_TOKENS README.md && grep -q AGENT_CONTEXT_TOKENS .adr/0005-agent-context-budget.md
      EVIDENCE: 2026-12-23, 30 tests passed and both documents name the setting
- [x] The types and the full unit and integration suite pass
      CHECK: pnpm typecheck && pnpm test
      EVIDENCE: 2026-12-23, typecheck passed and all 702 tests in 42 files passed
