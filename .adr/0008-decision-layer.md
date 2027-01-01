# A second, yes or no question to the model guards important changes

Zod checks the form of a tool call, and `scope.ts` that the request names what it would change.
Neither notices a stop instead of a start, a similar component that the request also mentions, or
a value nobody asked for. With `MCP_DECISION_LAYER=on`, the server asks the model before such a
change whether the call does exactly what the request asked and nothing more. The answer is one
plain Y or N at temperature 0, and the server acts on it in code.

**Status:** accepted (decided by the owner on 2027-01-01)

## Considered options

- *A judge that writes its reasons* — rejected: slow, costs tokens, and its text can fail to parse.
- *The probability of Y from the logprobs, with a threshold* — rejected for now: it gives a graded
  confidence, but needs a server that returns logprobs. LM Studio answers `logprobs: null`. It could
  be added later as an optional mode.
- *Several runs with the options shuffled, and a vote* — rejected: three to five calls for each
  change, and a hard yes or no is good enough.
- *One plain Y or N* — chosen: one call, the simplest, and it needs nothing special
  from an OpenAI-compatible server.
- *An instruction in the system prompt* — rejected: the model could ignore it. This is code.

## How it works

- The check has one place, `callTool` in `src/agent/loop.ts`: after the form and the scope, before
  the tool runs. The model cannot switch it on or off.
- The question holds the request, the tool, its arguments, the labels of its `targets()`, and for
  two tools a note of ours about a version that was left out. Nothing else that was read from NiFi
  is in it, because that is where a hidden instruction would be. Names of components are in the
  labels and arguments; both go in as JSON, and the question calls them data.
- Only the first word of `message.content` counts: Y or YES, N or NO. What a model thinks comes in
  another field and is never read. An empty or unclear answer is asked for once more, with 64 tokens
  instead of 16. With a single token, a model that thinks first returned nothing at all.
- Without a usable answer the change is not made and the request ends with an error. The model is not
  asked to try again, because it cannot repair this. The same goes for a model server that fails.
- At start, the web server asks one harmless question and logs a warning if it gets no Y or N.

## What happens after an N

- The call does not run, and the model reads why. It may propose other calls. Each is checked by itself.
- Calls of the same step that get a Y still run. They were asked for, and a refused call says nothing
  about them.
- A round is a step of the model with at least one refused call. After `MCP_DECISION_MAX_ROUNDS` of
  them (3), the request ends with an error for the user, and the list of changes is added as always.
- The rounds count for the whole request. A step that was right does not reset them, or a model could
  go on for as long as it mixes right and wrong calls.
- A round is a normal step of `AGENT_MAX_STEPS`. The questions themselves use no steps. If the steps
  run out first, the model gives its last answer without tools, as before.
- A refusal by the scope, or arguments of the wrong form, are no round and cost no question.
- A call with more than 4000 characters is not cut for the question, which would hide a part of it.
  It does not run, and the model is told to send less at a time. This is no round either.

## Which tools

One field of each tool, `decide`, says so:

| Tool | Checked | Why |
|---|---|---|
| `set_state` | yes | Stops or starts production, and the opposite is one word away |
| `update_processor_settings` | yes | A wrong or extra setting changes how data is handled, and restarts the processor |
| `set_parameters` | yes | One value can reach many processors, which NiFi restarts |
| `change_group_version` | yes | Replaces everything in a group |
| `connect` | yes | Sends data another way, and direction and relationships are easily mixed up. Connections cannot be removed here |
| `import_flow` | yes | Brings in a whole flow, and the wrong one or its version is hard to notice |
| `create_group`, `create_port` | no | Add something empty that touches no data. The scope already checks where |
| All others | no | They only read |

## Consequences

- It is off by default, because it costs one more call to the model for each checked change.
- The model judges its own calls, so it can repeat its own mistake. How often has to be measured for
  each model with `pnpm eval:decision`. No numbers for a real model are known yet.
- A single question has no protection against a model that prefers the option it reads first, or Y in
  general. The wording names both outcomes, and the cases are half right and half wrong to show it.
- The question carries two fields that switch thinking off: `chat_template_kwargs` for the chat
  templates of vLLM, and `reasoning_effort: "none"` for LM Studio, which ignores the first. Without
  the second, Qwen 3.5 9B and Gemma 4 E4B thought until the tokens ran out and never answered. A
  server that refuses the fields with HTTP 400 is asked without `reasoning_effort`, then without
  both, and what worked is remembered until the server restarts.
- A model that thinks in spite of this gives no usable answer, and no checked change is made. It needs
  thinking switched off in the model server, or more tokens than the 64 of the second try.
- There is no borderline: a doubtful call is a Y or an N, and nobody sees the doubt.
- The question has about 200 tokens besides the request and the arguments, so it fits a context of
  8k tokens even with the longest request and call in English.
- `MCP_READ_ONLY` wins over all of this: then there are no change tools to check.
- When plans that are confirmed later (ADR-0006, not merged yet) arrive, the same check should run
  when the plan is made, so that a person is never shown a step that would be refused.
