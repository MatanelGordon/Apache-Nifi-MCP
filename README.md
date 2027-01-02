# NiFi MCP

Lets Claude and other AI clients work with your Apache NiFi in plain words: find out why a flow is slow, follow a FlowFile, start and stop things, build a flow, change parameters, processor settings and versions.

The AI client sees one tool, `nifi`. It sends a request in plain words and either a [profile name](#named-nifi-profiles) or the address and login of NiFi. A model of your own, served by [vLLM](https://docs.vllm.ai), does the work inside the server: it picks among about thirty NiFi tools, runs analyses and SQL, makes the changes that were asked for, and answers in a few sentences. The AI client never sees the tool list, the SQL or the raw answers of NiFi, so it spends few tokens.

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
| Types of processors and controller services this NiFi can create | Create processors and controller services, with their properties |
| Where everything is on the canvas | Move components, and bend or straighten connections |

It cannot delete components or parameters, empty queues, change cluster settings, or commit local changes to a registry. Asked for one of these, it says so.

Components go by name or path, such as `Deliver / Slow enrich`. Nobody has to look up ids or revisions. When a name fits several components, the model names them and asks which one is meant. Every change is checked against the live flow first. A start, stop, enable or disable is read back until NiFi reports it, and asked for again when it did not take, three times at most. After the start of a group, the answer also names what did not start because it is invalid or disabled.

A new processor is stopped and a new controller service disabled. The answer says what each still needs, such as a missing property or a relationship that leads nowhere. Without a position, a processor goes to the next free spot of its group, so that nothing overlaps. When a type is installed in several versions, the model lists them and asks. A name that is taken in the group is refused.

Up to 100 components can be moved in one call, also while they run. The answer lists the old and the new place of each, and what could not be moved and why. There is no undo: to go back, ask for the old places. NiFi counts a move in a versioned group as a local change.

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

With a [profile](#named-nifi-profiles) called `prod`, ask “Why is my flow slow on prod?” Without profiles, the AI client needs the address and login of NiFi for every call.

When NiFi runs on the same computer, its address is `https://localhost:8443`, as in the browser. Docker Compose takes care that `localhost` is your computer and not the container.

## The `nifi` tool

Use the field names below exactly. The server rejects unknown fields so that a misspelled `dry_run` cannot trigger an immediate change.

| Field | Type | Meaning |
|---|---|---|
| `profile` | text | Name from the tool description. With a profile, leave out `nifi`, `user` and `password`, even when empty |
| `nifi` | URL | Address of NiFi as in the browser, such as `https://nifi.example.com:8443/nifi`. `localhost` leads to `LOCALHOST_ADDRESS` |
| `user` | text | NiFi username. Empty for a NiFi without login |
| `password` | text | Password of that user. Empty for a NiFi without login |
| `request` | text, 1 to 4000 characters | What the user wants, in plain words |
| `allow_changes` | true or false, default false | True only when the user asked to change NiFi |
| `dry_run` | true or false, default false | With `allow_changes`, check the steps and return a plan without changing NiFi |
| `confirm_plan_id` | text, optional | Run the steps of a dry run once, with `allow_changes` and the same address, username and request |

With a profile, the client can ask a question in two fields.

```json
{ "profile": "prod", "request": "Why is the group Deliver slow?" }
```

Without a profile, give the address and login directly.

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

Even with `allow_changes`, the model changes only what the request names. Before each change the server checks, in code, that the request mentions the component by its name or id, or a process group that contains it. A parameter counts when the request names it or its context. To act on the whole flow, the request says `root`, `whole flow`, `entire flow` or `everything`. Something new at the top level, such as “create a group Archive”, may be named by its own name, and a flow imported there from the registry by the name of the flow. A new processor or controller service needs more, because it can do anything NiFi can: the request names the group it goes into, or says `root`, `canvas`, `top level` or the name of the root group. To move components, the request names each of them or their group, and with more than 10 in one call always the group. Anything else is refused, and the model says in its answer what else would need changing. So an instruction hidden in flow data cannot change a component the request did not mention. `MCP_CHANGE_SCOPE=any` switches this check off.

`MCP_DECISION_LAYER=on` adds a second look at what a change means ([ADR-0008](.adr/0008-decision-layer.md)). The check of names above cannot tell a stop from a start, or notice a value nobody asked for. With the decision layer on, the server asks the model one short question before each important change: is this call what the request asks, or one step of it, and does it change nothing else? It sees only the request, the call and the names of what it would affect, never text read from the flow. Only after a Y does the change run. The checked tools are `set_state`, `update_processor_settings`, `set_parameters`, `change_group_version`, `connect` and `import_flow`.

After an N the change is not made, and the model may propose another one, which is checked as well. When three of its steps had a refused change (`MCP_DECISION_MAX_ROUNDS`), the call ends with an error that says what was refused. The list of changes still names everything that was changed before. When the model gives no usable Y or N, even with more room to answer, the change is not made either and the call ends with an error. The model decides about its own calls, so it can be wrong in both directions: [measure it](#the-decision-layer) with your model before you rely on it.

To make sure nothing is ever changed, set `MCP_READ_ONLY=true`. Then the model never gets the change tools, and the server refuses dry runs and confirmations too.

NiFi's own permissions apply as well. The server acts as the NiFi user of the profile or the login sent with the call.

## Passwords

With a profile, the NiFi password stays on the server side. Give the AI client only the profile name. With an explicit login, the password travels in every call, so the calling model, the conversation and the client's logs can see it.

Use a unique password of at least 12 characters for each profile. The server masks every occurrence in tool results, progress, answers and errors. A short or common password could also rewrite ordinary NiFi data. Even a long password that matches a component name or id can leave the model looking for `***`.

In both cases the server signs in to NiFi itself. The server never sends the login to the model in vLLM. Its tools use the signed-in client, which the server keeps in memory for 15 minutes after its last use. A profile's password stays in memory until the server stops.

After NiFi rejects the credentials when a connection opens, the server caches the refusal for 10 minutes to reduce the risk of an account lockout. This applies to the same address, username and password in one server process. Analysis workers sign in separately. A corrected password works at once for an explicit login. For a profile, restart the server with the new password.

## Named NiFi profiles

Set `NIFI_PROFILES_FILE` to the path of a JSON file on the server. For example, save this as `profiles.json` to make two logins available.

```json
{
  "profiles": {
    "prod": {
      "url": "https://nifi.example.com:8443/nifi",
      "username": "flow-reader",
      "passwordFile": "/run/secrets/nifi_prod_password",
      "label": "Production orders"
    },
    "test": {
      "url": "https://test.example.com:8443/nifi",
      "username": "tester",
      "passwordEnv": "NIFI_TEST_PASSWORD"
    }
  }
}
```

Use HTTPS and set `NIFI_VERIFY_TLS=true` to check the identity of the NiFi server. HTTP sends passwords in clear text. By default, HTTPS skips certificate checks unless you set `NIFI_CA_FILE`. For a private certificate authority, mount its certificate and set `NIFI_CA_FILE` as described in [Settings](#settings).

Give each profile a unique name and list each field only once. Give each profile exactly one of `password` (the password itself), `passwordEnv` (the name of an environment variable) and `passwordFile` (a file containing only the password). A profile with two of them is refused; none takes priority. Use a single line of 12 to 5000 characters with at least one non-whitespace character. The server ignores one final LF or CRLF in a file and keeps spaces at both ends of a password. A login in the URL is refused. The server reads the profiles and passwords at startup and stops if a file cannot be read or a password is missing or invalid. Restart after changing them.

The tool description lists profile names and optional labels. Use 1 to 64 characters for a name. Start with an ASCII letter or digit. The rest can also include dots, dashes and underscores. Keep each label to one line of up to 100 visible characters. Keep secrets out of both. The NiFi address stays visible at runtime. The tool description omits it, but `overview` reports it, the model can include it in answers and connection errors can name the host. Progress and answers start with the profile name, such as `Profile prod: Step 1: overview`. Only the words of the request count when checking which components may be changed.

**Anyone who can call this server can use every profile** ([ADR-0007](.adr/0007-named-nifi-profiles.md)). Give each NiFi user only the permissions it needs. With profiles configured, the HTTP server requires `MCP_AUTH_TOKEN` at startup, even on localhost. Stdio needs no token.

The HTTP server lists the profile names at startup. To let it start without a token, set `MCP_ALLOW_PROFILES_WITHOUT_TOKEN=true`. The server then warns that anyone who can reach the port can use every saved login, including other users on the same computer.

Set `MCP_REQUIRE_PROFILES=true` to accept only profiles. This removes the address and login fields from the tool and refuses calls that send them. Otherwise explicit logins still work. With profiles configured, the tool refuses unknown fields even for an explicit login. Without profiles, the tool has its original five fields.

### A password written in the profile

A profile can hold its password directly. It then needs no environment variable and no second file.

```json
{
  "profiles": {
    "dev": {
      "url": "https://nifi-dev.example.com:8443",
      "username": "operator",
      "password": "replace-with-the-password"
    }
  }
}
```

**This makes the whole profiles file a secret.** It is the convenient choice and the weaker one: whoever can read or copy the file, including a backup of it, has the login. Keep the file outside any git repository, such as outside your clone of this one (the `.gitignore` here covers only the name `profiles.json`). Mount it read-only, and never put it into an image, a ticket or a chat. Prefer `passwordFile` or `passwordEnv` when the profiles file is shared or kept in version control ([ADR-0015](.adr/0015-a-password-written-in-the-profile.md)).

Let only its owner and the server read it:

- **Linux.** The server in the container runs as `node` (user id 1000), so run `sudo chown 1000 profiles.json && sudo chmod 600 profiles.json`. If your own user id is not 1000, you then need `sudo` to read or change the file too. Rootless Docker and `userns-remap` give the container's users other ids on the host, so 1000 is not the right owner there.
- **Windows with Docker Desktop.** Inside the container the mounted file appears as owned by `root` and open to everyone, so `chmod` there protects nothing. The Windows permissions of the file on the host are what count. In PowerShell, `icacls profiles.json /inheritance:r /grant:r "${env:USERDOMAIN}\${env:USERNAME}:(M)"` leaves access to your own account. Administrators of the computer can still take it.

### Docker Compose with a secret

For the file above, put the production password in a file outside the repository. In the examples below, replace `/path/outside/the/repository/profiles.json` with the place where you saved the profiles file. Set `NIFI_PROD_PASSWORD_FILE` to the path of the password file on the host and `NIFI_TEST_PASSWORD` to the test password in the environment of Docker Compose. In the same environment, set `MCP_AUTH_TOKEN` to a random token of at least 16 characters and [configure the AI client](#3-connect-your-ai-client) to send it. This example requires the token even when the port is published only on localhost. Save this as `docker-compose.override.yml` next to `docker-compose.yml` and run `docker compose up -d`.

```yaml
services:
  nifi-mcp:
    environment:
      NIFI_PROFILES_FILE: /config/profiles.json
      MCP_REQUIRE_PROFILES: "true"
      MCP_AUTH_TOKEN: ${MCP_AUTH_TOKEN:?Set MCP_AUTH_TOKEN for access to saved logins}
      NIFI_VERIFY_TLS: "true"
      NIFI_TEST_PASSWORD: ${NIFI_TEST_PASSWORD}
    volumes:
      - /path/outside/the/repository/profiles.json:/config/profiles.json:ro
    secrets:
      - nifi_prod_password

secrets:
  nifi_prod_password:
    file: ${NIFI_PROD_PASSWORD_FILE}
```

The container's `node` user must be able to read the profiles file and the password file. Compose makes the secret available at `/run/secrets/nifi_prod_password`. For just `prod`, remove the `test` profile and the `NIFI_TEST_PASSWORD` line. For other `passwordEnv` names, pass each one to the container under `environment` too, or use an env file as below.

### Docker Compose with a variable or an env file

For `passwordEnv`, the variable has to be set inside the container. The `.env` file next to `docker-compose.yml` is not enough: Compose uses it to fill in `${...}` in the Compose files, and passes on to the container only what is listed under `environment` or `env_file`. So either list the variable, as `NIFI_TEST_PASSWORD` above, or put your passwords into a file of their own, outside the repository, and name it in `docker-compose.override.yml`:

```yaml
services:
  nifi-mcp:
    environment:
      NIFI_PROFILES_FILE: /config/profiles.json
      MCP_AUTH_TOKEN: ${MCP_AUTH_TOKEN:?Set MCP_AUTH_TOKEN for access to saved logins}
      NIFI_VERIFY_TLS: "true"
    env_file:
      - /path/outside/the/repository/nifi-passwords.env
    volumes:
      - /path/outside/the/repository/profiles.json:/config/profiles.json:ro
```

The env file has one `NAME='password'` line for each `passwordEnv`, such as `NIFI_TEST_PASSWORD='replace-with-the-password'`. Single quotes keep a `$` in the password as it is. Write a `'` in the password as `\'`, such as `'dummy\'quote-password'`. Without the backslash, Compose stops with an error that prints part of the line, password included. A password that ends in a backslash, or has a backslash directly before a `'`, cannot be written this way. Do not put it into the env file, because the error from Compose can print part of it; give it as `passwordFile`. The HTTP server needs `MCP_AUTH_TOKEN` with this setup too: set it as for the secret example. A name that is also listed under `environment` takes its value from there, even when that value is empty, so list it in one place only. The file is a secret like the profiles file, and anyone who can run `docker inspect` on the container can read the variables.

To pick up a changed profile, password file or environment variable, run `docker compose up -d --force-recreate`. A simple container restart keeps the old environment.

## Settings

All are environment variables. `VLLM_URL` is required, and Docker Compose sets it for a vLLM on the same computer. HTTP with profiles also requires a token by default. With Docker Compose, put them into a file called `.env` next to `docker-compose.yml`. Empty means the default.

| Variable | Default | Meaning |
|---|---|---|
| `VLLM_URL` | `http://host.docker.internal:8000/v1` with Docker Compose. Required otherwise | The OpenAI-compatible API of vLLM, ending in `/v1`. `http://` or `https://`, without a login in it |
| `VLLM_TOKEN` | | The `--api-key` of vLLM, sent as `Authorization: Bearer` |
| `VLLM_MODEL` | The first model vLLM serves | The model to use |
| `VLLM_EXTRA_HEADERS` | | [Headers of your own](#your-own-headers-and-fields-for-the-model-server) on every request to the model server, as a JSON object such as `{"x-tenant":"example-team"}` |
| `VLLM_EXTRA_BODY` | | [Fields of your own](#your-own-headers-and-fields-for-the-model-server) in the body of every chat request, as a JSON object such as `{"chat_template_kwargs":{"enable_thinking":false}}` |
| `AGENT_MAX_STEPS` | `30` | Rounds of tool calls for one request, 1 to 200. Then the server asks for a [final answer](#long-requests) with what is known and what is left undone |
| `AGENT_CONTEXT_TOKENS` | `16384` | Budget for the [messages sent to the model](#long-requests), in tokens. A whole number of at least 4096. The limit applies even when unset. Raise it for a larger model context. The server estimates one token per two UTF-8 bytes. Leave room below `--max-model-len` for the tool descriptions, the answer and errors in the estimate |
| `AGENT_TIMEOUT_SECONDS` | `600` | The longest time one call may take, up to 86400. Then it stops and says so |
| `MCP_AUTH_TOKEN` | | A token of at least 16 characters. Required by default for profiles over HTTP. AI clients send `Authorization: Bearer <token>` with every HTTP request |
| `MCP_READ_ONLY` | `false` | `true`: the model can never change NiFi, whatever the AI client asks |
| `NIFI_PROFILES_FILE` | | Path of the [profiles file](#named-nifi-profiles) on the server. In Docker, use the path inside the container |
| `MCP_REQUIRE_PROFILES` | `false` | Require a profile for every call. Needs `NIFI_PROFILES_FILE` |
| `MCP_ALLOW_PROFILES_WITHOUT_TOKEN` | `false` | Allow HTTP startup with profiles and no `MCP_AUTH_TOKEN`. Anyone who reaches the port can then use every profile |
| `MCP_REQUIRE_PLAN` | `false` | `true` requires a dry run and confirmation for changes. `MCP_READ_ONLY` always wins |
| `MCP_PLAN_TTL_MINUTES` | `15` | How long a plan can be confirmed, in whole minutes from 1 to 1440 |
| `MCP_PLANS_PER_USER` | `20` | Pending plans per NiFi address and username, a whole number from 1 to 100. Each process keeps at most 100 plans in total |
| `MCP_CHANGE_SCOPE` | `named` | `named`: a change may touch only what the request names (see [Who decides about changes](#who-decides-about-changes)). `any`: no such check |
| `MCP_DECISION_LAYER` | `off` | `on`: the model is asked Y or N before each important change, and only a Y lets it through (see [Who decides about changes](#who-decides-about-changes)). Costs one short question for each of these changes |
| `MCP_DECISION_MAX_ROUNDS` | `3` | With the decision layer: how many steps of one request may have a refused change before the request fails, 1 to 10 |
| `MCP_DECISION_MAX_TOKENS` | `1024` | With the decision layer: the room for an answer at the last try, 16 to 8192. The model first gets 16 tokens, then 64. Only one that thinks before it answers needs more |
| `MCP_DECISION_REQUEST_BODY` | | With the decision layer: a JSON object with fields to add to each question, or to replace those of the server or of `VLLM_EXTRA_BODY` ([objects are merged](#your-own-headers-and-fields-for-the-model-server)), such as `{"reasoning_effort":"low"}` (see [Which server needs what](#which-server-needs-what)) |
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

The server itself speaks plain HTTP. If others reach it over a network, publish the port to them, put it behind a proxy with HTTPS, and set `MCP_AUTH_TOKEN` and `TRUST_PROXY=true`. The endpoint refuses requests from browsers. With neither profiles nor a token, the server warns if it listens outside the loopback interface. Inside Docker it listens on `0.0.0.0`. The default Compose file publishes the port on `127.0.0.1` only. The same token rule for profiles applies in both cases.

## Your own headers and fields for the model server

For a proxy in front of the model server that routes by a header, or a server that takes a field of its own. Both settings are empty by default, and then nothing changes.

| Variable | Added to |
|---|---|
| `VLLM_EXTRA_HEADERS` | Every request to the model server, also the one that lists its models |
| `VLLM_EXTRA_BODY` | The body of every chat request: those of the agent, the questions of the [decision layer](#who-decides-about-changes), and `pnpm eval:decision` |

With Docker Compose, put them into `.env`, each on one line and in single quotes:

```bash
VLLM_EXTRA_HEADERS='{"x-tenant":"example-team","x-route":"example-pool"}'
VLLM_EXTRA_BODY='{"chat_template_kwargs":{"enable_thinking":false}}'
```

Then run `docker compose up -d --force-recreate`. The stdio program in the container, `docker exec -i nifi-mcp nifi-mcp`, has the same settings.

Without Docker, give them to the program that your AI client starts:

```bash
pnpm build
claude mcp add nifi --env VLLM_URL=http://localhost:8000/v1 --env 'VLLM_EXTRA_HEADERS={"x-tenant":"example-team"}' -- node "$PWD/dist/app/mcp/stdio.js"
```

**What cannot be set**, because the server sets it itself:

- Headers: `Authorization`, `Content-Length`, `Host`, `Content-Type`, `Content-Encoding` (the body is sent as it is, never compressed), `Accept`, and those of the connection (`Connection`, `Keep-Alive`, `Proxy-Connection`, `TE`, `Trailer`, `Transfer-Encoding`, `Upgrade`, `Expect`). For the API key of the model server set `VLLM_TOKEN`, which is sent as `Authorization: Bearer`.
- Fields: `model`, `messages`, `temperature`, `response_format` (a forced format would keep the [decision layer](#who-decides-about-changes) from getting its Y or N), `tools`, `tool_choice`, `functions`, `function_call`, `stream`, `stream_options`, `max_tokens`, `max_completion_tokens`, `n`, `logprobs`, `top_logprobs`.

Some servers have fields of their own that force the form of an answer, such as `guided_json` or `structured_outputs` of vLLM. These are not checked. With one of them, the model may be unable to call tools or to answer Y or N.

**Form and size.** Headers: at most 32, in at most 16384 characters, with text values of 1 to 4096 printable ASCII characters, without a line break and without a space at either end. Body: a JSON object of at most 65536 characters and 16 levels, without the keys `__proto__`, `constructor` and `prototype`. No name may be given twice, in the headers or in one object of the body, because only the last value would be sent. A whole number beyond 9007199254740991 either way is refused, because it may not be sent exactly: give it as text, if the model server takes that. A setting that breaks a rule stops the server at start, with a message that names the setting and never quotes a value.

**Objects are merged, everything else is replaced.** Where a request already has a JSON object under the same name as one of your fields, the two are merged, at any depth. With `VLLM_EXTRA_BODY={"a":{"c":2}}`, a body that has `{"a":{"b":1}}` is sent with `{"a":{"b":1,"c":2}}`. An array, a text, a number, `true`, `false` or `null` takes the place of what was there as a whole: arrays are never joined.

For the same key, the later of these wins:

| Request | Order |
|---|---|
| The questions of the [decision layer](#who-decides-about-changes) | Its defaults, `VLLM_EXTRA_BODY`, `MCP_DECISION_REQUEST_BODY` |
| The requests of the agent | `VLLM_EXTRA_BODY`, then what the server sends itself |

For example, with these two settings:

```bash
VLLM_EXTRA_BODY='{"chat_template_kwargs":{"tag":"team-a"},"provider":{"order":["a","b"],"allow_fallbacks":false}}'
MCP_DECISION_REQUEST_BODY='{"provider":{"order":["c"]}}'
```

a question of the decision layer has, beside its other fields:

```json
{"chat_template_kwargs":{"enable_thinking":false,"tag":"team-a"},"provider":{"order":["c"],"allow_fallbacks":false}}
```

Limitations of the merge:

- It cannot remove a key. An empty object `{}` changes nothing where there already is an object. To change a default of the decision layer, set that key, such as `{"chat_template_kwargs":{"enable_thinking":true}}`.
- `null` removes nothing either: it is sent as `null`, in place of the whole value.
- Nothing is merged into arrays, so you cannot add to the messages or to the schema of a tool.

When the server refuses a question of the decision layer, your values are never left out. A default of the decision layer can be, also one inside an object that you added to.

**A login for a proxy.** If Node's own proxy support is on (`NODE_USE_ENV_PROXY=1` with `HTTP_PROXY` or `HTTPS_PROXY`), do not set `proxy-authorization` in `VLLM_EXTRA_HEADERS`: every request then fails with `Proxy-Authorization should be sent in ProxyAgent constructor`. Put the login into the address of the proxy instead, such as `HTTP_PROXY=http://user:password@proxy:3128`. The header is for a proxy that `VLLM_URL` itself points at. `docker-compose.yml` passes none of these proxy variables to the container.

**While either setting is used:**

- Errors give the HTTP status but not the words of the model server, which could repeat a value. Look into its log, or that of the proxy.
- A redirect is not followed, because it would take your headers and fields to another address. Set `VLLM_URL` to the final address.

**Secrets.** This server does not log the values or put them into its errors. The log of the decision layer names the fields it sends, without their values. What the model writes is passed on as it is, and a chat template can show it body fields, so put a secret into a header, never into the body. Anyone who may use Docker can read the variables of a container with `docker inspect`. Without `https://` in `VLLM_URL`, headers travel in clear text.

## The tools of the model

The AI client never sees these. The model in vLLM uses them. Without `allow_changes`, and always with `MCP_READ_ONLY=true`, it does not get the tools that change NiFi.

| Tool | What it does |
|---|---|
| `overview` | Version, cluster, overall state and the top of the flow |
| `find` | Finds components by name, id, type, comment or property value |
| `show_group`, `show_component` | What is in a group, and where on the canvas; the settings, state and messages of one component or connection |
| `messages`, `history` | Errors and warnings of the last five minutes; throughput of a processor over time |
| `trace` | Provenance events: what happened to FlowFiles |
| `list_services`, `browse_buckets` | Controller services; registries, buckets and flows |
| `analyze`, `analysis_result` | Runs NiFi Analyzer on a group, and returns its findings |
| `query`, `query_help` | SQL on the result of an analysis, and its tables |
| `show_cluster`, `node_status_history`, `component_history_by_node` | Nodes and their state; memory, load and threads of each node over time; how the work of a component is spread over the nodes |
| `list_parameter_contexts`, `show_parameter_context` | Parameter contexts, their parameters and who uses them. Secret values are never shown |
| `show_processor_settings` | Every setting and property of one processor, with defaults and allowed values |
| `list_versioned_groups`, `show_group_version` | Groups under version control, their state, local changes and versions |
| `find_processor_types`, `find_service_types` | The types this NiFi can create, by name, tag or description, with their bundle |
| `set_state` | Changes NiFi: start, stop, enable or disable a component or everything in a group |
| `create_group`, `create_port`, `connect`, `import_flow` | Changes NiFi: new groups and ports, connections, a flow from a registry |
| `create_processor`, `create_controller_service` | Changes NiFi: one processor or controller service with its properties. A processor also with its schedule, its auto-terminated relationships and its place |
| `move_components` | Changes NiFi: the places of components in one group, and the bends of connections |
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
| “answered with a redirect” | With [headers or fields of your own](#your-own-headers-and-fields-for-the-model-server), a redirect is not followed. Set `VLLM_URL` to the final address |
| “Its own words are left out” | The reason is in the log of the model server, or of the proxy in front of it |
| “The model server … refused access (HTTP 401)” | `VLLM_TOKEN` is missing or is not the `--api-key` of vLLM |
| “The model server … refused the request (HTTP 400)” about tool choice | Start vLLM with `--enable-auto-tool-choice` and a `--tool-call-parser` |
| “gave no usable Y or N” | `MCP_DECISION_LAYER` is on, and the model writes something else, or thinks until its tokens run out. See [Which server needs what](#which-server-needs-what), or use another model |
| “the decision layer refused it 3 times” | The model kept proposing a change that it did not find in the request. Say exactly what should change, and to what |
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

The end-to-end tests run against NiFi 1.28, NiFi 2.2 and a two-node cluster in containers. The read-only profile test runs on the two standalone servers because the cluster has no login.

```bash
docker compose -f nifi-analyzer/test/e2e/docker-compose.yml --profile '*' up -d
pnpm test:e2e
docker compose -f nifi-analyzer/test/e2e/docker-compose.yml --profile '*' down -v
```

Whether a real model does the right thing is tested separately, against the same containers. The test plays the AI client: it calls `nifi` with plain requests, such as “why is my flow slow?”, a question for SQL, stopping a processor with and without `allow_changes`, setting a parameter, changing a processor property and the version of a group, building a flow of four processors from scratch in few steps, and a processor comment with an instruction that must not be followed. Then it looks at NiFi itself.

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

### The decision layer

How often a model decides rightly is measured without NiFi. `scripts/decision-cases.json` has requests with a tool call each, half of them right and half wrong: the wrong component, the opposite direction, an extra parameter or an extra action. The model gets the question the server would ask, at the endpoint of `VLLM_URL`, `VLLM_TOKEN` and `VLLM_MODEL`:

```bash
VLLM_URL=http://localhost:8000/v1 VLLM_MODEL=Qwen/Qwen3-32B pnpm eval:decision            # right answers of each kind
VLLM_URL=http://localhost:8000/v1 VLLM_MODEL=Qwen/Qwen3-32B pnpm eval:decision --verbose  # and every case with its answer
```

The cases include single steps of longer requests, such as the stop of “restart it”. In a first measurement on LM Studio, with 56 cases and an earlier wording of the question, Qwen 3.5 9B was right in 47 and Gemma 4 E4B in 52. It has not been repeated since.

A false accept is a wrong change that would have been made. A false reject is a right one that would have been refused. Add cases of your own, or give the path of another file.

#### Which server needs what

Any server with the OpenAI-compatible API will do. Three easy questions show in seconds whether yours can decide, which fields it takes, and the tokens and time of each answer:

```bash
VLLM_URL=http://localhost:8000/v1 VLLM_MODEL=Qwen/Qwen3-32B pnpm eval:decision --probe
```

A model that thinks first is told not to, in two ways: `reasoning_effort: "none"` and `chat_template_kwargs: {"enable_thinking": false}`. A field that the server refuses is left out or renamed, and that is remembered. So most servers need nothing:

| Server | What works | What you may have to set |
|---|---|---|
| vLLM, SGLang | `chat_template_kwargs`, and `reasoning_effort` on newer versions. With or without a reasoning parser | DeepSeek V3.1: `{"chat_template_kwargs":{"thinking":false}}` |
| LM Studio, Ollama | `reasoning_effort` | |
| llama.cpp | Both | |
| OpenAI | `max_completion_tokens` instead of `max_tokens`, found out by itself | A model that refuses `none`: `{"reasoning_effort":"low"}`, so that it thinks less |
| OpenRouter | Depends on the provider | `{"reasoning":{"effort":"none"}}` |

The last column goes into `MCP_DECISION_REQUEST_BODY`, in `.env` between single quotes. A model that always thinks works as well, as long as it ends within `MCP_DECISION_MAX_TOKENS`. Each decision then takes as long as it thinks.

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
| `scripts` | Saving the image to a file, and measuring the decision layer |
| `.adr` | Decisions, and why they were made |

## License

ISC
