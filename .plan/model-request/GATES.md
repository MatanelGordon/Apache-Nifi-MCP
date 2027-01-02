# Operator headers and body fields on requests to the model server

Plan: two settings, `VLLM_EXTRA_HEADERS` and `VLLM_EXTRA_BODY`, checked in `src/agent/request-extras.ts`,
read in `src/config.ts` and sent from the one place that calls the model server, `attempt` in
`src/agent/llm.ts`. The decision layer takes the body fields as fixed fields, so that it never gives
them up and its own defaults do not replace them.

- [x] Extra headers and body fields reach a local OpenAI-compatible endpoint for the model list, agent requests and decision requests, over HTTP and stdio.
      CHECK: pnpm exec vitest run test/agent/llm-extras.test.ts test/mcp/model-request.test.ts
      EVIDENCE: 2027-01-02, llm-extras and model-request tests passed against local fake endpoints.
- [x] Settings with server-owned fields, managed headers, line breaks, prototype keys, bad JSON or too much of it stop the start, without quoting a value.
      CHECK: pnpm exec vitest run test/server/config.test.ts
      EVIDENCE: 2027-01-02, Settings tests passed.
- [x] Without the settings, the requests, the error messages and the following of redirects are as before.
      CHECK: pnpm exec vitest run test/agent/llm-extras.test.ts test/agent/llm.test.ts test/agent/decision-llm.test.ts test/agent/decision-request.test.ts
      EVIDENCE: 2027-01-02, Default request body and messages asserted; existing model client and decision tests passed.
- [x] Both settings are passed through Compose and documented for Docker and stdio, with a decision record.
      CHECK: grep -q VLLM_EXTRA_HEADERS README.md && grep -q VLLM_EXTRA_BODY README.md && grep -q 'docker exec' README.md && grep -q VLLM_EXTRA_HEADERS docker-compose.yml && grep -q VLLM_EXTRA_BODY docker-compose.yml && test -s .adr/0013-operator-additions-to-model-requests.md
      EVIDENCE: 2027-01-02, Names present in README and Compose, ADR 0013 present. docker compose config passed single-quoted JSON through unchanged.
- [x] The build, lint, typecheck and the whole unit suite pass.
      CHECK: pnpm build && pnpm lint && pnpm typecheck && pnpm test
      EVIDENCE: 2027-01-02, Windows, Node 24.4.0, pnpm 10.34.10: build, lint, typecheck clean, 1211 tests in 55 files passed.
- [x] The analyzer submodule and the files of ADR 0011 and 0012 are untouched.
      CHECK: git diff --quiet origin/main -- nifi-analyzer .gitmodules && test -z "$(git diff --name-only origin/main -- '.adr/0011*' '.adr/0012*')"
      EVIDENCE: 2027-01-02, No difference from origin/main.

## Review fixes (PR #9, review 6590678892)

- [x] `response_format`, a managed `Content-Encoding`, a name given twice and an unsafe whole number stop the start, over HTTP settings and the stdio program, without quoting a value.
      CHECK: pnpm exec vitest run test/server/config.test.ts test/mcp/model-request.test.ts
      EVIDENCE: 2027-01-02, gate-check passed. The new tests failed before each fix; the stdio ones also against the old validator.
- [x] A `VLLM_TOKEN` that the model server repeats is masked before the reason is cut, so no part of it shows.
      CHECK: pnpm exec vitest run test/agent/llm.test.ts
      EVIDENCE: 2027-01-02, gate-check passed. Before the fix, HTTP 400, 404 and 500 showed the start of a dummy token.
- [x] The README says not to combine `proxy-authorization` with Node's own proxy support, and names the fields that are not checked.
      CHECK: grep -q NODE_USE_ENV_PROXY README.md && grep -q guided_json README.md && grep -q response_format README.md
      EVIDENCE: 2027-01-02, gate-check passed. The failure and the proxy-URL alternative were reproduced with a local fake proxy, Node 24.4.0.
