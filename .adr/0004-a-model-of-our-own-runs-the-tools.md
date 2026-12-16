# A model of our own, through vLLM, runs the NiFi tools

The AI client sees one tool, `nifi`, with a request in plain words. Inside the server a
model reached through vLLM (`VLLM_URL`, `VLLM_TOKEN`, `VLLM_MODEL`) chooses among some
thirty NiFi tools, runs analyses and SQL, and answers in a few sentences.

**Status:** accepted

## Considered options

- *Thirty tools for the AI client* (the design before) — rejected: every call carries the
  whole list, and the client spends its tokens on raw NiFi answers and SQL.
- *A fixed command language for `request`* — rejected: a model fills in typed tools more
  reliably than it writes commands, and the server would need its own parser.

## Consequences

- The server needs a vLLM with tool calling (`--enable-auto-tool-choice` and a
  `--tool-call-parser` for the model). It talks to it with the OpenAI-compatible API, so any
  such endpoint works for tests.
- The internal model never sees the NiFi password. Tools use a client that has signed in.
- A weak model gives weak answers. The loop stops after `AGENT_MAX_STEPS` and turns a bad
  tool call into an error the model can act on.
- An answer can take minutes. The server sends progress notifications.
