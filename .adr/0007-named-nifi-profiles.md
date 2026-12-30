# The AI client can choose a NiFi login by name

A password sent as a tool argument passes through the calling model and may end up
in the conversation and client logs. The server can now read named profiles from
`NIFI_PROFILES_FILE`. It reads each password from an environment variable or a
file at startup. The AI client sees the names and labels and sends a name.

**Status:** accepted

## Considered options

- A password in the profiles file would make the file itself a collection of
  passwords. A reference lets Docker mount a secret separately.
- Letting a caller supply an address with a saved login would let it send the
  password to a server of its choice. A profile supplies the whole login.
- Requiring profiles everywhere would break existing clients. The operator can
  require them with `MCP_REQUIRE_PROFILES=true`.

## Consequences

- Anyone allowed to call the tool can use all configured profiles. Use separate
  servers for callers who need different access. The HTTP server warns about
  saved logins without `MCP_AUTH_TOKEN`, even on localhost. It still starts.
- Missing, blank or multiline passwords stop startup, as do passwords longer
  than 5000 characters. A new password takes effect on restart.
- The connection cache still uses the address, username and password hash.
  Analyses still belong to the NiFi and user, even under another profile name.
- The server masks the profile password in tool results, progress, answers and
  errors. A matching component name or id can become `***` and be hard to find.
- The tool listing omits the NiFi address. The model sees it in `overview` and
  can include it in an answer. Connection errors can name the host.
- The profile name goes into progress and answers. It stays out of the request
  used to check which changes are allowed (ADR-0003).
