# NiFi MCP

Lets Claude and other AI clients work with your Apache NiFi in plain words: find out why a flow is slow, follow a FlowFile, start and stop things, change parameters, processor settings and versions.

The AI client sees one tool, `nifi`. It sends the address of NiFi, a login and a request in plain words. A model of your own, served by [vLLM](https://docs.vllm.ai), does the work inside the server: it picks among about thirty NiFi tools, runs analyses and SQL, makes the changes that were asked for, and answers in a few sentences. The AI client never sees the tool list, the SQL or the raw answers of NiFi, so it spends few tokens.

Works with NiFi 1.x and 2.x, on one server or a cluster, and needs no internet access.

> **You:** Why is the Deliver group slow, and can you fix it?
>
> **Claude** calls `nifi` with *“Why is the group Deliver slow?”*, and gets back:
>
> “Slow enrich” in Deliver is the bottleneck. The queue “to enrich” in front of it is full, 50 of 50 FlowFiles, and that holds up everything before it. It runs one task at a time.
>
> Nothing was changed in NiFi.
>
> **Claude:** “Slow enrich” is the bottleneck: it runs one task at a time. Shall I give it four?

It is built on [NiFi Analyzer](https://github.com/MatanelGordon/nifi-analyzer), which is included as a git submodule and does the analyzing.

## What it can do

| Read | Change, only with `allow_changes` |
|---|---|
| Find components by name, type, comment or property value | Start, stop, enable and disable processors, ports, process groups and controller services |
| Read settings, state, errors, queues, throughput and history | Create process groups and ports |
| Follow FlowFiles through the flow (provenance) | Connect processors, ports, funnels and process groups |
| Analyze a flow: what is slow, full, failing or invalid, and query the result with SQL | Import a flow from a NiFi Registry bucket |
| Cluster nodes, their heartbeats and history, and how the work is spread over them | Set parameters: change a value, or add a parameter |
| Parameter contexts, processor settings, versioned groups and their local changes | Change processor settings: properties, scheduling, concurrent tasks, comments and more |
| Registries, buckets, flows and versions | Change a versioned process group to another version |

It cannot delete components or parameters, empty queues, change cluster settings, add processors, or commit local changes to a registry. Asked for one of these, it says so.

Components go by name or path, such as `Deliver / Slow enrich`. Nobody has to look up ids or revisions. When a name fits several components, the model names them and asks which one is meant. Every change is checked against the live flow first. A start, stop, enable or disable is read back until NiFi reports it, and asked for again when it did not take, three times at most.

## Start

### 1. Run vLLM

The model needs to call tools on its own. Start vLLM with `--enable-auto-tool-choice`, the `--tool-call-parser` that fits the model, and enough context: 32k tokens at least, because NiFi answers are long.

```bash
vllm serve Qwen/Qwen3-32B --enable-auto-tool-choice --tool-call-parser hermes --max-model-len 32768 --api-key "$VLLM_TOKEN"
```

Choose a model that is good at tool calling. A weak model calls tools badly, and gives weak answers. The parser for each model family is in the vLLM documentation under *Tool Calling*: `hermes` for Qwen, `llama3_json` for Llama 3, `mistral` for Mistral.

### 2. Run the server

```bash
git clone --recurse-submodules https://github.com/MatanelGordon/Apache-Nifi-MCP.git
cd Apache-Nifi-MCP
```

Put the settings for vLLM into a file called `.env` next to `docker-compose.yml`:

```bash
VLLM_URL=http://host.docker.internal:8000/v1   # vLLM on this computer. The default, so it can be left out
VLLM_TOKEN=the --api-key of vLLM                # if it has one
VLLM_MODEL=Qwen/Qwen3-32B                       # the first model vLLM serves, when left out
```

Then:

```bash
docker compose up -d
```

The server listens on <http://localhost:3001/mcp>, for this computer only. Already cloned without the submodule? Run `git submodule update --init`.

When vLLM runs elsewhere, `VLLM_URL` is its address, such as `http://gpu-server:8000/v1`. It ends in `/v1`.

### 3. Connect your AI client

For Claude Code:

```bash
claude mcp add --transport http nifi http://localhost:3001/mcp
```

With `MCP_AUTH_TOKEN` set, add the token:

```bash
claude mcp add --transport http nifi http://localhost:3001/mcp --header "Authorization: Bearer YOUR_TOKEN"
```

An analysis of a large flow can take minutes. If Claude Code gives up on a call too early, raise its time-out for MCP tools, in milliseconds, above `AGENT_TIMEOUT_SECONDS`:

```bash
MCP_TOOL_TIMEOUT=660000 claude
```

For a client that can only start programs (stdio), the container has the same server as a program. It uses the settings of the container:

```bash
claude mcp add nifi -- docker exec -i nifi-mcp nifi-mcp
```

Then ask something, with the address and login of NiFi: “Why is my flow slow? NiFi is at https://nifi.example.com:8443, user alice, password …”.

When NiFi runs on the same computer, its address is `https://localhost:8443`, as in the browser. Docker Compose takes care that `localhost` is your computer and not the container.

## The `nifi` tool

Use the field names below exactly. The server rejects unknown fields so that a misspelled `dry_run` cannot trigger an immediate change.

| Field | Type | Meaning |
|---|---|---|
| `nifi` | URL | Address of NiFi as in the browser, such as `https://nifi.example.com:8443/nifi`. `localhost` leads to `LOCALHOST_ADDRESS` |
| `user` | text | NiFi username. Empty for a NiFi without login |
| `password` | text | Password of that user. Empty for a NiFi without login |
| `request` | text, 1 to 4000 characters | What the user wants, in plain words |
| `allow_changes` | true or false, default false | True only when the user asked to change NiFi |
| `dry_run` | true or false, default false | With `allow_changes`, check the steps and return a plan without changing NiFi |
| `confirm_plan_id` | text, optional | Run the steps of a dry run once, with `allow_changes` and the same address, username and request |

```json
{
  "nifi": "https://nifi.example.com:8443/nifi",
  "user": "alice",
  "password": "…",
  "request": "Stop everything in the group Deliver.",
  "allow_changes": true
}
```

The answer is the text of the model, and then the list of changes, written by the server from its own log and not by the model:

```text
All three processors in Deliver are stopped now.

Changes made in NiFi:
- Stopped 3 components in process group “Deliver” in NiFi Flow
```

Without changes, the last line is `Nothing was changed in NiFi.` A change that failed halfway is listed too, starting with `Failed:`, because it may have changed something. Problems the user can fix, such as a wrong password, a NiFi that cannot be reached or a vLLM that is down, come back as an error with a plain sentence.

When the client asks for progress, the server reports each step, such as `Step 3: show_group`, and says when it shortens the history. Clients that honour progress keep the call alive meanwhile.

### Long requests

Before each call to the model, the server checks how much room the messages take. It always keeps the instructions and the original request. Before starting, it checks that these fit together with the instruction to give a final answer. If they do not, it asks you to shorten the request or raise `AGENT_CONTEXT_TOKENS` before it runs any tools.

When the history grows too long, it replaces long older results, oldest first, with a line naming the tool and how many characters it left out. Short results stay intact. The notice distinguishes a failed read from one the model can repeat for details. For a change, the notice says whether the server recorded it and warns the model against repeating a recorded change. The server keeps the latest step in full when it can, cutting the longest result first if it must. While tools are available, the model gets at least the first 2,000 characters of each result in the latest step, or the whole result if shorter.

If even that takes too much room, the server asks for a final answer without tools. It removes empty replies and retry prompts, then leaves out whole steps, oldest first, before cutting the latest results further. It tells the model how many steps are missing and when no results fit.

The model is asked to say what it could find out and what is left undone. Its answer can be incomplete if it sees only part of a result or no results at all. The server still adds the full list of changes. Ask for less at a time, or raise `AGENT_CONTEXT_TOKENS` if the model has room.

Lists of ids and names in different scripts can take more tokens than the estimate. If the model server refuses a question because the context is too long, the agent can try once more without tools. It aims for half the estimated size of the refused messages, keeping the instructions, request and final question. If the request still fails, ask for less at a time or increase the model's context length.

### Review the steps before a change

Ask your AI client for a dry run. For example, send this call to `nifi`.

```json
{
  "nifi": "https://nifi.example.com:8443/nifi",
  "user": "alice",
  "password": "…",
  "request": "Stop Slow enrich.",
  "allow_changes": true,
  "dry_run": true
}
```

The model looks up the flow and calls the tools as usual. The server checks each change against live NiFi and shows what it would do. The preview shows non-sensitive parameter values, new descriptions, processor properties and comments in full. Keep secrets out of those fields. Values marked sensitive are hidden.

```text
Planned changes in NiFi:
1. Stop processor “Slow enrich” in NiFi Flow / Deliver

plan_id: 06908b3d-35ce-4b9d-9601-e44ac3c6209c
Show these steps to the user. Only after approval, repeat the call with confirm_plan_id set to this id and dry_run omitted.

Nothing was changed in NiFi.
```

Check the steps. To run them, repeat the call with `"dry_run": true` replaced by `"confirm_plan_id": "06908b3d-35ce-4b9d-9601-e44ac3c6209c"`, using the id from your answer. Keep `allow_changes` true. Use the same NiFi address, username and request text. The password can change.

The server runs the recorded calls in order without asking the model again. It checks each step again, including what the request names. If a check fails or the planned change differs, it stops there. Earlier changes stay in NiFi. Check the change log before making a new plan.

Each step must work on the flow as it is now. For example, first plan and confirm creating a group, then plan adding a port to it. Plan a group action or version update separately from changes inside that group. NiFi may restart components when a parameter changes, so plan changes to those components separately too.

If any change fails its live check during the dry run, even the first, the server stops and gives no id. The model can correct an invalid action or port direction for the same target. An unresolved mistake leaves no plan. Repeated identical calls count once. Settings already in place need no confirmation.

The server uses the supplied login or its cached connection. A failed sign-in leaves the plan available. Once signed in, the server takes the plan before checking the first step. It cannot be used again, even if execution fails. It expires after 15 minutes by default.

Both calls must reach the same server process. It keeps plans in memory and loses them on restart. By default you can keep 20 plans per NiFi address and username. At your limit, a new dry run removes your oldest plan first. If the process still holds 100 plans, it removes the oldest across all users. The stored arguments can include sensitive values supplied for parameters and processor settings. The plan does not keep the NiFi login password.

## Who decides about changes

**Your AI client's permission prompt is the human check** ([ADR-0003](.adr/0003-changes-run-without-a-separate-approval.md)). By default a call with `allow_changes=true` makes changes at once. Set `MCP_REQUIRE_PLAN=true` to require [a dry run and confirmation](#review-the-steps-before-a-change) for every change ([ADR-0006](.adr/0006-plan-confirm.md)). Check the request and `allow_changes` in the prompt. For a confirmation, match `confirm_plan_id` to the plan you reviewed. The AI client can supply that id itself.

If you allow the tool permanently (in Claude Code: “Yes, and don't ask again”, or `mcp__nifi__nifi` in the allowed tools), every change runs without asking you.

`allow_changes` is not a permission, because the AI client sets it itself. Only with it does the model inside the server get the change tools. That keeps an instruction hidden in flow data, such as a processor comment or a FlowFile attribute, from turning a question into a change. It does not protect against an AI client that sets `allow_changes` on its own.

Even with `allow_changes`, the model changes only what the request names. Before each change the server checks, in code, that the request mentions the component by its name or id, or a process group that contains it. A parameter counts when the request names it or its context. To act on the whole flow, the request says `root`, `whole flow`, `entire flow` or `everything`. Something new at the top level, such as “create a group Archive”, may be named by its own name, and a flow imported there from the registry by the name of the flow. Anything else is refused, and the model says in its answer what else would need changing. So an instruction hidden in flow data cannot change a component the request did not mention. `MCP_CHANGE_SCOPE=any` switches this check off.

To make sure nothing is ever changed, set `MCP_READ_ONLY=true`. Then the model never gets the change tools, and the server refuses dry runs and confirmations too.

NiFi's own permissions apply as well: the server acts as the user of the call.

## Passwords

The NiFi password travels in every call from the AI client, so the client and its conversation see it. Use a NiFi user with only the permissions it needs.

The password is never sent to the model in vLLM. The server signs in to NiFi itself, and the tools of the model use that signed-in client. The server keeps the login in memory only, for 15 minutes after its last use, so that calls in a row do not sign in every time.

After NiFi refuses a username and password, the server does not try the same pair again for 10 minutes, so that a company directory does not lock the account. A corrected password works at once.

## Settings

All are environment variables. Only `VLLM_URL` is required, and Docker Compose sets it for a vLLM on the same computer. With Docker Compose, put them into a file called `.env` next to `docker-compose.yml`. Empty means the default.

| Variable | Default | Meaning |
|---|---|---|
| `VLLM_URL` | `http://host.docker.internal:8000/v1` with Docker Compose. Required otherwise | The OpenAI-compatible API of vLLM, ending in `/v1`. `http://` or `https://`, without a login in it |
| `VLLM_TOKEN` | | The `--api-key` of vLLM, sent as `Authorization: Bearer` |
| `VLLM_MODEL` | The first model vLLM serves | The model to use |
| `AGENT_MAX_STEPS` | `30` | Rounds of tool calls for one request, 1 to 200. Then the server asks for a [final answer](#long-requests) with what is known and what is left undone |
| `AGENT_CONTEXT_TOKENS` | `16384` | Budget for the [messages sent to the model](#long-requests), in tokens. A whole number of at least 4096. The limit applies even when unset. Raise it for a larger model context. The server estimates one token per two UTF-8 bytes. Leave room below `--max-model-len` for the tool descriptions, the answer and errors in the estimate |
| `AGENT_TIMEOUT_SECONDS` | `600` | The longest time one call may take, up to 86400. Then it stops and says so |
| `MCP_AUTH_TOKEN` | | A token of at least 16 characters. AI clients then send `Authorization: Bearer <token>` with every request. Only over HTTP |
| `MCP_READ_ONLY` | `false` | `true`: the model can never change NiFi, whatever the AI client asks |
| `MCP_REQUIRE_PLAN` | `false` | `true` requires a dry run and confirmation for changes. `MCP_READ_ONLY` always wins |
| `MCP_PLAN_TTL_MINUTES` | `15` | How long a plan can be confirmed, in whole minutes from 1 to 1440 |
| `MCP_PLANS_PER_USER` | `20` | Pending plans per NiFi address and username, a whole number from 1 to 100. Each process keeps at most 100 plans in total |
| `MCP_CHANGE_SCOPE` | `named` | `named`: a change may touch only what the request names (see [Who decides about changes](#who-decides-about-changes)). `any`: no such check |
| `NIFI_MCP_PORT` | `3001` | With Docker Compose: the port on this computer |
| `PORT`, `HOST` | `3001`, `127.0.0.1` | Without Docker: where the server listens. The image listens on `0.0.0.0` inside its container |
| `NIFI_VERIFY_TLS` | `false`, or `true` with `NIFI_CA_FILE` | Check the certificate of NiFi |
| `NIFI_CA_FILE` | | Certificate file of your own authority. Switches the check on. With Docker Compose, also remove the `#` in front of `./certs:/certs:ro`, put the file into the folder `certs`, and use `/certs/your-file.pem` |
| `LOCALHOST_ADDRESS` | `host.docker.internal` with Docker Compose | Where `localhost` in the address of NiFi leads |
| `DATA_DIR` | `./data` | Without Docker: where analyses are kept. The stdio program outside Docker uses `nifi-mcp` in the temporary folder of the system |
| `ANALYSIS_TTL_HOURS` | `24` | Analyses are deleted this long after they finish |
| `MAX_PARALLEL_ANALYSES` | `2` | More wait their turn |
| `TRUST_PROXY` | `false` | Set to `true` behind a proxy, so that the server believes its `X-Forwarded-For` and `X-Forwarded-Proto` |

Settings that are on or off take `true`, `false`, `1`, `0`, `yes`, `no`, `on` or `off`. A wrong value stops the server at start, with a message that names it. `MCP_TOKEN` of earlier versions is refused: set `MCP_AUTH_TOKEN` instead.

The server itself speaks plain HTTP. If others reach it over a network, publish the port to them, put it behind a proxy with HTTPS, set `MCP_AUTH_TOKEN` and `TRUST_PROXY=true`, because every call carries a NiFi password. The endpoint refuses requests from browsers. When the server listens on an address other than `localhost`, `127.0.0.1` or `::1` without `MCP_AUTH_TOKEN`, it prints a warning at start. Inside Docker it always listens on `0.0.0.0`, so the warning appears there too; with `docker-compose.yml` as it is, the port is published on `127.0.0.1` only, and nobody else can reach it.

## The tools of the model

The AI client never sees these. The model in vLLM uses them. Without `allow_changes`, and always with `MCP_READ_ONLY=true`, it does not get the tools that change NiFi.

| Tool | What it does |
|---|---|
| `overview` | Version, cluster, overall state and the top of the flow |
| `find` | Finds components by name, id, type, comment or property value |
| `show_group`, `show_component` | What is in a group; the settings, state and messages of one component or connection |
| `messages`, `history` | Errors and warnings of the last five minutes; throughput of a processor over time |
| `trace` | Provenance events: what happened to FlowFiles |
| `list_services`, `browse_buckets` | Controller services; registries, buckets and flows |
| `analyze`, `analysis_result` | Runs NiFi Analyzer on a group, and returns its findings |
| `query`, `query_help` | SQL on the result of an analysis, and its tables |
| `show_cluster`, `node_status_history`, `component_history_by_node` | Nodes and their state; memory, load and threads of each node over time; how the work of a component is spread over the nodes |
| `list_parameter_contexts`, `show_parameter_context` | Parameter contexts, their parameters and who uses them. Secret values are never shown |
| `show_processor_settings` | Every setting and property of one processor, with defaults and allowed values |
| `list_versioned_groups`, `show_group_version` | Groups under version control, their state, local changes and versions |
| `set_state` | Changes NiFi: start, stop, enable or disable a component or everything in a group |
| `create_group`, `create_port`, `connect`, `import_flow` | Changes NiFi: new groups and ports, connections, a flow from a registry |
| `set_parameters` | Changes NiFi: parameter values. NiFi stops and restarts what uses them by itself |
| `update_processor_settings` | Changes NiFi: settings of one processor. A running processor is stopped, changed and started again |
| `change_group_version` | Changes NiFi: a versioned group to another version. A group with local changes is refused |

## On a network without internet

Build the image once on a computer that is online, and carry the file over.

```bash
scripts/export-image.sh                 # for Intel and AMD servers
scripts/export-image.sh linux/arm64     # for ARM servers
```

Then, on the other side, with the file, `docker-compose.yml` and `.env` next to each other:

```bash
docker load -i nifi-mcp-2.0.0-amd64.tar.gz
docker compose up -d --no-build
```

vLLM and its model have to be there as well. The server talks to your NiFi and to vLLM, and to nothing else.

## When something does not work

| You see | Reason |
|---|---|
| “refused the connection” | Wrong port. Or the container was started without Docker Compose, where `localhost` is the container itself: set `LOCALHOST_ADDRESS` |
| “refuses requests addressed to” | NiFi only answers to names it knows. Use the name you use in the browser, or add this one to `nifi.web.proxy.host` in `nifi.properties` |
| “did not accept this username and password” | Use the login of NiFi's own sign-in page. Certificates and single sign-on are not supported |
| “Could not reach the model server” | vLLM is not running, or `VLLM_URL` is wrong. From inside the container, `localhost` is the container: use `host.docker.internal` or the name of the vLLM server |
| “The model server … has no /chat/completions (HTTP 404)” | `VLLM_URL` has to end in `/v1` |
| “The model server … refused access (HTTP 401)” | `VLLM_TOKEN` is missing or is not the `--api-key` of vLLM |
| “The model server … refused the request (HTTP 400)” about tool choice | Start vLLM with `--enable-auto-tool-choice` and a `--tool-call-parser` |
| “took longer than … and was stopped” | Ask for less at a time, or raise `AGENT_TIMEOUT_SECONDS` |
| “Send the token of MCP_AUTH_TOKEN” | The AI client has to send `Authorization: Bearer <token>` |
| Answers that miss the point, or tools called wrongly | The model is too weak for tool calling, or its context too short. Try a larger model, or more `--max-model-len`. If older details are missing and the model has room, raise `AGENT_CONTEXT_TOKENS` too |

## Development

Needs Node.js 22.12 or newer, and pnpm 10.

```bash
git submodule update --init
pnpm install
VLLM_URL=http://localhost:8000/v1 pnpm dev   # server on 3001, restarts on changes
pnpm typecheck
pnpm build                                   # then: VLLM_URL=… pnpm start
```

### Code style and git hooks

```bash
pnpm lint        # Check TypeScript and JavaScript for style and correctness
pnpm lint:fix    # Apply safe fixes, then report any remaining errors
pnpm typecheck
pnpm hooks:check # Validate the hook configuration
```

Oxlint checks the server, scripts, root config and all test files, including the
end-to-end and live-model tests. It uses type information, and Stylistic rules
keep tabs, single quotes, a blank line before returns (except at the beginning
of a block), around block-like statements and after variable declarations.
Blocks have no extra padding at their edges. Keep ESM relative imports ending in
`.js`. Generated files and the `nifi-analyzer` submodule are excluded.

After initializing the submodule, run `pnpm install` in a fresh clone or worktree
to install dependencies and the Git hooks. You can reinstall the hooks with
`pnpm hooks:install`. On Windows use Git for Windows with Node.js and pnpm on your
PATH. Installation is skipped in CI, production and non-Git directories,
including the Docker build.

- **Pre-commit** applies safe lint fixes to staged JavaScript and TypeScript
  files and stages the fixed content. It then runs the project typecheck.
  Remaining lint or type errors block the commit. Code deletions and renames also
  trigger the typecheck. Markdown-only commits skip both checks.
- **Pre-push** runs `pnpm test` and blocks the push if the unit suite fails.
  The end-to-end and live-model suites are separate, as described below.

For partially staged files, Lefthook temporarily hides unstaged hunks and
reapplies them after fixes. Review your working-tree diff when fixes touch the
same area as an unstaged edit.

To bypass a hook for an exceptional case, use `git commit --no-verify` or
`git push --no-verify`. Local hooks can be bypassed, so the same lint, typecheck
and unit-test checks should also run in CI.

When rebasing work that predates the linting change, resolve the conflicts and
rerun `pnpm lint:fix` to apply the repository's current safe fixes. Address any
remaining errors before committing.

See [the linting and git hooks decision](.adr/0010-linting-and-git-hooks.md) for
the rule book, exceptions and choice of tools.

### Tests

```bash
pnpm test            # unit and integration tests, with a simulated NiFi and a scripted model
pnpm test:coverage   # the same, and fails below 90 % of lines, statements, functions or branches
```

The end-to-end tests run every capability against NiFi 1.28, NiFi 2.2 and a two-node cluster in containers:

```bash
docker compose -f nifi-analyzer/test/e2e/docker-compose.yml --profile '*' up -d
pnpm test:e2e
docker compose -f nifi-analyzer/test/e2e/docker-compose.yml --profile '*' down -v
```

Whether a real model does the right thing is tested separately, against the same containers. The test plays the AI client: it calls `nifi` with plain requests, such as “why is my flow slow?”, a question for SQL, stopping a processor with and without `allow_changes`, setting a parameter, changing a processor property and the version of a group, and a processor comment with an instruction that must not be followed. Then it looks at NiFi itself.

The model is any OpenAI-compatible API that can call tools: your vLLM, or [OpenRouter](https://openrouter.ai) as a stand-in.

```bash
docker compose -f nifi-analyzer/test/e2e/docker-compose.yml --profile v2 up -d

export MODELS_VLLM_URL=http://localhost:8000/v1     # your vLLM
pnpm test:models

export MODELS_VLLM_URL=https://openrouter.ai/api/v1 # or OpenRouter
export MODELS_VLLM_TOKEN=...                        # never in a file of this repository
export MODELS_VLLM_MODEL=qwen/qwen4-35b-a3b
pnpm test:models
```

Without `MODELS_VLLM_URL` it is skipped, and `pnpm test` never runs it. `MODELS_VLLM_MODEL` is the first model of the endpoint when left out, and required for OpenRouter. `MODELS_NIFI` is `v1`, `v2` (the default) or `cluster`. Everything NiFi answers is sent to the endpoint, so the test only uses the made-up data of the containers.

With OpenRouter it costs money. It stops when the key has spent `MODELS_BUDGET` dollars in total (`0.5`), and prints what the run cost. An endpoint that reports no cost, such as vLLM, gets the token counts instead. Every call is kept in `data/models`. Read them too: a model can pass every check and still explain something badly.

### A newer NiFi Analyzer

```bash
git submodule update --remote nifi-analyzer
pnpm install && pnpm test && git commit -am "chore: update NiFi Analyzer"
```

| Folder | What is in it |
|---|---|
| `src/mcp` | The `nifi` tool, and the endpoints AI clients connect to: HTTP and stdio |
| `src/agent` | The model: the vLLM client, the loop of tool calls, its instructions and the change log |
| `src/tools` | The tools of the model |
| `src/changes` | Checks start, stop, create, import and connect against the live flow, and carries them out. A start or stop is read back until NiFi reports it |
| `src/nifi` | What only this server needs from NiFi. Every change to NiFi starts here |
| `src/server` | The web server |
| `nifi-analyzer` | NiFi Analyzer: NiFi client, analyses, sign-in |
| `test/models` | The test with a real model |
| `.adr` | Decisions, and why they were made |

## License

ISC
