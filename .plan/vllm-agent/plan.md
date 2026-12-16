# One `nifi` tool, run by a model of our own through vLLM

**Status:** complete

## Goal

Claude (or any MCP client) calls one tool, `nifi`, with the NiFi address, a username, a
password and a `request` in plain words. A model of our own, reached through vLLM
(`VLLM_URL`, `VLLM_TOKEN`, `VLLM_MODEL`), picks the internal tools, runs them, analyses with
nifi-analyzer and SQL where useful, makes the changes that were asked for, checks that they
really happened, and answers in a few sentences. Claude never sees the long tool list, the
SQL or the raw NiFi answers.

**Success signal:** `pnpm typecheck && pnpm test:coverage` is green with at least 90 % for
lines, statements, functions and branches; `pnpm test:e2e` passes against NiFi 1.28, 2.2 and
the 1.28 cluster for every capability below; the image builds and starts without a network.

**Out of scope:** deleting components or parameters, emptying queues, changing cluster
settings, committing local changes to the registry, a web page.

## Decisions

- **No approval page.** The user decided that the server just does it (2026-12-15). The
  human gate is the MCP client's own permission prompt for the `nifi` tool. Supersedes
  ADR-0001; see ADR-0003.
- **`allow_changes` (optional, default false) on the `nifi` tool.** Only when it is true does
  the internal model get the change tools. It is not a permission: it keeps an instruction
  hidden in flow data (a processor comment, a FlowFile attribute) from turning a question into
  a change. `MCP_READ_ONLY=true` removes the change tools altogether.
- **The internal model never sees credentials.** Tools close over a signed-in NiFi client.
  A test checks that the password never appears in anything sent to vLLM.
- **What changed is reported by the server, not by the model.** Every change tool records a
  line in a change log; the server appends that list to the answer, so a model cannot claim a
  change that did not happen, or hide one that did.
- **Changes reuse `src/changes/` planning.** `planSteps` still checks a change against the
  live flow and refuses what cannot work; it is then run at once. `approvals.ts`, keys, the
  sign-in API and the web page are removed.
- **Fake NiFi for new routes lives in this repository.** `test/support/fake-nifi-plus.ts`
  starts nifi-analyzer's fake NiFi plus a front server that answers extra routes and passes
  everything else through. nifi-analyzer is not changed for this work.
- **vLLM is reached through its OpenAI-compatible API** (`POST {VLLM_URL}/chat/completions`
  with `tools`). vLLM must run with `--enable-auto-tool-choice` and a `--tool-call-parser`
  that fits the model. When `VLLM_MODEL` is not set, the first model of `GET /models` is used.

## The `nifi` tool

| Field | Type | Notes |
|---|---|---|
| `nifi` | string, URL | e.g. `https://nifi.work:8443`. `localhost` goes to `LOCALHOST_ADDRESS` as before |
| `user` | string | empty for a NiFi without login |
| `password` | string | empty for a NiFi without login |
| `request` | string, 1–4000 chars | what the user wants, in plain words |
| `allow_changes` | boolean, default false | true only when the user asked to change NiFi |

Answer: the model's final text, then `Changes made in NiFi:` with one line per change from
the change log, or `Nothing was changed in NiFi.` Errors that the caller can fix (wrong
password, unreachable NiFi, vLLM down) come back as `isError` with a plain sentence.

Progress notifications (`Step 3: reading group “Sales”`) are sent when the client gives a
progress token.

## Internal tools

`AgentTool` (in `src/agent/tool.ts`): `name`, `description`, `input` (zod raw shape),
`changesNiFi`, `run(args, context) → Promise<string>`. `ToolContext`: `client`, `owner`,
`jobs`, `schemaDoc`, `changes` (the change log: `record(line)`), `signal`.

| Module | Tools | Phase |
|---|---|---|
| `src/tools/read.ts` | overview, find, show_group, show_component, messages, history, trace, list_services, browse_buckets | 1 (ported) |
| `src/tools/analysis.ts` | analyze (waits for the job), analysis_result, query, query_help | 1 (ported) |
| `src/tools/changes.ts` | set_state, create_group, create_port, import_flow, connect | 1 (ported, run directly) |
| `src/tools/parameters.ts` | list_parameter_contexts, show_parameter_context, set_parameters | 2 |
| `src/tools/processor-settings.ts` | show_processor_settings, update_processor_settings | 2 |
| `src/tools/versions.ts` | list_versioned_groups, show_group_version (state, local changes, available versions), change_group_version | 2 |
| `src/tools/cluster.ts` | show_cluster (nodes, roles, heartbeats, thread pools, system diagnostics), node_status_history, component history per node | 2 |

Phase 2 also hardens start/stop/enable/disable (`src/changes/state.ts`): after sending the
change, read back until NiFi reports the new state; send it again for what did not get there,
up to 3 times; then say exactly which components did not reach it and why (validation errors,
active threads, a service still enabling).

## File map

| Path | Change | Phase | Owner |
|---|---|---|---|
| `src/agent/*` (tool, llm, loop, prompt, change-log, registry) | new | 1 | p1-foundation |
| `src/tools/read.ts`, `analysis.ts`, `changes.ts` | ported from `src/mcp/*-tools.ts` | 1 | p1-foundation |
| `src/tools/{parameters,processor-settings,versions,cluster}.ts` | empty arrays in phase 1, filled in phase 2 | 1 → 2 | p2-* |
| `src/mcp/*` (server, http, stdio, format, context) | rewritten for the `nifi` tool | 1 | p1-foundation |
| `src/config.ts`, `src/server/*` | vLLM settings, `MCP_AUTH_TOKEN`, no keys or sign-in | 1 | p1-foundation |
| `src/changes/approvals.ts`, `src/server/keys.ts`, `src/server/api.ts`, `web/**`, `vite.config.ts`, `vitest.browser.config.ts`, `test/browser/**`, `web/test/**` | removed | 1 | p1-foundation |
| `package.json`, lockfile, `vitest.config.ts` (thresholds 90), `aliases.ts`, `tsconfig*.json`, `Dockerfile`, `.dockerignore`, `docker-compose.yml` | updated | 1 | p1-foundation |
| `test/support/fake-nifi-plus.ts`, `test/support/fake-vllm.ts` | new | 1 | p1-foundation |
| `src/nifi/parameters.ts`, `test/support/fake-parameters.ts`, `test/tools/parameters.test.ts`, `test/nifi/parameters.test.ts` | new | 2 | p2-parameters |
| `src/nifi/processor-config.ts`, `test/support/fake-processor-config.ts`, `test/tools/processor-settings.test.ts`, `test/nifi/processor-config.test.ts` | new | 2 | p2-processor-settings |
| `src/nifi/versions.ts`, `test/support/fake-versions.ts`, `test/tools/versions.test.ts`, `test/nifi/versions.test.ts` | new | 2 | p2-versions |
| `src/nifi/cluster.ts`, `test/support/fake-cluster.ts`, `test/tools/cluster.test.ts`, `test/nifi/cluster.test.ts` | new | 2 | p2-cluster |
| `src/changes/state.ts`, `src/nifi/mutations.ts`, `test/changes/state.test.ts` | verify and retry | 2 | p2-state |
| `test/e2e/*.test.ts` | rewritten: every capability on real NiFi | 3 | p3 |
| `test/models/*` | the model test calls `nifi`; vLLM stand-in through `MODELS_VLLM_URL` | 3 | p3 |
| `.adr/0003-*.md`, `.adr/0004-*.md`, `.adr/0001` status | decisions | 0 | lead (done before dispatch) |
| `README.md`, `nifi-analyzer` pointer | docs, submodule | 3 | p3 |

`src/agent/registry.ts` imports the arrays of all `src/tools/*.ts` modules, so phase 2 never
touches a shared file. A phase 2 worker that needs a shared helper changed asks for it in its
report instead of changing it.

## Test strategy

**Critical path, every merge:** `pnpm typecheck && pnpm test:coverage` (thresholds 90 for all
four numbers, enforced in `vitest.config.ts`).

**Phase 3 gate:** `docker compose -f nifi-analyzer/test/e2e/docker-compose.yml --profile '*' up -d && pnpm test:e2e`.

Unit tests use the fake NiFi (plus front server) and `fake-vllm.ts`, a scripted
OpenAI-compatible server: each test lists the model's turns (tool calls, then a final answer)
and reads back what the server sent it.

| Axis | Cases |
|---|---|
| Absence | no `VLLM_URL` at start; empty user and password (unsecured NiFi); a parameter context, processor property, registry or version that does not exist; a group that is not under version control |
| Malformed | tool call with arguments that are not JSON or fail the schema; unknown tool name; a model answer without content or tool calls; a `nifi` field that is not a URL |
| Boundaries | `AGENT_MAX_STEPS` reached; tool result longer than the cut-off; `request` at 4000 chars |
| Failure | vLLM 500 then 200 (retried), vLLM 401 (not retried, plain error), vLLM down; NiFi refuses the password; NiFi 409 on a stale revision; an update request that fails or never finishes |
| Time | the whole call over `AGENT_TIMEOUT_SECONDS`; the client cancels; a processor that needs two tries to stop |
| Concurrency | two calls for different NiFis at once do not share a client or analyses |
| Safety | password never sent to vLLM; change tools missing unless `allow_changes`; with `MCP_READ_ONLY` never; the change list comes from the log, not the model; sensitive values never printed |
| Versions | NiFi 1.x and 2.x payloads for parameters, versions (string versions, branches) and status history |

Out of scope: a real model in the normal tests (the model test is separate and needs a key).

## Risks and unknowns

- `GET /controller/status/history` (node status history) — confirm on 1.28 and 2.2 in e2e.
- Version change on NiFi 2.x registry clients (string versions, `branch`) — confirm in e2e.
- Small models in vLLM may call tools badly. The loop answers a bad call with an error the
  model can act on, and stops after `AGENT_MAX_STEPS` with what it has.
- Claude's MCP call time-out: an analysis can take minutes. Progress notifications keep the
  call alive in clients that honour them; the README names `MCP_TOOL_TIMEOUT` for Claude Code.

## Amendments
- 2026-12-15 — After the plan review (base: MCP `9309749`, nifi-analyzer `101960d`):
  - p1 also owns `test/support/changes.ts`, `test/support/app.ts`, `test/mcp/**`, `test/server/**`, and excludes `test/e2e/**` and `test/models/**` from `tsconfig.json` until p3 rewrites them, so typecheck is green at every merge.
  - Phase 2 change tools (parameters, processor settings, group versions) do not go through `planSteps`; each calls its own `src/nifi/<feature>.ts`. p1 moves the revision helpers out of `mutations.ts` into `src/nifi/revision.ts` (p1-owned) and updates the header of `mutations.ts`. ADR-0003 was written before dispatch, not in p3.
  - p1 provides `startFakeNiFiPlus(resources, { routes })` with an exported `ExtraRoute` type, and `test/support/tool-context.ts` (`toolContextFor`, `runTool`). Phase 2 adds `test/support/fake-<feature>.ts` route sets and never edits either file.
  - Each phase 2 brief names every tool, the change-log line each change tool records, and its behaviour for running processors, local version changes, new and sensitive parameters. Component history per node is `nifi_component_history_by_node` in `src/tools/cluster.ts`.
  - The e2e compose has only nifi-registry 1.28, so NiFi 2's string versions and branches are covered by unit tests only.
- 2026-12-16 — Phase 1 done (`3231e1b`). Tool names have no `nifi_` prefix (`show_group`, `set_parameters`, `component_history_by_node`); only the MCP tool is called `nifi`. Formatting helpers live in `src/tools/format.ts`.
- 2026-12-16 — Phase 2 (cluster, parameters, state, versions, processor settings) and phase 3 (docs, e2e, review fixes) merged. The NiFi 1 runtime manifest is read once per sign-in, not once per processor.
- 2026-12-16 — The code review found that an instruction hidden in flow data could still steer a change when `allow_changes` is on. Added a check in code (`src/agent/scope.ts`, `MCP_CHANGE_SCOPE`, default `named`): a change runs only when the request names its target, or a non-root group that contains it. Something new at the top level may be named by its own name, and an imported flow by the flow's name; deeper down, the group it goes into must be named. Recorded in ADR-0003.
- 2026-12-16 — Not covered here: a real model behind vLLM. `pnpm test:models` runs one when `MODELS_VLLM_URL`, `MODELS_VLLM_TOKEN` and `MODELS_VLLM_MODEL` are set.
