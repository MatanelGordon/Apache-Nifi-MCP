# The operator can add headers and body fields to requests to the model server

In closed networks the model server often sits behind a proxy that wants a tenant or routing header,
or takes a field that no other server has. The operator adds them with `VLLM_EXTRA_HEADERS` and
`VLLM_EXTRA_BODY`, each a JSON object. They are settings of the server: an AI client cannot set them.

**Status:** accepted. [ADR-0014](0014-extra-body-fields-merge-into-objects.md) supersedes how body fields
are merged: no longer at the top level only.

## Considered options

- *A setting for each field a server might want* — rejected: the server would have to know every proxy.
- *A file of the operator, as for NiFi profiles* — rejected for now: a second way to set the same two
  objects, with its own errors and mounts. It can be added beside the variables when `docker inspect`
  showing a header is not acceptable.
- *Taking the server's words out of an error by searching for the values* — rejected: an answer can
  repeat a value escaped, encoded or cut off, and a short value would also blank ordinary words.

## Constraints this creates

- Every request to the model server goes through `attempt` in `src/agent/llm.ts`, which adds both.
  A new kind of request must go through it too.
- What the server sets itself wins and is refused at start: the fields that make up the question and
  the form of the answer, `temperature`, and the headers `Authorization`, `Host`, `Content-Length`,
  `Content-Type`, `Content-Encoding`, `Accept` and those of the connection. The API key stays
  `VLLM_TOKEN`. `response_format` is one of these fields. Fields that only one kind of server has to
  force a form, such as `guided_json`, are not listed: the server cannot know them all.
- What `JSON.parse` would change without a word is refused: a name given twice in one object, found by
  a scan of the tokens of the accepted text, and a whole number that is not a safe integer.
- Superseded by ADR-0014: the fields are merged at the top level only. For the decision layer (ADR-0008)
  they count as fields of the operator: they replace its own and are never given up.
  `MCP_DECISION_REQUEST_BODY` wins over them.
- Values can be secrets. No message quotes one. While either setting is used, an error says the HTTP
  status but nothing the model server wrote, and a redirect is not followed, because `fetch` takes
  added headers, and on a 307 or 308 the body, along to another origin.
- The settings are checked once, at start, and a wrong one stops the server.

## Consequences

- With either setting, finding out why a request was refused takes the log of the model server.
- The model's own answers are passed on unchanged. A secret belongs in a header, not in a body field,
  which a chat template can show to the model.
