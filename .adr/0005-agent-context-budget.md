# Keep the request and recent tool results within a budget

Thirty steps can leave the model with about 120,000 tokens of tool results even
when each result is cut at 16,000 characters. Before each call, including the last
one without tools, the server fits the messages into `AGENT_CONTEXT_TOKENS`.
The default of 16,384 leaves half of the 32k context in the example for the tool
descriptions, the answer and errors in the estimate.

**Status:** accepted

## Considered options

- Count tokens with the tokenizer of the model. The server would need one for
  every model it can use. Four characters per token gives a rough estimate
  without another dependency.
- Ask the model to summarize older results. That costs another call, needs
  room itself and can lose names or numbers.

## Consequences

- Keep the instructions, the request and the calls with their arguments. Replace
  older results first with a line naming the tool and the number of characters
  omitted. A read can be repeated. A change that worked must never be repeated.
- Keep all results of the latest step together. If they still take too much room,
  cut the longest first and tell the model how much it sees.
- When even the calls and notices take too much room, ask for the final answer
  without tools. Only then may whole steps be left out, oldest first, so that
  every call still has a result. The change log is separate and stays complete.
- If the instructions and request cannot fit even then, tell the caller to
  shorten the request or raise the budget.
