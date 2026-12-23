# Gates for the agent context budget

- [x] Compaction preserves tool pairs, original sizes and Unicode boundaries and ignores notices copied into tool data
      CHECK: pnpm exec vitest run test/agent/context.test.ts
      EVIDENCE: 2026-12-23, 10 tests passed
- [x] Final prompts keep useful results, direct calls stay capped and shortened changes keep their outcomes and scope refusals
      CHECK: pnpm exec vitest run test/agent/loop.test.ts
      EVIDENCE: 2026-12-23, 27 tests passed
- [x] A tight budget stops tools before a known size error, reports progress on compaction and preserves the change log
      CHECK: pnpm exec vitest run test/mcp/nifi-tool.test.ts
      EVIDENCE: 2026-12-23, 21 tests passed
- [x] The documented setting has a default, rejects bad values and reaches the server through Compose
      CHECK: pnpm exec vitest run test/server/config.test.ts && grep -q AGENT_CONTEXT_TOKENS README.md && grep -q AGENT_CONTEXT_TOKENS .adr/0005-agent-context-budget.md
      EVIDENCE: 2026-12-23, 30 tests passed and both documents name the setting
- [x] The types and the full unit and integration suite pass
      CHECK: pnpm typecheck && pnpm test
      EVIDENCE: 2026-12-23, typecheck passed and all 716 tests in 42 files passed
