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

- *Estimate one token per two UTF-8 bytes* — accepted. Lists of NiFi ids take
  more tokens than English prose. Counting bytes also allows more room for names
  written in other scripts. The estimate can still be wrong.
- *Run a tokenizer locally* — rejected. It would have to match the model and
  chat template in use at each installation.
- *Adjust the estimate from `usage.prompt_tokens`* — rejected. The count arrives
  after the call and includes the tool descriptions. Using it for the messages
  alone would count the tools again, especially on the first short question.
- *Ask vLLM to count with `POST /tokenize`* — rejected. It adds a round trip
  before each question and requires an endpoint beyond chat completions.
- *Have the model summarize older results* — rejected. That costs another call,
  needs room itself and can lose names or numbers.
- *Drop whole steps as soon as the history fills up* — rejected while tools are
  available. The model could lose the record of a change and ask for it again.
  Once tools are off, recent findings take priority over older calls.

## Consequences

- Keep the instructions, the request and the calls with their arguments. Replace
  older results first with a line naming the tool and the number of characters
  omitted. Keep results smaller than four times that line to preserve short
  errors and ids. Distinguish failed reads from successful ones. Warn the model
  against repeating a recorded or refused change.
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
- Before running any tool, check that the instructions, request and final
  question fit even if all steps have to go. Otherwise ask the caller to
  shorten the request or raise the budget.
- On a context length refusal, try a smaller final question once without tools.
  Aim for half the refused estimate, keeping at least the instructions, request
  and final prompt. No tools run again.
