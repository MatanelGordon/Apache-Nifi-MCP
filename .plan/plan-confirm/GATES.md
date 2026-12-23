# Gates for dry runs and confirmed NiFi changes

- [x] Dry runs record checked changes only. Confirmation repeats scope and live checks and stops on failure.
      CHECK: pnpm test test/agent/plans.test.ts
      EVIDENCE: 2026-12-23, 1e1118a, 10 tests passed
- [x] Plans expire, are bounded, belong to one address, user and request, and can be taken once.
      CHECK: pnpm test test/mcp/plans.test.ts
      EVIDENCE: 2026-12-23, 1e1118a, 6 tests passed
- [x] The nifi tool previews without writes, confirms without the model and respects read-only and required plans.
      CHECK: pnpm test test/mcp/nifi-tool.test.ts test/mcp/server.test.ts test/server/config.test.ts
      EVIDENCE: 2026-12-23, 1e1118a, 66 tests passed
- [x] The inputs, settings and limits are documented.
      CHECK: grep -q confirm_plan_id README.md && grep -q MCP_REQUIRE_PLAN README.md && grep -q MCP_PLAN_TTL_MINUTES README.md && grep -q dry_run .adr/0005-plan-confirm.md
      EVIDENCE: 2026-12-23, 1e1118a, README and ADR-0005 checks passed
- [x] Type checking and the complete simulated suite pass.
      CHECK: pnpm typecheck && pnpm test
      EVIDENCE: 2026-12-23, 1e1118a, typecheck passed, 728 tests in 43 files passed
