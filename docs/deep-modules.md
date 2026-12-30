# Deep modules

The design idea behind checkride's structural rules — and the default convention
that enforces it. The idea is universal; the convention checkride ships is a
sensible default you can swap. This page covers both: the concept first, then
how checkride's `struct` and `dead` slots hold it in place, and finally how to
adapt it to a different convention or language.

## The idea (John Ousterhout)

"Deep module" is John Ousterhout's term, from *A Philosophy of Software Design*
(2018). His central claim is that the hardest limit on building software is our
ability to understand the complexity of what we've built, and that the main way
to fight complexity is good modular design — so it's worth being precise about
what makes a module good.

Every module has two parts: an **interface** (what you must know to use it) and
an **implementation** (the code that does the work). A module's value is the
functionality it provides *minus* the cost of the interface you have to learn to
get at it. Picture each module as a rectangle: the area is the total
functionality, and the top edge is the interface.

- A **deep** module is a tall, narrow rectangle: a small interface hiding a
  large implementation. You learn a little and get a lot. The classic example is
  Unix file I/O — `open`, `read`, `write`, `close` — five simple calls that hide
  disk layout, buffering, permissions, caching, and scheduling. Enormous
  functionality, tiny interface.
- A **shallow** module is a short, wide rectangle: its interface is nearly as
  complicated as its implementation. It costs about as much to learn as it saves
  you. A method that just forwards its arguments to another method is the limit
  case — pure interface, no hidden work.

Depth is what makes an abstraction pay off, and the technique for achieving it is
**information hiding** (a term that predates Ousterhout — it's David Parnas's,
from his 1972 paper on decomposing systems into modules). Each module should
encapsulate a design decision — a data format, an algorithm, a dependency — so
that decision does not leak into its interface or into other modules. The
opposite, **information leakage**, is when one decision is reflected in several
modules at once; change the decision and you have to edit all of them. A related
maxim is **pull complexity downward**: when something is unavoidably messy,
prefer to absorb the mess inside a module so its callers don't have to deal with
it, even if that makes the module's own code a little harder.

None of this is about a particular language, directory layout, or file named
`index.ts`. It's a property of interfaces: *keep the surface small and the
implementation hidden.* Everything below is one concrete way to make a codebase
obey that property mechanically.

## checkride's default convention

For a TypeScript project, checkride's `init` scaffolds one embodiment of the
deep-module idea. (Go and Rust scaffolds lean on their compilers instead; see
[Making it your own](#making-it-your-own).) The unit of encapsulation is a
**module**:

- A single file is a module. Its exported names are its interface; everything
  else in the file is implementation.
- When a file grows internals worth hiding, promote it to a **folder module**
  whose only public surface is a barrel `index.ts`. The barrel re-exports what's
  public and holds no logic of its own; the rest of the folder is internal.

A one-file folder is just ceremony — stay a single file until there's something
to hide.

```text
src/
├── index.ts            ← package interface (the public API)
├── auth/               ← folder module
│   ├── index.ts        ← module interface
│   ├── login.ts        ← implementation
│   └── tokens.ts       ← implementation
├── payments/           ← folder module
│   ├── index.ts
│   ├── invoices.ts
│   └── ledger.ts
└── config.ts           ← single-file module
```

Within a module, files import each other freely. Across sibling modules, code
goes through the interface — `../payments/index.js` — never an internal file.

```ts
import { format } from './tokens.js';         // same module — fine
import { user } from './sub/user.js';         // same module, nested — fine
import { verify } from '../auth/index.js';    // sibling via its interface — fine

import { hash } from '../auth/tokens.js';     // reaches into a sibling's guts — rejected
import { verify } from '../auth';             // extensionless — rejected (NodeNext needs .js)
```

The explicit `.js` is required because NodeNext ESM resolution does not
synthesize extensions or directory indexes; it's enforced separately so the two
failure modes give targeted messages.

## Where tests live

Tests follow the same idea. A unit test belongs to the module it covers, so it
sits beside that module's code. A test that spans modules belongs to no single
module, so it lives outside `src/` altogether.

```text
src/
├── config.ts
├── __tests__/
│   └── config.test.ts     ← unit test for a root module
└── auth/
    ├── index.ts
    ├── login.ts
    └── __tests__/
        └── login.test.ts  ← unit test inside a folder module
test/
├── integration/           ← tests that span modules
├── e2e/                   ← end-to-end tests
├── contract/              ← tests that hold a published surface in place
├── helpers/               ← shared test code
└── fixtures/              ← test data, which no tool lints or runs
```

- A unit test goes in a `__tests__/` folder beside the code it covers, never
  loose beside the source file. `__tests__/` folders exist only under `src/`.
- `test/` holds those five folders and nothing else. Fixtures are data, helpers
  are code.
- Tests take one suffix, `.test.ts`.
- Shipped code never imports from `test/`, so fixtures and helpers can't leak
  into the published package.

In the monorepo and hybrid shapes each package has its own `src/` and `test/`,
laid out the same way.

## How it's enforced

Three tools, covering different scopes. Everything runs as part of `pnpm check`.

| Scope     | Tool     | Rule                                                    |
| --------- | -------- | ------------------------------------------------------- |
| Symbol    | `tsc`    | Only what a module exports is reachable at all          |
| Module    | ast-grep | Siblings are reachable only through their `index.js`    |
| Barrel    | ast-grep | `index.ts` re-exports and defines nothing               |
| Extension | ast-grep | Relative imports carry an explicit extension            |
| Tests     | ast-grep | Each test file sits where the layout above puts it      |
| Package   | `fallow` | In a monorepo, `libs/*` may not import from `apps/*`    |
| Layer     | `fallow` | A module imports its own layer and the ones beneath it  |

The ast-grep rules live in your repo under `rules/` and run through the `struct`
slot. A new project gets ten. Module boundaries:

- `rules/no-deep-sibling-import.yml` — flags any import, re-export or
  `import()` of the form `'../<sibling>/<not-index>.js'`, at any depth, but not
  a stylesheet's. Climbing first is fine: from a nested `__tests__/`,
  `'../../config.js'` and `'../../auth/index.js'` are the parent level's
  interface and pass. `test/` isn't a sibling module, so the rule leaves an
  import into it to `src-never-imports-test`.
- `rules/no-logic-in-barrel.yml` — keeps `index.ts` a pure re-export surface:
  no function, class, enum or top-level variable, exported or not, and no
  statement that runs.
- `rules/require-js-extension.yml` — enforces the NodeNext extension, in `src/`
  and `test/` alike.

Style:

- `rules/no-default-export.yml`, `rules/no-class.yml` — named exports and a
  functional style, so the interface is a set of stable, discoverable names.

Test layout:

- `rules/colocate-unit-tests.yml` — a `.test.ts` file under `src/` sits inside
  a `__tests__/` folder.
- `rules/tests-dir-is-src-only.yml` — a `__tests__/` folder outside `src/` is
  an error.
- `rules/test-dir-layout.yml` — a `.ts` file under `test/` sits in one of its
  five folders.
- `rules/no-spec-suffix.yml` — a `.spec.ts` file is an error; rename it to
  `.test.ts`.
- `rules/src-never-imports-test.yml` — code under `src/` never imports from
  `test/`, whether by `import`, a re-export, or `import()`. Unit tests in
  `__tests__/` are exempt, since they don't ship, so they can share code from
  `test/helpers/`.

The rules match `**/src/**` and `**/test/**`, so one copy at the root covers
every package in a monorepo or hybrid. Every rule skips `test/fixtures/`, and so
does every other tool `init` configures (oxlint, markdownlint, cspell, fallow,
vitest and the `links` check), because a fixture is often broken on purpose.

The four location rules (`colocate-unit-tests`, `tests-dir-is-src-only`,
`test-dir-layout` and `no-spec-suffix`) match every file, so their `files` and
`ignores` globs alone decide what fires. `ast-grep test` runs snippets with no
path, so it can't exercise them. To check a change to one, scan a real tree with
a misplaced file in it. `tests-dir-is-src-only` also skips `dist/`, where `tsc`
emits each test's declarations, because ast-grep reads `.gitignore` only inside
a git repo.

An existing repo adopting the `struct` check with `init --add struct` gets
`no-deep-sibling-import.yml` alone. The other nine are style and layout
decisions the repo has already made its own way. Copy in any you agree with from
`node_modules/checkride/templates/ts/shared/rules/`.

The cross-package boundary is fallow's, not ast-grep's, and it only applies to
the **monorepo** shape: fallow's `boundary-violation` rule enforces that
reusable `libs/*` never import from deployable `apps/*`. The **flat** shape has
no such split — its boundaries are entirely the within-package module rules
above. (Naming every sibling module as its own fallow zone would be unwieldy;
ast-grep's structural patterns fit the per-package convention far better, which
is why the two tools divide the work this way.)

## Layers: which way imports point

The index rule says how one module reaches another. It doesn't say which
modules may. Without a second rule, a small utility can import the code that
calls it, and from then on neither can be tested, moved or understood without
the other. A cycle check catches that only once the loop closes.

checkride's own source declares the direction. Its modules sit in six layers,
and a module imports its own layer and the ones beneath it, never one above:

![checkride's source modules in six layers, from entry at the top through commands, engine, domain and platform to leaf at the bottom. Imports point down.](./diagrams/layers.svg)

The layers are boundary zones in `fallow.toml`, held by the `dead` slot:

```toml
[[boundaries.zones]]
name = "leaf"
patterns = ["src/atomic.ts", "src/contain.ts", "src/git.ts", "src/json.ts"]

[[boundaries.zones]]
name = "platform"
patterns = ["src/channel.ts", "src/artifacts/**", "src/launch/**"]

[[boundaries.rules]]
from = "leaf"
allow = []

[[boundaries.rules]]
from = "platform"
allow = ["leaf"]
allowTypeOnly = ["engine"]

[boundaries.coverage]
requireAllFiles = true
```

Three details make it hold up in practice:

- **`allowTypeOnly`** lets a lower layer name a type a higher one declares,
  and nothing of it that runs. Here the modules that read `summary.json` from
  disk name the shape the engine writes.
- **Tests are a zone of their own**, listed first, and may import any layer. A
  test drives its module through whatever the case needs.
- **`requireAllFiles`** turns a new file that joins no zone into a finding, so
  the list can't fall behind the tree.

The order wasn't designed up front. It is the order the import graph already
had, written down so that it stays. To find yours, list which module imports
which, and sort so that every arrow points the same way. Where one doesn't,
that import is the first thing to fix.
[`examples/module-boundaries`](../examples/module-boundaries/) is a small repo
with zones between domains.

## Why it pays off

The abstract benefits of deep modules show up as concrete properties here:

1. **Refactor without ripple.** Renaming `tokens.ts` to `jwt.ts` inside `auth/`
   cannot break another module — nothing outside `auth/` was allowed to name it.
   The hidden implementation is genuinely free to change.
2. **The reader's mental model stays shallow.** Someone working in `payments/`
   sees `auth`'s interface and nothing else. They never have to hold `auth`'s
   internals in their head to make progress.
3. **Agents find the right edit point.** Asked "where does authentication
   happen?", an agent reads `auth/index.ts` and has the surface area at once,
   instead of wandering through internals guessing what's public.
4. **Parallel work stays out of each other's way.** Because the only shared
   contact point between two modules is a low-churn barrel, two changes in two
   modules touch disjoint files — so humans and agents working different tickets
   rarely collide, and merge conflicts stay rare.

The cost is one extra file per folder module and one import hop. The benefit
compounds with codebase size.

## Working in this layout

**Add a module.** Create `src/<name>/index.ts`, re-export what's public, add
implementation files beside it, and import it elsewhere as `'../<name>/index.js'`.
Then `pnpm check`.

**Promote a file to a folder module.** When `src/foo.ts` outgrows a single
file: make `src/foo/`, move the code into focused internal files (split as
needed), add `src/foo/index.ts` re-exporting the public symbols, and update
outside imports from `'./foo.js'` to `'./foo/index.js'`. Then `pnpm check`.

**When a sibling needs deep access — don't grant it.** A sibling reaching for
another sibling's internals almost always means the abstraction is wrong in one
of three ways: the two modules are really one (collapse them), the shared piece
belongs in a third module (extract it), or the interface is missing an export
(add it to the `index.ts`). Suppressing the rule is a last resort and is itself a
smell to revisit — the point of the boundary is to force this conversation.

## Making it your own

The deep-module *principle* is universal; the *rule pack above is a default*,
not something baked into checkride. The `struct` slot simply runs whatever
ast-grep rules live in your `rules/` directory, so you own the convention:

- **A different convention, same language.** Maybe you hide internals behind a
  `public/` folder, a naming prefix, or an explicit allowed-import list instead
  of a barrel. Edit or replace the rules in `rules/`; `struct` enforces the new
  shape with no change to checkride.
- **Another language.** ast-grep is polyglot. Set each rule's `language`
  (`typescript`, `python`, `go`, `rust`, …) and the same slot enforces module
  boundaries there. `init --lang go` and `init --lang rust` start you off.
  Their compilers already hold the boundary, Go's at `internal/` and Rust's at
  its module privacy, so the dialect rules they ship under `rules/go/` and
  `rules/rust/` keep each interface legible instead: no dot imports, no import
  aliases and no `init` outside `package main` in Go, and no glob imports or
  glob re-exports in Rust.
  [`examples/python-project`](../examples/python-project/) runs two Python
  rules the same way.
- **Beyond ast-grep.** When a boundary is easier to express in another
  ecosystem's tool — `import-linter` (Python), `depguard` (Go),
  `dependency-cruiser` (JS) — wire it up as a
  [custom check](./tools.md#when-to-write-a-custom-check) instead of forcing it
  into an ast-grep pattern.

Whatever the encoding, the target is the same one Ousterhout describes: a small
interface in front of a substantial, hidden implementation. See
[AGENTS.md](../AGENTS.md) for the conventions as agents receive them, and
[docs/tools.md](./tools.md) for the tools that enforce them.
