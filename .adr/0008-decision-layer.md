# A second, yes or no question to the model guards important changes

Zod checks the form of a tool call, and `scope.ts` that the request names what it would change.
Neither notices a stop instead of a start, a similar component that the request also mentions, or
a value nobody asked for. With `MCP_DECISION_LAYER=on`, the server asks the model before such a
change whether the call is what the request asks, or one step of it, and changes nothing else. The
answer is one plain Y or N at temperature 0, and the server acts on it in code.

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
  two tools a note of ours: about a version that was left out, and that an import changes nothing that
  is there already. Nothing else that was read from NiFi is in it, because that is where a hidden
  instruction would be. Names of components are in the labels and arguments; both go in as JSON, and
  the question calls them data.
- The model calls tools one at a time, so the question says that the call may be one step, and that
  earlier and later calls are not shown. The first wording, “exactly what the request asked and nothing
  more”, refused the stop of “stop it, then start it again”. Three such steps would fail the request.
- Only `message.content` is read, without `<think>` blocks, and only its first word counts: Y or YES,
  N or NO. An empty or unclear answer is asked for again with more room: 16 tokens, 64, then
  `MCP_DECISION_MAX_TOKENS`. A text that was cut counts only when it is a single word, because a
  thought can begin with “Yes, the user wants”.
- Without a usable answer the change is not made and the request ends with an error. The model is not
  asked to try again, because it cannot repair this. The same goes for a model server that fails.
- At start, the web server asks one harmless question and logs a warning if it gets no Y or N.

## Any server, and models that think

Most newer models think before they answer, and servers differ in how that is switched off and where
the thoughts end up. On LM Studio, Qwen 3.5 9B and Gemma 4 E4B first gave no answer in any of 56 cases.
`src/agent/decision-request.ts` keeps all of this in one place:

- The first question carries everything that may help: `temperature: 0`, `max_tokens`,
  `reasoning_effort: "none"` and `chat_template_kwargs: {"enable_thinking": false}`.
- After HTTP 400 or 422, the field that the refusal names is left out, or `max_tokens` renamed to
  `max_completion_tokens`. When it names none, they go one by one, the least common first. Each field
  goes once, so a question is sent five times at most. What worked is logged and remembered until the
  server restarts, for the one model this server uses.
- OpenAI also answers 400 when a model thinks until its tokens run out. That means more room, not
  another field.
- For everything else the operator has `MCP_DECISION_REQUEST_BODY`. Its fields replace ours and are
  never given up. Those that would change the question or the form of the answer are refused at start.

| Server | What its documentation says |
|---|---|
| [vLLM](https://docs.vllm.ai/en/latest/features/reasoning_outputs.html) | `enable_thinking` in `chat_template_kwargs`. `reasoning_effort: "none"` sets it too. The thoughts are in `reasoning`, before in `reasoning_content`. [Unknown fields](https://github.com/vllm-project/vllm/blob/main/vllm/entrypoints/serve/engine/protocol.py) are allowed and logged |
| [SGLang](https://github.com/sgl-project/sglang/blob/main/docs/docs/advanced_features/separate_reasoning.mdx) | `enable_thinking`, or `thinking` for DeepSeek V3.1. Thoughts in `reasoning_content`. Some models write no opening `<think>` |
| [llama.cpp](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md) | `reasoning_effort: "none"` or `chat_template_kwargs`. `reasoning_format` decides whether thoughts are in `reasoning_content` or in the text |
| [Ollama](https://github.com/ollama/ollama/blob/main/docs/api/openai-compatibility.mdx) | `reasoning_effort`. A model that [cannot stop thinking](https://github.com/ollama/ollama/blob/main/docs/capabilities/thinking.mdx) uses its lowest level. Thoughts in `reasoning` |
| [LM Studio](https://lmstudio.ai/docs/developer/openai-compat/chat-completions) | Does not list `reasoning_effort`. That it works, and `chat_template_kwargs` does not, was measured |
| [OpenAI](https://developers.openai.com/api/docs/guides/reasoning) | `max_completion_tokens` includes the thoughts. Some models refuse `none` with HTTP 400, or another temperature |
| [OpenRouter](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens) | A `reasoning` object. Models that must think refuse `effort: "none"`. Empty `content` when the tokens run out |

The exact words of the errors of OpenAI are from reports of users, such as
[this one](https://github.com/openai/openai-dotnet/issues/737) and
[this one](https://learn.microsoft.com/en-us/answers/questions/5790474/could-not-finish-the-message-because-max-tokens-or),
not from its documentation. The tests simulate
each of these servers. Of the real ones, only LM Studio was tried.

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
  each model with `pnpm eval:decision`.
- Each call is judged alone. Steps in the wrong order, a step made twice, or a missing one, such as a
  stop without the start of a restart, are not noticed here. The list of changes shows them.
- A single question has no protection against a model that prefers the option it reads first, or Y in
  general. The wording names both outcomes, and the cases are half right and half wrong to show it.
- A model that cannot stop thinking makes each checked change slower, by up to three questions. If
  it does not end within `MCP_DECISION_MAX_TOKENS`, no checked change is made.
- There is no borderline: a doubtful call is a Y or an N, and nobody sees the doubt.
- The question has about 250 tokens besides the request and the arguments, so it fits a context of
  8k tokens even with the longest request and call in English.
- `MCP_READ_ONLY` wins over all of this: then there are no change tools to check.
- When plans that are confirmed later (ADR-0006, not merged yet) arrive, the same check should run
  when the plan is made, so that a person is never shown a step that would be refused.

## First real measurement, before the question allowed for steps

On LM Studio, with the first 56 cases, half of them right calls:

| Model | Right | False accepts | False rejects |
|---|---|---|---|
| Qwen 3.5 9B | 47 of 56 | 6 | 3 |
| Gemma 4 E4B | 52 of 56 | 2 | 2 |

Both refused the same two right calls, each one step of a longer request. Qwen also refused an import
at the top level under a new name. The question was changed because of this, and there are 72 cases now,
with 16 more about steps. The new question has not been measured yet.
