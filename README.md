# NiFi MCP

Lets Claude and other AI clients work with your Apache NiFi in plain words: find out why a flow is slow, follow a FlowFile, and start, stop, build and connect things. Nothing in NiFi changes until a person approves it.

Works with NiFi 1.x and 2.x, on one server or a cluster, and needs no internet access.

> **You:** Why is the Deliver group slow, and can you fix it?
>
> **Claude:** “Slow enrich” is the bottleneck. The queue in front of it is full, and that holds up everything before it. It runs one task at a time, so raise its concurrent tasks in NiFi. Until then I can stop “Generate orders”, so that the queue can empty. Please approve that on the Changes page.

![The page Changes, where two requests of an AI client wait for approval](docs/images/changes.png)

It is built on [NiFi Analyzer](https://github.com/MatanelGordon/nifi-analyzer), which is included as a git submodule and does the analyzing.

## What it can do

| On its own | Only after you approve |
|---|---|
| Find components by name, read their settings, state and errors | Start, stop, enable and disable processors, ports, process groups and controller services |
| Read queues, throughput, history and messages | Create process groups and ports |
| Follow a FlowFile through the flow | Import a flow from a NiFi Registry bucket |
| Analyze a flow: what is slow, full, failing or invalid | Draw connections between processors, ports, funnels and process groups |
| Query the result of an analysis with SQL | Several of these as one plan, approved once |
| List buckets, flows and versions | |

It cannot delete components, empty queues or edit properties.

Components go by name or path, such as `Deliver / Slow enrich`. Nobody has to look up ids, revisions or positions: the server finds them, places new components in a free spot, and waits until NiFi has really carried out a change.

## Start

### 1. Run the server

```bash
git clone --recurse-submodules https://github.com/MatanelGordon/Apache-Nifi-MCP.git
cd Apache-Nifi-MCP
docker compose up -d
```

Already cloned without the submodule? Run `git submodule update --init`.

### 2. Create a key

Open <http://localhost:3001>, and sign in with the address, username and password you use for NiFi itself. Then create a key on the page **Connect AI**.

When NiFi runs on the same computer, its address is `https://localhost:8443`, as in the browser. Docker Compose takes care that `localhost` is your computer and not the container.

### 3. Connect your AI client

The page shows the settings for each client. For Claude Code it is one command:

```bash
claude mcp add --transport http nifi http://localhost:3001/mcp --header "Authorization: Bearer YOUR_KEY"
```

For a client that can only start programs, use `docker exec -i -e NIFI_MCP_TOKEN=YOUR_KEY nifi-mcp nifi-mcp`.

Then ask something: “Why is my flow slow?”

## On a network without internet

Build the image once on a computer that is online, and carry the file over.

```bash
scripts/export-image.sh                 # for Intel and AMD servers
scripts/export-image.sh linux/arm64     # for ARM servers
```

Then, on the other side, with the file and `docker-compose.yml` next to each other:

```bash
docker load -i nifi-mcp-1.0.0-amd64.tar.gz
docker compose up -d --no-build
```

The server talks to your NiFi and to nothing else.

## How approval works

1. The AI client asks for a change. The server checks it against the live flow first, and refuses what cannot work, with the reason.
2. The request appears on the page **Changes**, in plain words: *Stop processor “Slow enrich” in NiFi Flow / Deliver*. For a whole group it says how many components, and names the first ones. It waits there for 15 minutes.
3. You approve or reject it. The server then plans the change once more. If anything came out differently than what you were shown, nothing runs.
4. The AI client gets the result, step by step.

Only someone signed in to the same NiFi with the same username can approve. A key acts as the NiFi user who created it, so NiFi's own permissions apply as well. Every request and decision is written to the server's log.

A NiFi without a login is different. It cannot tell people apart, and neither can this server: whoever can open its page can approve. Keep the page away from others there, or set `MCP_READ_ONLY=true`.

Some clients can show the question themselves. Set `MCP_APPROVAL=auto` to allow that, if you trust the client to really ask. `MCP_READ_ONLY=true` switches changes off altogether.

## Settings

All are environment variables, and all are optional. With Docker Compose, put them into a file called `.env` next to `docker-compose.yml`.

| Variable | Default | Meaning |
|---|---|---|
| `NIFI_MCP_PORT` | `3001` | With Docker Compose: the port on your computer |
| `PORT`, `HOST` | `3001`, `0.0.0.0` | Without Docker: where the server listens |
| `NIFI_URL` | | Filled in on the sign-in page |
| `NIFI_VERIFY_TLS` | `false` | Check NiFi's certificate |
| `NIFI_CA_FILE` | | Certificate file of your own authority. Switches the check on. With Docker Compose, also remove the `#` in front of `./certs:/certs:ro`, put the file into the folder `certs`, and use `/certs/your-file.pem` |
| `LOCALHOST_ADDRESS` | `host.docker.internal` with Docker Compose | Where `localhost` in the address of NiFi leads |
| `MCP_APPROVAL` | `web` | `auto` lets the AI client show the question too |
| `MCP_READ_ONLY` | `false` | AI clients cannot ask for changes |
| `MCP_TOKEN` | | A fixed key, at least 16 characters, that survives restarts. It acts as `NIFI_USERNAME` with `NIFI_PASSWORD` at `NIFI_URL`. To approve its changes, sign in as that same user |
| `DATA_DIR` | `./data` | Without Docker: where analyses are kept |
| `ANALYSIS_TTL_HOURS` | `24` | Analyses are deleted this long after they finish |
| `MAX_PARALLEL_ANALYSES` | `2` | More wait their turn |
| `TRUST_PROXY` | `false` | Set to `true` behind a proxy, so that the server believes its `X-Forwarded-For` and `X-Forwarded-Proto` |

The server itself speaks plain HTTP. If others reach it over a network, put it behind a proxy with HTTPS and set `TRUST_PROXY=true`, because people type their NiFi password into it.

Passwords and keys are only kept in memory. After a restart, people sign in again and create a new key, unless you set `MCP_TOKEN`.

## The tools

| Tool | What it does |
|---|---|
| `nifi_overview` | Version, cluster, and the top of the flow |
| `nifi_find` | Finds components by name, type, comment or property value |
| `nifi_show_group`, `nifi_show_component` | What is in a group; the settings and state of one component |
| `nifi_messages`, `nifi_history` | Recent errors and warnings; throughput over time |
| `nifi_trace` | Provenance events: what happened to FlowFiles |
| `nifi_list_services`, `nifi_browse_buckets` | Controller services; registries, buckets, flows and versions |
| `nifi_analyze`, `nifi_analysis_result` | Runs NiFi Analyzer, and returns its findings |
| `nifi_query`, `nifi_query_help` | SQL on the result of an analysis |
| `nifi_set_state`, `nifi_create_group`, `nifi_create_port`, `nifi_import_flow`, `nifi_connect` | One change, after approval |
| `nifi_apply_plan` | Several changes, with one approval |
| `nifi_change_status` | Whether a change was approved, and what it did |

## When something does not work

| You see | Reason |
|---|---|
| “refused the connection” | Wrong port. Or the container was started without Docker Compose, where `localhost` is the container itself: set `LOCALHOST_ADDRESS` |
| “refuses requests addressed to” | NiFi only answers to names it knows. Use the name you use in the browser, or add this one to `nifi.web.proxy.host` in `nifi.properties` |
| “did not accept this username and password” | Use the login of NiFi's own sign-in page. Certificates and single sign-on are not supported |
| “This key is missing or no longer valid” | The server was restarted, or the key was replaced. Create a new one |
| “has changed since you were asked”, “is no longer possible” | Somebody changed something in NiFi in the meantime. Nothing was done. Ask for the change again |

## Development

Needs Node.js 22.12 or newer, and pnpm 10.

```bash
git submodule update --init
pnpm install
pnpm dev             # server on 3001, web page with live reload on 5174
pnpm test            # unit and integration tests, with a simulated NiFi
pnpm test:coverage
pnpm test:browser    # drives the page in a real Chrome or Edge
pnpm typecheck
pnpm build
```

The end-to-end tests run against NiFi 1.28, NiFi 2.2 and a two-node cluster in containers:

```bash
docker compose -f nifi-analyzer/test/e2e/docker-compose.yml --profile '*' up -d
pnpm test:e2e
docker compose -f nifi-analyzer/test/e2e/docker-compose.yml --profile '*' down -v
```

Whether AI models understand the tools is tested with real ones, through [OpenRouter](https://openrouter.ai), against the same containers. A script plays the person who approves or rejects, and the model only gets the tools:

```bash
export OPENROUTER_API_KEY=...            # never in a file of this repository
MODELS=openai/gpt-6-luna pnpm test:models
```

This costs money, $0.01 to $0.05 for one cheap model, and sends the made-up data of the containers to OpenRouter. It stops when the key has spent `MODELS_BUDGET` dollars in total (`0.5`). `MODELS` takes several names separated by commas, and `MODELS_NIFI` is `v1`, `v2` or `cluster`. The conversations are kept in `data/models`. Read them too: a model can pass every check and still explain something badly.

To use a newer NiFi Analyzer:

```bash
git submodule update --remote nifi-analyzer
pnpm install && pnpm test && git commit -am "chore: update NiFi Analyzer"
```

| Folder | What is in it |
|---|---|
| `src/mcp` | The tools, and the endpoint AI clients connect to |
| `src/changes` | Plans changes, waits for approval, carries them out |
| `src/nifi` | What only this server needs from NiFi. `mutations.ts` is the only file that can change it |
| `src/server` | Web server, keys and JSON API |
| `web` | The web page (React) |
| `nifi-analyzer` | NiFi Analyzer: NiFi client, analyses, sign-in, page components |
| `.adr` | Decisions, and why they were made |

## License

ISC
