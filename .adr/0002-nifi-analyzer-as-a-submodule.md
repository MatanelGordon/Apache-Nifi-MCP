# NiFi Analyzer is a git submodule and is used as a library

Talking to NiFi 1.x, 2.x and clusters, signing in, and finding out why a flow is slow
are solved in [NiFi Analyzer](https://github.com/MatanelGordon/nifi-analyzer). This
server includes it as a git submodule in `nifi-analyzer/` and uses it as the workspace
package `nifi-analyzer`, through what its `src/index.ts` exports.

**Status:** accepted

## Considered options

- *An npm package* — rejected: it would have to be published before every change here
  could be tried, and both projects move together.
- *Calling a running NiFi Analyzer over HTTP* — rejected: two servers to install on a
  network without internet, and the NiFi password would have to travel between them.
- *A copy of the code* — rejected: two copies of the NiFi client would drift apart.

## Consequences

- A clone needs `--recurse-submodules`.
- Import only from `nifi-analyzer`, never from a file inside it. Tests are the exception:
  they use its simulated NiFi in `nifi-analyzer/test/support`.
- While developing, `tsconfig.json` and `aliases.ts` point the package to its
  source. A build uses its compiled package. Both must not mix in one process, because
  each would have its own `NiFiError` class.
- The web page shares the components and styles of the analyzer's page.
- Only the analyzer reads. Everything that changes NiFi stays here (ADR-0001).
