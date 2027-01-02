# Layout engine: dagre

**Status:** accepted

## Context

The canvas layout feature needs a graph layout algorithm. Candidates were:
- **ELK** (Eclipse Layout Kernel) — powerful, many strategies, but licensed EPL-2.0
  which is incompatible with the project's MIT/Apache-2.0 dependency policy.
- **dagre** (`@dagrejs/dagre`) — Sugiyama layered layout, MIT-licensed, small
  dependency, no native build required.
- **Custom** — full control but significant effort with no quality guarantee.

## Decision

Use `@dagrejs/dagre` 3.1.5 (MIT).

dagre outputs centre positions, so `layeredLayout()` converts centre→top-left and
snaps to NiFi's 8-pixel grid. dagre has no orthogonal connection routing, so a
separate deterministic stage (`orthogonalBends()` in `src/layout/geometry.ts`)
adds two-bend L-shapes after the dagre pass. Self-loops get a fixed offset handled
by `loopBends()`.

Two dagre options are offered:
- **Flow down (B)** — `rankdir: TB`, natural for linear pipelines.
- **Flow right (C)** — `rankdir: LR`, natural for fan-out topologies.

A third option, **Grid (D)**, uses a simple row-filling algorithm
(`src/layout/grid.ts`) that requires no graph library and handles disconnected
graphs naturally.

### Why not ELK

EPL-2.0 requires derivative works to carry the same licence. The project is meant
to be permissively licensed; adding an EPL dependency would constrain downstream
users.
