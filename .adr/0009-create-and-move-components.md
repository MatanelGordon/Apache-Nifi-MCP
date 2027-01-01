# The model creates processors and services, and moves components

Asked to build a flow, the model had groups, ports and connections, but no way to create a
processor or a controller service, and nothing could be moved. It invented tools, or made
groups and ports named like processors. It now has five more tools: `find_processor_types`,
`find_service_types`, `create_processor`, `create_controller_service` and `move_components`.

**Status:** accepted

## Considered options

- *One tool that takes a whole flow as JSON* — rejected: a model that gets one name wrong
  has to send everything again, and a failure halfway is hard to describe.
- *Create first, set up with `update_processor_settings`* — rejected as the only way: it
  takes twice the calls. `create_processor` takes the settings along, and hands them to the
  code of that tool, so both check the same things and use the same words.
- *Pick the newest bundle when a type is installed in several* — rejected: they can behave
  differently, and only the user knows which one the flow needs.
- *Delete a processor whose settings were refused* — rejected: there are no delete
  operations (ADR-0003).

## Consequences

**Types.** They are searched in NiFi, because they differ between versions. A short name
that fits several classes or bundles is refused, with the list.

**Creating.** Type, bundle, name, period and, where NiFi describes the type, property names and
values are checked before anything is created. Some checks need the component itself, such as
which services a property can refer to. When one of those fails, the component stays, and the
answer says that it exists and what was not set. New processors are stopped and new services
disabled. Starting and enabling stay with `set_state`.

**Names.** NiFi allows the same name twice. We do not, within a group: the next call could not
tell the two apart.

**Scope.** What is created is named by the group it goes into. At the top level the request has
to say so: the name of the root group, `root`, `canvas`, `top level`, `whole flow`, `entire flow`
or `everything`. Unlike for an empty group, the name of the new component is not enough. A new
processor can do whatever NiFi can, and the model chooses its name, so a hidden instruction could
name it after any word of the request. What is moved is named one by one, and a connection by both
its ends. With more than 10 components in one call, the request has to name their group.

One risk remains. When a request allows changes and names a group, an instruction hidden in flow
data could make the model create any processor in that group, also one that runs code. NiFi's own
permissions for restricted components still apply, so the NiFi user of the call should not have
them unless it needs them.

**Places.** Without a position, a processor gets the first free spot on a grid of 400 by 200
pixels, four in a row. Only its own level is looked at. The same canvas always gives the same
spot. The sizes come from NiFi's source (the same in 1.28 and 2.2), not from a measurement:
processor 352 x 128, process group 384 x 176, port 240 x 48, funnel 48 x 48. We count ports as 80
high, which they are with remote access, and labels as 150 x 150 when NiFi does not say.

**Moving.** NiFi has no request that moves several components, so each takes its own: read
the revision, send the position, read it back. An outdated revision is answered with HTTP 400 by
NiFi 1.28 and 2.2, not with 409, so it is recognised by its text, and tried once more. One
that fails does not hold back the others, and nothing is rolled back. The old places are in the
answer and in the change log, which is the only undo. Running components can be moved. At most 100
fit in one call.

- `moveComponent` and `bendConnection` in `src/nifi/positions.ts` know nothing of tools, so that
  a later layout feature can use them.
- NiFi counts a move inside a versioned group as a local change, and `change_group_version` refuses
  groups with local changes.
