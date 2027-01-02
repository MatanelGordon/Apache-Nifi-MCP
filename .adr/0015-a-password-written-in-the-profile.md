# A profile may hold its password

A profile named its password by an environment variable or a file (ADR-0007). For one operator with
one NiFi that is a second thing to set up and pass into the container, for each login. A profile may
now hold the password itself, in `password`.

**Status:** accepted. Amends [ADR-0007](0007-named-nifi-profiles.md), which refused a password in the
profiles file. Everything else in ADR-0007 stays.

## Decision

A profile gives exactly one of `password`, `passwordEnv` and `passwordFile`. Two or more stop startup:
there is no order of priority. The same rules hold for all three: one line, 12 to 5000 characters, at
least one that is not a space. Nothing is trimmed from `password`; only a file loses one final newline.

## Considered options

- *Keep references only* — rejected: the operator chooses where their secret lives.
- *Let one source override another* — rejected: a forgotten `password` would silently beat a new one
  in a variable or file.
- *Variables inside the JSON, such as `${NAME}`* — rejected: `passwordEnv` already does that, and a
  password may contain `${`.

## Consequences

- A profiles file with a `password` is itself a secret. It belongs outside git, readable only by its
  owner and the server. This is the cost ADR-0007 avoided, now the choice of the operator.
- Errors never give the value. When nothing is found, they name the field, not what it holds, because
  a password can be typed into `passwordEnv` or `passwordFile`. Once a password is read, they name its
  source (`password`, the variable or the file).
- The AI client and the model get names and labels only, and the password is masked as every profile
  password is.
- Older profiles files work as before.
