# Keep the request and recent tool results within a budget

Thirty steps can leave the model with 480,000 characters of tool results even
when each result is cut at 16,000 characters. Before each call, including the last
one without tools, the server fits the messages into `AGENT_CONTEXT_TOKENS`.
The default of 16,384 leaves half of the 32k context in the example for the tool
descriptions, the answer and errors in the estimate. The minimum of 4,096 fits
the instructions, a 4,000-character ASCII request and the final prompt. A request
with multibyte characters can need more. Raise the budget for larger contexts.

**Status:** accepted

## Considered options

- Count tokens with the tokenizer of the model. The server would need one for
  every model it can use. We estimate one token per two UTF-8 bytes.
  Lists of NiFi ids take more tokens than English prose, and names can use several
  bytes per character.
- Ask the model to summarize older results. That costs another call, needs
  room itself and can lose names or numbers.

## Consequences

- Keep the instructions, the request and the calls with their arguments. Replace
  older results first with a line naming the tool and the number of characters
  omitted. Keep results smaller than four times that line to preserve short
  errors and ids. Distinguish failed reads from successful ones. A change that worked must never be repeated.
- When replacing old results, aim to leave a quarter of the budget free for
  later calls. Keep large results and the latest step if they already fit.
- Keep all results of the latest step together. If they still take too much room,
  cut the longest first and tell the model how much it sees. Stop offering
  tools before any of these results would fall below 2,000 characters or a
  shorter result would have to be cut.
- For the final answer without tools, drop empty retries and leave out whole
  steps, oldest first, before cutting the latest results further. Say how many
  steps are missing and when no results fit. Every call still has a result.
  The change log is separate and stays complete.
- If the instructions and request cannot fit even then, tell the caller to
  shorten the request or raise the budget.
- On a context length refusal, try a smaller final question once without tools.
  Aim for half the refused estimate, keeping at least the instructions, request
  and final prompt. No tools run again.
