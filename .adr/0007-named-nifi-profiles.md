# The AI client can choose a NiFi login by name

A password sent as a tool argument passes through the calling model and may end up
in the conversation and client logs. The server can now read named profiles from
`NIFI_PROFILES_FILE`. It reads each password from an environment variable or a
file at startup. The AI client sees the names and labels and sends a name.

**Status:** accepted. [ADR-0015](0015-a-password-written-in-the-profile.md) also allows a password written
in the profiles file.

## Considered options

- A password in the profiles file would make the file itself a collection of
  passwords. A reference lets Docker mount a secret separately.
- Letting a caller supply an address with a saved login would let it send the
  password to a server of its choice. A profile supplies the whole login.
- Requiring profiles everywhere would break existing clients. The operator can
  require them with `MCP_REQUIRE_PROFILES=true`.

## Consequences

- Anyone allowed to call the tool can use all configured profiles. Use separate
  servers for callers who need different access. The HTTP server refuses to start
  with profiles unless `MCP_AUTH_TOKEN` is set or the operator opts out with
  `MCP_ALLOW_PROFILES_WITHOUT_TOKEN=true`. Without a token it then warns that
  anyone who reaches the port can use every saved login.
- Missing, blank or multiline passwords stop startup, as do passwords outside
  the range of 12 to 5000 characters. A new password takes effect on restart.
- The connection cache still uses the address, username and password hash.
  Analyses still belong to the NiFi and user, even under another profile name.
- The server masks every occurrence of the profile password in tool results,
  progress, answers and errors. A short or common password could also rewrite
  ordinary NiFi data. Even with the minimum, a matching name or id can become `***`.
- The tool listing omits the NiFi address. The model sees it in `overview` and
  can include it in an answer. Connection errors can name the host.
- The profile name goes into progress and answers. It stays out of the request
  used to check which changes are allowed (ADR-0003).

## Owner decisions

- Keep masking every match. Require at least 12 characters per profile password
  to reduce matches in ordinary NiFi data.
- Require `MCP_AUTH_TOKEN` for HTTP with profiles, even on loopback. Keep the
  warning when the operator opts out. Stdio stays exempt.
- Keep the NiFi address visible at runtime, including in `overview` and answers.
- Keep ADR-0007 for now. Renumber this ADR and its links at merge time once the
  merge order is known.
- Keep the read-only profile case for NiFi 1 and 2 in the permanent e2e suite.
