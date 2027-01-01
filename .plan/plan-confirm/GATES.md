# Gates for dry runs and confirmed NiFi changes

- [x] Dry runs record checked changes only. Confirmation repeats scope and live checks and stops on failure.
      CHECK: pnpm test test/agent/plans.test.ts
      EVIDENCE: 2026-12-23, 36ee4a1, 10 tests passed
- [x] Plans expire, are bounded, belong to one address, user and request, and can be taken once.
      CHECK: pnpm test test/mcp/plans.test.ts
      EVIDENCE: 2026-12-23, 36ee4a1, 6 tests passed
- [x] The nifi tool previews without writes, confirms without the model and respects read-only and required plans.
      CHECK: pnpm test test/mcp/nifi-tool.test.ts test/mcp/server.test.ts test/server/config.test.ts
      EVIDENCE: 2026-12-23, 36ee4a1, MCP and configuration tests passed
- [x] The inputs, settings and limits are documented.
      CHECK: grep -q confirm_plan_id README.md && grep -q MCP_REQUIRE_PLAN README.md && grep -q MCP_PLAN_TTL_MINUTES README.md && grep -q dry_run .adr/0006-plan-confirm.md
      EVIDENCE: 2026-12-23, 36ee4a1, README and ADR-0006 checks passed
- [x] Type checking and the complete simulated suite pass.
      CHECK: pnpm typecheck && pnpm test
      EVIDENCE: 2026-12-23, 36ee4a1, typecheck passed, 759 tests in 43 files passed
- [x] Confirmation refuses stale edits, protects secrets and stops on incomplete writes.
      CHECK: pnpm test test/tools/processor-settings.test.ts test/tools/versions.test.ts test/mcp/nifi-tool.test.ts
      EVIDENCE: 2026-12-23, 36ee4a1, all three test files passed
- [x] A dry run checks both connection ends and detects overlapping additions.
      CHECK: pnpm test test/tools/changes.test.ts test/changes/plan.test.ts test/mcp/nifi-tool.test.ts
      EVIDENCE: 2026-12-23, 36ee4a1, all three test files passed
- [x] Misspelled MCP fields cannot trigger a write. Scope checks cover the prepared targets, and confirmed state changes use the checked revision.
      CHECK: pnpm test test/mcp/nifi-tool.test.ts test/tools/targets.test.ts test/changes/state.test.ts
      EVIDENCE: 2026-12-23, 36ee4a1, all three test files passed
- [x] Previews preserve non-secret values and report uncertain parameter writes. Replay checks the latest registry version.
      CHECK: pnpm test test/tools/parameters.test.ts test/tools/processor-settings.test.ts test/tools/versions.test.ts
      EVIDENCE: 2026-12-23, 36ee4a1, all three test files passed
