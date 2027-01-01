# Named NiFi profiles

- [x] Startup resolves secrets and refuses unsafe profile settings, including repeated JSON keys, without printing passwords.
      CHECK: pnpm test test/server/config.test.ts
      EVIDENCE: 2026-12-23, 51 settings tests passed.
- [x] MCP refuses stale and mixed logins, skips cancelled sign-ins and protects echoed passwords during sign-in, token renewal and shared analysis failures. Profile calls keep the cache and change permissions.
      CHECK: pnpm test test/mcp/profiles.test.ts test/mcp/server.test.ts
      EVIDENCE: 2026-12-23, 21 MCP tests passed.
- [x] The agent masks secrets before shortening tool results and trimming answers.
      CHECK: pnpm test test/agent/loop.test.ts
      EVIDENCE: 2026-12-23, 20 agent loop tests passed.
- [x] Both settings are documented and passed through Compose, with a secret example and a decision record.
      CHECK: grep -q NIFI_PROFILES_FILE README.md && grep -q MCP_REQUIRE_PROFILES README.md && grep -q /run/secrets/ README.md && grep -q NIFI_PROFILES_FILE docker-compose.yml && grep -q MCP_REQUIRE_PROFILES docker-compose.yml && test -s .adr/0007-named-nifi-profiles.md
      EVIDENCE: 2026-12-23, Both settings and ADR-0007 present. Docker Compose accepted the README override.
- [x] Existing callers still typecheck and the unit and integration suites pass.
      CHECK: pnpm typecheck && pnpm test
      EVIDENCE: 2026-12-23, Typecheck passed and all 736 tests in 42 files passed.
