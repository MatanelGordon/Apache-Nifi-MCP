# Named NiFi profiles

- [x] Startup resolves secrets and refuses missing or unsafe profile settings without printing passwords.
      CHECK: pnpm test test/server/config.test.ts
      EVIDENCE: 2026-12-23, 41 settings tests passed.
- [x] MCP advertises names and labels, refuses mixed logins and keeps passwords out of answers, errors and progress. Profile calls keep the cache and change scope.
      CHECK: pnpm test test/mcp/profiles.test.ts test/mcp/server.test.ts
      EVIDENCE: 2026-12-23, 13 MCP tests passed.
- [x] Both settings are documented and passed through Compose, with a secret example and a decision record.
      CHECK: grep -q NIFI_PROFILES_FILE README.md && grep -q MCP_REQUIRE_PROFILES README.md && grep -q /run/secrets/ README.md && grep -q NIFI_PROFILES_FILE docker-compose.yml && grep -q MCP_REQUIRE_PROFILES docker-compose.yml && test -s .adr/0005-named-nifi-profiles.md
      EVIDENCE: 2026-12-23, Both settings and ADR-0005 present. Docker Compose accepted the README override.
- [x] Existing callers still typecheck and the unit and integration suites pass.
      CHECK: pnpm typecheck && pnpm test
      EVIDENCE: 2026-12-23, Typecheck passed and all 715 tests in 42 files passed.
