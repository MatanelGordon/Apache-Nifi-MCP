# Recursive merge of the extra request body

Request: `VLLM_EXTRA_BODY={"a":{"c":2}}` keeps an already built `{"a":{"b":1}}`, giving
`{"a":{"b":1,"c":2}}`. Plain JSON objects merge; arrays and other values are replaced whole.
`MCP_DECISION_REQUEST_BODY` over `VLLM_EXTRA_BODY` over the defaults of the decision layer, leaf by leaf.
Server-owned fields stay protected. Validation and redaction stay as they are.

- [x] The requested example, conflicts, arrays, other values, empty objects, immutability and unsafe keys.
      CHECK: pnpm exec vitest run test/agent/merge-body.test.ts
      EVIDENCE: 2027-01-02, 14 tests passed. Against a shallow-spread stub, 5 failed first, among them the requested example.
- [x] The wire JSON has the precedence at each leaf, and nothing is carried from one request to the next.
      CHECK: pnpm exec vitest run test/agent/llm-extras.test.ts test/agent/decision-request.test.ts test/agent/decision-llm.test.ts test/agent/llm.test.ts
      EVIDENCE: 2027-01-02, passed. Before the change 4 tests of llm-extras and 3 of decision-request failed; the third of those is a guard, checked by removing the filter.
- [x] The whole server against the fake model server sends merged JSON on agent turns and decision calls, and the model list is as before.
      CHECK: pnpm exec vitest run test/mcp/model-request.test.ts
      EVIDENCE: 2027-01-02, passed. The new test failed before the change.
- [x] The settings are checked as before.
      CHECK: pnpm exec vitest run test/server/config.test.ts
      EVIDENCE: 2027-01-02, passed. The settings code is unchanged.
- [x] ADR 0014 supersedes the top-level merge of ADR 0013, and the README says how fields merge.
      CHECK: test -s .adr/0014-extra-body-fields-merge-into-objects.md && grep -q '0014' .adr/0013-operator-additions-to-model-requests.md && grep -q '{"a":{"b":1,"c":2}}' README.md && ! grep -q 'Fields are replaced, not merged' README.md
      EVIDENCE: 2027-01-02, passed.
- [x] The build, lint, typecheck and the whole unit suite pass.
      CHECK: pnpm build && pnpm lint && pnpm typecheck && pnpm test
      EVIDENCE: 2027-01-02, Windows, Node 24.4.0, pnpm 10.34.10 after install --frozen-lockfile: build, lint, typecheck clean, 1264 tests in 56 files passed.
- [x] The analyzer submodule is untouched.
      CHECK: git diff --quiet origin/main -- nifi-analyzer .gitmodules && git -C nifi-analyzer diff --quiet HEAD
      EVIDENCE: 2027-01-02, passed, submodule at 8cb1bef.
- [x] Review of PR #10: a non-object of `VLLM_EXTRA_BODY` stays in place of a default, also under an object of `MCP_DECISION_REQUEST_BODY`, and when a question is refused.
      CHECK: pnpm exec vitest run test/agent/llm-extras.test.ts
      EVIDENCE: 2027-01-02, 30 tests passed; the 6 new ones failed before the fix. The built server against a fake model server sent `{"thinking":false}` for `null`, `[]`, `"off"`, `false` and `0`. Whole suite: 1270 tests in 56 files passed.
