# Extra body fields merge into objects of the request

A server can keep several settings in one object, such as `chat_template_kwargs`. Replacing the whole
object, as ADR-0013 did, meant that a field of the operator took away the defaults beside it, and that
`MCP_DECISION_REQUEST_BODY` had to repeat what `VLLM_EXTRA_BODY` had already set.

**Status:** accepted. Supersedes the top-level merge of ADR-0013. Everything else in ADR-0013 stays.

## Decision

Where two layers of a request body have a JSON object under the same key, the two are merged the same
way, at any depth. Anything else, an array too, takes the place of what is below it as a whole.

Of two values for the same leaf, the higher layer wins:

1. The decision layer: its defaults, then `VLLM_EXTRA_BODY`, then `MCP_DECISION_REQUEST_BODY`.
2. Every other chat request: `VLLM_EXTRA_BODY`, then what the server sends itself.

So `VLLM_EXTRA_BODY={"a":{"c":2}}` and a body with `{"a":{"b":1}}` give `{"a":{"b":1,"c":2}}`.

| Below | On top | Sent |
|---|---|---|
| `{"a":{"b":1}}` | `{"a":{"b":9}}` | `{"a":{"b":9}}` |
| `{"a":{"b":1}}` | `{"a":{}}` | `{"a":{"b":1}}` |
| `{"a":{"b":1}}` | `{"a":null}` or `{"a":5}` | `{"a":null}` or `{"a":5}` |
| `{"a":5}` | `{"a":{"c":2}}` | `{"a":{"c":2}}` |
| `{"a":[1,2]}` | `{"a":[3]}` | `{"a":[3]}` |
| `{"a":[{"x":1}]}` | `{"a":[{"y":2}]}` | `{"a":[{"y":2}]}` |

## Considered options

- *Keep replacing at the top level* — rejected: the operator has to know and repeat the defaults.
- *Join or merge arrays, by position* — rejected: nothing says whether `stop` or an order of providers
  should be added to or replaced, and a default could then not be shortened.
- *`null` removes a key, as in JSON Merge Patch (RFC 7386)* — rejected: `null` is a value that a server
  may want, and until now it was sent as it is.

## Constraints this creates

- All merging is `mergeBody` in `src/agent/merge-body.ts`. It writes to neither input and copies keys
  as keys, so `__proto__` from JSON text reaches no prototype.
- The layers are merged one after another, from the lowest. Merging is not associative: with the two
  settings merged first, a `null` for `a` in `VLLM_EXTRA_BODY` would be lost under an object for `a`
  in `MCP_DECISION_REQUEST_BODY`, and a default inside `a` would stay.
- The server's own fields stay protected. The names ADR-0013 refuses are refused at start, and at the
  top level only: `{"a":{"model":"x"}}` is a field of the operator's object. The messages and the tools
  with their schemas are arrays, so nothing is merged into them.
- The decision layer still never gives up a field of the operator. When a server refuses a request, it
  can leave out its own value in an object that both have, and keeps the operator's.

## Consequences

- An object of the operator no longer replaces a default of the decision layer. Today that is
  `chat_template_kwargs`: `enable_thinking: false` now goes with the operator's keys. To change it, set
  `enable_thinking` itself, or replace the object with something that is not one.
- Merging cannot remove a key from a layer below.
