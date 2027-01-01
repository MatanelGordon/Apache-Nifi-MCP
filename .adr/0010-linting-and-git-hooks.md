# Linting and Git hooks

**Status:** accepted

## Context

The server and its tests are TypeScript, with tabs, single quotes, named exports
and NodeNext ESM imports ending in `.js`. We want a consistent layout and strict
checks before commits, plus the unit suite before pushes, without requiring
a running NiFi or an LLM.

## Decision

Use Oxlint 1.100.0, oxlint-tsgolint 7.1.2000 and
`@stylistic/eslint-plugin` 6.1.2 as exact development dependencies.
The current [Oxlint configuration documentation](https://oxc.rs/docs/guide/usage/linter/config)
supports JSON and TypeScript configurations. We use `.oxlintrc.json` with
comments for individual rule decisions. JSON is compatible with the project's
minimum Node 22.12 runtime, whereas native TypeScript config loading requires
Node 22.18 or newer.

`pnpm lint` treats errors and warnings as failures. `pnpm lint:fix` runs only
Oxlint's safe `--fix` mode, up to five passes when diagnostics remain. Native
fixes can introduce new layout violations that a later Stylistic pass resolves.
Both commands cover src, test, scripts and root JS/TS configs. The analyzer is a
separate repository. Its sources can provide type information through the
existing tsconfig paths alias, but it is excluded from lint targets and hooks.

### Rule book

- Enable correctness, suspicious, pedantic, perf and style as errors for the
  built-in TypeScript, Unicorn, Import, Node, Promise and Oxc plugins (and the
  ESLint core rules implemented by Oxlint). Enable Vitest rules specifically
  under test for focused or skipped tests, valid assertions, conditional
  assertions, titles, hooks and related correctness checks.
- Keep type-aware checking, including `no-floating-promises`, enabled using
  tsgolint. An isolated probe calling `NiFiClient.get` without awaiting it
  produced that diagnostic with the analyzer alias resolved.
- Enforce `eqeqeq`, `no-unused-vars` and `no-explicit-any` as errors. Permit
  deliberate `console.error` logging, and `console.log` in the live-model
  test that reports skip and cost information.
- Report unused disable directives as errors. When suppressing a real false
  positive or retaining an existing behavior at a specific line, explain the
  reason after `--` in the directive.
- The Stylistic JS plugin enforces padding before returns with a preceding
  statement, around block-like statements and after groups of declarations.
  Consecutive variable declarations can stay together, as can shared empty
  switch labels. It also checks block padding, multiple empty lines, final
  newline, trailing spaces, tabs, single quotes and brace spacing. Compact
  single-statement guard clauses stay in the established style.

Every rule exception has a reason in `.oxlintrc.json`. The main exceptions are
for incompatible or low-signal style requirements:

- Named and inline exports, import order, object key order, short local names,
  ternaries, separate declarations, method signatures and function declarations
  follow the established conventions. Arbitrary length and parameter limits
  would require splitting cohesive workflows and suites.
- Preserve intentional sequential awaits, promise handlers, DTO null values,
  SDK callbacks, synchronous startup reads, lexicographic sorting and truthy
  fallbacks. Adding Unicode flags or changing null/fallback semantics would
  change behavior. Prefer the idioms the code already uses.
- Some native automatic transformations are unsuitable for this code. In
  particular, the Set conversion left an explicit array type invalid and the
  switch brace fixer introduced spurious fallthrough errors. The affected rules
  are off individually, while TypeScript and fallthrough checking remain enabled.
- Test fixtures and Vitest matchers have loosely typed boundaries. The test
  overrides permit those assignments, casts and closure-bound methods while
  retaining strict type-aware rules in the server. Conditional real-service
  scenarios, deliberate model-suite skipping and assertions about rejection
  alone receive narrowly scoped Vitest exceptions.

Oxlint's [JS plugin support](https://oxc.rs/docs/guide/usage/linter/js-plugins) is
alpha and may break on upgrades. The native padding rules are unavailable, so
Stylistic supplies those checks through `jsPlugins`. A temporary TypeScript
probe reported padding, padded blocks, extra blank lines, missing final newline
and trailing spaces, and safe fixes corrected them. Exact pins make this
reproducible. Recheck the fixer and hooks on upgrades.

Oxfmt was evaluated with version 0.85.0 in check mode using tabs, single quotes
and a 120-column print width. It would change 115 of the 124 original code
files, including many deliberate long lines. A formatter can be considered
separately after the linting migration.

### Git hooks

Use Lefthook 2.3.3 as one exact development dependency.

- Husky plus lint-staged offers robust staged-file handling but needs two
  packages and hook scripts.
- simple-git-hooks plus lint-staged is small and supports worktrees but also
  needs two packages and explicit hook installation when the configuration
  changes.
- Lefthook has staged-file glob filtering, automatic re-staging and ordered
  jobs in one tool. Its generated hook runs the pinned executable in the
  active checkout, so linked worktrees can use their own dependencies and
  configuration. Git for Windows supplies the portable POSIX shell used by
  the hook. The project commands are pnpm and Node on all platforms.

The root `prepare` script installs hooks on development `pnpm install` only
when Git and the hook configuration exist. The package's own postinstall is
ignored in favor of this guarded install. CI and production installs skip
it. This also handles the Dockerfile's lockfile-only install before sources
are copied and the production deploy.

Pre-commit runs the safe fixer on the staged code paths, re-stages successfully
fixed files, then checks the entire TypeScript project. It checks code
deletions as well, and skips non-code-only commits. Pre-push runs the existing
Vitest unit suite and fails on a nonzero exit. The separate end-to-end and
model suites are linted and typechecked only.

## Consequences

- Mechanical fixes touch many files. Keep them in their own commit and rerun
  `pnpm lint:fix` after rebasing branches with conflicting changes.
- Developer hooks can be bypassed with `git commit --no-verify` or
  `git push --no-verify`. The same lint, typecheck and unit-test commands
  should be required by CI when CI is added.
- Hooks check the active working tree. Lefthook reapplies unstaged changes in
  partially staged files after fixes, so closely adjacent hunks may need review.
  The pre-push suite also checks the active working tree.
- The exact versions and the alpha Stylistic integration should be verified
  whenever dependencies are updated.

Documentation for [Oxlint](https://oxc.rs/docs/guide/usage/linter),
[type-aware linting](https://oxc.rs/docs/guide/usage/linter/type-aware),
[Lefthook staged fixes](https://lefthook.dev/configuration/stage_fixed/) and
[Lefthook installation](https://lefthook.dev/usage/commands/install/).
