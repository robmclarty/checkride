# Tools and installation

checkride has **no runtime dependency on any tool it runs**. This page covers
the ts and repo packs, the tools a TypeScript repo runs: for each of their
slots checkride spawns `<pm> exec <tool>` — where `<pm>` is your repo's package
manager (see [Package managers](#package-managers) below) — so the tools are
ordinary project `devDependencies`, pinned and owned by your repository.
"Installing a missing tool" therefore means adding an npm package — not a
separate system binary. The bash, go, rust, python, terraform and odin packs resolve
their tools through their own pin chains instead (`go.mod`,
`rust-toolchain.toml`, `uv.lock`, `.terraform-version`, a `mise.toml`, then
`PATH`); [Packs and pins](./packs.md) covers each one.

The tooling has two layers:

1. **System prerequisites** — installed outside the project, once per machine.
2. **Slot tools** — installed into the project with pnpm.

## Slots and adapters

A **slot** is a role in the pipeline (order matters — cheapest first). An
**adapter** is a concrete tool that fills a slot. Each slot has one blessed
default; alternates are wired so checkride can run them, but `init` only
generates config for the blessed default. A slot's **scope** says what it
checks: a `target` slot checks one language's code, once for each target
whose pack fills it, and a `repo` slot checks the repo as a whole, once. The
tools below are the ts and repo packs'; the bash, go, rust, python, terraform and
odin packs fill the target slots with their own (see
[Packs and pins](./packs.md)).

| Slot       | Scope  | Role                                   | Blessed default     | Alternates       |
| ---------- | ------ | -------------------------------------- | ------------------- | ---------------- |
| `types`    | target | Type checking                          | `tsc --build`       | —                |
| `format`   | target | Formatting (opt-in)                    | `prettier`          | `biome-format`   |
| `lint`     | target | Linting                                | `oxlint`            | `biome`, `eslint`|
| `struct`   | repo   | Structural rules (deep modules by default) | `ast-grep`      | —                |
| `dead`     | target | Dead code, deps, cycles, boundaries    | `fallow` (dead-code)| `knip`           |
| `dupes`    | target | Code duplication (opt-in)              | `fallow` (clones)   | —                |
| `health`   | target | Complexity / maintainability (opt-in)  | `fallow` (health)   | —                |
| `test`     | target | Tests + coverage                       | `vitest`            | `jest`           |
| `docs`     | repo   | Markdown lint                          | `markdownlint-cli2` | `rumdl`          |
| `links`    | repo   | Relative markdown links resolve        | built-in            | —                |
| `spell`    | repo   | Spelling                               | `cspell`            | `typos`          |
| `prose`    | repo   | Writing style (opt-in)                 | `vale`              | —                |
| `mutation` | target | Mutation testing (opt-in)              | `stryker`           | —                |
| `security` | target | Dependency audit (opt-in)              | `pnpm audit`        | —                |
| `build`    | target | Runs the consumer's build script (opt-in) | `<pm> run build` | —                |
| `publint`  | target | Package publishing lint (opt-in)       | `publint`           | —                |
| `attw`     | target | Type resolution across module systems (opt-in) | `attw --pack`| —                |
| `pack`     | target | Tarball ships the right files (opt-in) | built-in            | —                |
| `smoke`    | target | Built package imports cleanly (opt-in) | built-in            | —                |
| `snippets` | target | Tagged doc fences type-check (opt-in)  | built-in (`tsc`)    | —                |
| `unclaimed` | repo   | Every toolchain marker sits in a target (with `targets`) | built-in | — |
| `schema`   | repo   | Data files satisfy their JSON Schemas (with `schemas`) | built-in | — |

Most of these tools you already know. The one unfamiliar name, `fallow`, is a
Rust-native codebase-analysis tool covering dead code, duplication, and
complexity; [Slot tools](#slot-tools) below covers it and every other
adapter of the ts and repo packs.

Zero-config: for each slot, checkride runs the first adapter whose config file
exists, and skips slots with no detected tool. The Node-free alternates
`rumdl` and `typos` are detected only where a tool can come from `mise.toml`
or `PATH`: a repo that declares `targets`, or one whose root marks another
pack. A repo checked as ts runs its tools through its package manager alone,
which can't install them. The core has **no runtime dependency** on any
checked tool: it spawns each one through its pack's pin chain (the project's
package manager, a language's own pin file such as `go.mod`, a `mise.toml`,
then `PATH`), so the project owns the pinned tool versions.

**Opt-in slots** (`format`, `dupes`, `health`, `prose`, `mutation`, `security`, `build`,
`publint`, `attw`, `pack`, `smoke`, `snippets`) stay out of the
default run so adopting checkride — or bumping its version — never turns a repo red on a
check it didn't ask for. Turn one on with `--include <slot>` (or `--all`), or by **naming
its tool in `checks`**: an entry like `"format": "prettier"` opts the slot into every
run. One that only tunes the slot, such as `{ "timeout": 60 }`, names no tool and doesn't:
add `"optIn": false` to it to run the slot with the tool detection finds.
`checkride fix` then runs its write form (for example `prettier --write`) alongside the
other fixers. `format` sits before `lint` so the tree is tidy before the linters look.

`unclaimed` isn't opt-in but **inactive** until the config declares `targets`:
then it fails when a toolchain marker, such as a `package.json` or a
`go.mod`, sits outside every target of its language, a directory of code no
check reads. Without `targets` it stays out of
every run, `--all` included, and naming it with `--only unclaimed` records it
as skipped with the reason.

`schema` is inactive the same way, until the config holds a `schemas` rule.
Then it validates the files each rule names (JSON, JSONC, YAML, or a Markdown
file's YAML frontmatter) against a JSON Schema: one the repo keeps, or one of
the three that ship, `checkride:agent-skill`, `checkride:checkride-config`
and `checkride:checkride-local`.
A rule that matches no file fails, and so does a file that doesn't parse.
[Configuration § Validate data files](./configuration.md#validate-data-files)
shows the config, and [the `schema` slot](#the-schema-slot-data-files-against-json-schemas)
below covers the rest.

To configure an opt-in slot without opting it in, or to hold a default slot
back to the full sweep, give its entry `"optIn"`: see
[Configure a slot without opting it in](#configure-a-slot-without-opting-it-in).
`publint` and `attw`, with `build`, `pack`, `smoke` and `snippets`, are the
[publish-ready bundle](#the-publish-ready-bundle), for a package you ship to
npm.

### Language packs

A **pack** fills the target slots for one language: its tools, resolved
through the pins the repo already keeps, and an environment that keeps its
checks offline. A repo whose root marks one language runs that pack with no
config. A repo with several, or one language in several places, declares
[targets](./targets.md), and each target runs its pack's checks from its
own root, as `web:lint` or `api:test`. Each pack's blessed tool per slot, with
the alternates and every argv in [Packs and pins](./packs.md):

| Pack | Root marker | `types` | `lint` | `dead` | `test` | Opt-in | Pinned by |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `ts` | `package.json`, `tsconfig.json` | tsc | oxlint | fallow | vitest | prettier, fallow's dupes and health, stryker, pnpm audit, the publish bundle | the lockfile |
| `go` | `go.mod`, `go.work` | go build | golangci-lint | deadcode | go test | gofmt, govulncheck | `go.mod` tool directives, then `mise.toml`, then `PATH` |
| `rust` | `Cargo.toml` | cargo check | clippy | cargo-machete | nextest | rustfmt, doctests, cargo-deny, cargo-mutants | `rust-toolchain.toml`, then `mise.toml`, then `PATH` |
| `python` | `pyproject.toml`, `setup.cfg`, `setup.py` | mypy | ruff | — | pytest | ruff format | `uv.lock`, then `mise.toml`, then `PATH` |
| `terraform` | `.terraform.lock.hcl`, `*.tf` | terraform validate | tflint | — | — | terraform fmt, trivy | `.terraform-version` or `.opentofu-version`, then `mise.toml`, then `PATH` |
| `odin` | `*.odin` | odin check | odin check `-vet` | odin check `-vet-unused-procedures` | odin test | — | `mise.toml`, then `PATH` |
| `bash` | none: a target's shell files | — | shellcheck | — | — | shfmt | `mise.toml`, then `PATH` |

The repo pack's slots (`struct`, `docs`, `links`, `spell`, `prose` and
`unclaimed`) run once for the whole repo, whatever languages it holds, with
the tools in the table above. A check never downloads anything: Go, cargo, pip
and uv run with their downloads switched off, so the repo fetches first
(`go mod download`, `cargo fetch`, `uv sync`, `terraform init -backend=false`),
and a check that needs the step names it. Each check records the copy that ran
as `pin_source` and `tool_version` in the summary, a go check the Go release
it ran on as `toolchain_version`, and `requirePins: true` fails a check whose
tool only `PATH` provides.

## System prerequisites

| Tool | Minimum | Install |
| ---- | ------- | ------- |
| Node | `>=22.18` | <https://nodejs.org> or `nvm install 22 && nvm use 22` (24 and 26 work too) |
| a package manager | pnpm `>=9` (default) / npm / yarn / bun | pnpm: `npm install -g pnpm` |
| git  | any | <https://git-scm.com/downloads> |

A repo with no `package.json` runs checkride through mise instead, which
installs Node beside it; see [Installing checkride](./distribution.md).

`--changed`, `recover` and `baseline diff` read history through git.
`checkride baseline diff <ref>` resolves `<ref>` in the local repository, so
in a shallow clone (CI's `fetch-depth: 1`, a sandbox checkout) fetch the ref
first, or the command exits 2 naming it.

The commands in this doc use pnpm's forms; on another manager, substitute yours
per the [Package managers](#package-managers) table below.

Check them with `pnpm exec checkride doctor`.

## Package managers

checkride detects your repo's package manager and runs each tool through it, so
pnpm is the default but not a requirement. Detection uses the `packageManager`
field in `package.json` first, then the lockfile:

| Lockfile | Manager | Exec form |
| -------- | ------- | --------- |
| `pnpm-lock.yaml` | pnpm (default) | `pnpm exec <tool>` |
| `package-lock.json` / `npm-shrinkwrap.json` | npm | `npx --no-install <tool>` |
| `yarn.lock` | yarn | `yarn <tool>` |
| `bun.lock` / `bun.lockb` | bun | `bunx --no-install <tool>` |

`yarn <tool>` runs a `package.json` script of that name before the tool, so
where there is one, checkride runs `yarn exec -- <tool>` instead, which never
runs a script. A script that only hands over to the tool, `oxlint` alone or
yarn 4's `run -T oxlint`, still runs: that second form is how a workspace
package reaches a tool only the root depends on.

With no lockfile or field, checkride falls back to pnpm. A target's checks
and fixers take the nearest declaration from the target's root up to the
repo root, so a target with its own lockfile runs under its own manager, and
a workspace package that declares neither runs under the root's. An
`npm-shrinkwrap.json` counts at the repo root alone, since a package can hold
one for the people who install it. `doctor`
prints the detected manager at the top of its report and verifies that
manager is on your PATH (pnpm keeps its `>=9` floor; the others are
presence-only for now).

Every command checkride generates is spelled for that manager: the `check`
alias the stop gate runs, the AGENTS.md stanza, and each adapter's canonical
`pnpm exec <tool>`, which becomes the exec form in the table. `init` and
`agent-setup` report the manager under their headline. Two of the ts pack's
slots are manager-specific: its opt-in `security` slot is `pnpm audit` (pnpm
only), and the `pack` slot's dry-run speaks pnpm's and npm's `pack --json`
(pnpm or npm); each reports itself **unavailable** elsewhere rather than
failing. The go, rust and terraform packs fill `security` with govulncheck,
cargo-deny and trivy.

**A check never fetches a tool from the registry.** `npx` and `bunx` will
otherwise download a missing package and run it — and because a check is
spawned without a TTY, neither stops to ask first, so a gate could silently
pull an unpinned `latest` for a tool the repo never declared. checkride passes
`--no-install` to both; a tool that has to be downloaded now fails its slot.

**A slot's tool must be a dependency of your repo.** `--no-install` stops the
*download*, not every fallback: both launchers will still run a copy sitting in
their global cache from some earlier, unrelated `npx`/`bunx` invocation on that
machine. That leaves the weaker guarantee "nothing new is fetched mid-run"
rather than "only what this repo declared" — and a gate resting on it reports a
different verdict per machine, passing for a developer whose cache happens to
hold a tool and failing on the clean checkout that is your CI runner.

So before spawning under `npx`/`bunx`, checkride resolves the tool's binary in
the local tree — `node_modules/.bin/<tool>`, searched from the check's directory
upward, so a tool hoisted to a workspace root counts. The search **stops at the
repo root** (a `.git` or a lockfile): a stray `node_modules` in some parent of
your checkout is the launcher-cache problem wearing a different hat, and
accepting one would put the verdict back on machine state. A slot whose tool
doesn't resolve fails there — exit 1, a finding like any other — naming the tool
and the install command, rather than handing you the launcher's own error.
`pnpm exec` and `yarn` resolve from the project tree already and are not
pre-flighted. `yarn exec` is, since it also runs a copy from `PATH`, except
under an install with no `node_modules/.bin` to look in: Yarn PnP's, or its
pnpm linker's.

The practical consequence: **adding a tool's config file is not enough to turn
its slot on.** Install the tool too (`doctor` reports which active slots are
missing theirs).

### Yarn Plug'n'Play

A PnP project has no `node_modules/` at all — the install artifact is
`.pnp.cjs`, and binaries resolve through Yarn's runtime rather than a
`node_modules/.bin` directory. `doctor` detects that layout and changes both of
its questions accordingly: `install` is satisfied by `.pnp.cjs` plus the
lockfile, and each slot's tool is resolved with `yarn bin <tool>` instead of a
path test. A tool that genuinely does not resolve is still reported missing, so
the looser question does not become a softer one. A `yarn bin` that times out is
reported `unknown` rather than missing — the probe not answering is not evidence
the tool is absent, and "install it" would be the wrong advice.

Detection is gated on yarn, so a `.pnp.cjs` left behind by a migration *off*
Yarn will not reroute an npm or pnpm repo. `nodeLinker: pnpm` writes a
`node_modules/` with no `.bin` in it, so `doctor` asks `yarn bin` there too.

A preset package that `extends` names stays in Yarn's cache, which is in your
home folder unless `.yarnrc.yml` says otherwise. Yarn tells only the processes
it starts where each package is, so run `yarn checkride`, or a `package.json`
script that does. A checkride started another way, by `npx` or from a global
install, exits 2 and says to run it through Yarn. A preset kept in the repo as
a JSON file loads either way.

One slot can't run from a PnP install. The
[`schema` slot](#the-schema-slot-data-files-against-json-schemas) reads its
three libraries from `node_modules`, which PnP doesn't write, so there the
check and its `doctor` row say so, and name the two ways out: the standalone
binary, which bundles them, or `nodeLinker: node-modules` in `.yarnrc.yml`.

TypeScript 7 doesn't resolve packages through PnP yet
([TypeScript #63769](https://github.com/microsoft/TypeScript/issues/63769)), so
there `types`, and a `build` or `snippets` that runs the same compiler, find no
dependency's types. Yarn patches the releases before 7 for this, so a PnP repo
stays on TypeScript 6, or sets `nodeLinker: node-modules`. oxlint's type-aware
rules run on the native compiler whichever TypeScript a repo has. Under PnP they
report a tsconfig whose `types` names a package as invalid. Where none does,
they take what a package exports as untyped, so they can miss a finding without
saying so.

Two slots are manager-specific. `security` runs `pnpm audit`, whose flags
and JSON shape don't port across managers, so on npm/yarn/bun the slot is
reported **unavailable** until a per-manager audit adapter lands (`pack` is
the other: its built-in speaks pnpm's and npm's `pack --dry-run --json`, and
reports itself unavailable under yarn or bun the same way). checkride
evaluates the audit JSON itself and gates at the `--audit-level` the adapter's
args declare. Some pnpm releases exit 1 for *any* advisory in JSON mode,
while others apply the level first. checkride counts each
severity from the report's `advisories` map. Where the map is absent, it
uses the `metadata.vulnerabilities` totals. If a map entry lacks a severity,
the totals can still confirm a failure. Unknown severities, missing or
malformed counts and unexplained failures of pnpm itself all leave the
audit unverified and the slot red. An advisory the repo ignores in
`pnpm-workspace.yaml`'s `auditConfig.ignoreGhsas` leaves the gate. pnpm 11
drops it from the map but still counts it in the totals. The audit is a
network call, so its wait is bounded: the adapter's args carry
`--fetch-retries=1 --fetch-timeout=15000`, and an advisory endpoint that never
answers turns the slot red in about 40 seconds rather than pnpm's default four
minutes. pnpm 9, 10 and 12 refuse those flags on `audit`, so the built-in takes
each `--fetch-<setting>` flag out of the args and sets it as the variables
pnpm reads instead, `npm_config_fetch_timeout` for pnpm 10 and earlier and
`pnpm_config_fetch_timeout` for 11 and later, and likewise for the rest. A
config that overrides the args sets its own, or none. That red
is reported as `exit_code: -1` — could not verify, not a finding — with pnpm's
own message on the slot's reason line and in `.check/security.stderr.txt`.
Every other slot runs identically regardless of manager.

A repo whose `docs` slot runs markdownlint-cli2 has braces 3.0.3 in its tree,
through globby and micromatch, and braces has a high advisory no release fixes
(GHSA-vfj7-8cjw-p6xm): a pattern nested about 5,000 deep, inside its length
cap, overflows the stack. Since every braces version is in the advisory's
range, no override clears it. checkride carries the upstream fix,
micromatch/braces#88, as a pnpm patch that refuses nesting deeper than 128,
[`patches/braces@3.0.3.patch`](../patches/braces@3.0.3.patch), and ignores the
advisory in `auditConfig.ignoreGhsas`, since `pnpm audit` matches by version
and can't see a patch. To carry the same fix, copy the patch file, add
its entry to `pnpm-workspace.yaml` and run `pnpm install`. Check that every
copy of braces in your lockfile uses that patch before adding the one
advisory to `ignoreGhsas`.

```yaml
patchedDependencies:
  braces@3.0.3: patches/braces@3.0.3.patch
auditConfig:
  ignoreGhsas:
    - GHSA-vfj7-8cjw-p6xm
```

Keep the rest of the advisories visible. This repo also ignores an
advisory on picomatch because it patches both copies separately. Check the
lockfile again when a version changes, since an ignore covers every version
and each patch here covers just one.

### Launcher quirks checkride works around

Most of these are the kind of thing you only find by debugging a failure, so
they are recorded here rather than rediscovered.

**pnpm narrates its dependency check on stdout.** Before `run` and `exec`, pnpm
verifies dependencies and prints `Already up to date` / `Done in Xms using pnpm
vN` — to **stdout**, ahead of the tool's own output — whenever no outer pnpm
process has already done so. That preamble lands in front of a tool's JSON. The
symptom is memorable: running `node dist/cli.js` directly failed `dead`,
`dupes` and `health` with "did not emit valid JSON", while the identical gate
under `pnpm run check` passed, because there the outer pnpm had already
verified and the inner `exec` stayed quiet.

checkride prepends `--config.verify-deps-before-run=false` to every `pnpm
exec`/`pnpm run` it spawns. That override is the only form that works:
`--silent` and `--reporter=silent` do not suppress the narration, the
`npm_config_verify_deps_before_run` environment variable is not read, and the
flag must come *before* `exec` — after it, pnpm treats it as the tool's own
argument and fails. Unknown config keys are accepted and ignored by every pnpm
in the supported range (`engines.pnpm >= 9`, verified against 9, 10 and 11), so
it is applied unconditionally rather than gated on a version.

Belt and braces: checkride's JSON reader tolerates a leading preamble anyway,
because a consumer's launcher is not checkride's to pin. It drops what a package
manager prints after a script that failed too, pnpm's
`[ELIFECYCLE] Command failed with exit code 1.` and yarn 1's footer, which land
behind the report of a check that runs `pnpm run <script>` without `--silent`.
See [the contract](./contract.md#checksummaryjson) for exactly how much it skips.

**yarn 1 wraps a command's output in lines of its own.** It prints
`yarn run v1.22.22` and the command above it, and `Done in 0.42s.` or a link to
its docs below, all on **stdout**. The JSON reader above skips them, but a
harness reads a stop hook's stdout only when it is JSON alone, so a red gate let
the turn end. The gate script calls `yarn run --silent checkride gate`, which
drops those lines and keeps the exit code. yarn 2 and later print none of them,
and take the flag only after `run`: `yarn --silent <tool>` is an error there.

**`npx` and `bunx` install what they cannot find.** Covered above — this is why
both carry `--no-install`.

**`pnpm run` enforces `engines`; `pnpm exec` does not.** In a repo with
`engines.node` (and `engineStrict`), `pnpm run <script>` aborts with
`ERR_PNPM_UNSUPPORTED_ENGINE` and **exit 1** before the script runs, while
`pnpm exec <tool>` on the same repo and the same Node runs fine. That asymmetry
is why the failure surfaces where it does: the generated hook script's
`pnpm exec checkride gate` succeeds, and the `pnpm run check` that `gate` spawns
is what dies — so the symptom is checkride's own `✘ red in 265ms`, not a hook
that never started. Exit 1 is also a red pipeline's code, which is why the gate
reads the output rather than the status to tell them apart. See
[Node pins and hook context](#node-pins-and-hook-context).

**A `packageManager` pin pnpm can't switch to refuses every pnpm command.**
When `packageManager` or `devEngines.packageManager` names a pnpm the one on
`PATH` doesn't satisfy, and pnpm can't switch to it (a range such as `11.x`,
or `onFail: "error"`), pnpm refuses `--version`, `exec` and `run` alike and
exits 1: pnpm 12 with `ERR_PNPM_BAD_PM_VERSION`, pnpm 11 with
`[ERROR] This project is configured to use 10.x of pnpm` for a `10.x` pin.
`doctor`'s pnpm row names the refusal, a red check's status line and its
digest section say which pin refused which pnpm, and the gate stands down on
it, because the fix is the machine's pnpm, not an edit. Under a package
manager entry the refusal stops the hook's own `pnpm exec checkride gate`, and
the generated hook tells it apart by a `pnpm --version` that fails too. A pin that names another package manager
(`ERR_PNPM_OTHER_PM_EXPECTED`, or corepack's
`has a "packageManager" field`) stands the gate down the same way.

## Node pins and hook context

Agent harnesses run their hooks in a **non-login shell**. A version manager puts
its shims on `PATH` from a shell rc file, so the hook never sees them: it gets
whatever `node` the machine defaults to, not the one your terminal has. With
`nvm alias default 24` and a repo pinning `>=22 <23`, every hook arrives on the
wrong Node — and in a repo with `engineStrict`, the package manager then refuses
to run anything at all.

checkride handles this in two halves.

**It aligns, when it can.** Before running the check script, if the repo names an
exact interpreter and the running Node does not satisfy it, checkride prepends a
matching installed Node's `bin` to the child's `PATH`:

```text
checkride: running the check on Node 22.22.3 from ~/.nvm/versions/node/v22.22.3/bin
(.nvmrc pins 22.22.3; this hook started on 24.9.0).
```

The rules are deliberately narrow, because which interpreter a pipeline runs on
is not a thing to change quietly:

| Rule | Why |
| ---- | --- |
| Only `.nvmrc` / `.node-version` | These name an exact version. `engines.node` is a *range* — a compatibility declaration, not an instruction to switch interpreters — so it is read only to explain a failure. An alias (`lts/*`, `node`) is not resolvable without the version manager, and is treated as no pin. |
| Only when the running Node fails the pin | A healthy environment is never touched. |
| Only an already-installed interpreter | Searched under `~/.nvm`, `~/.local/share/fnm`, `~/.fnm`, `~/.nodenv`, `~/.asdf`, `~/.volta`, `~/n`. Nothing is downloaded, and no version manager is invoked — under a non-login shell `nvm` is a shell function, not a binary. |
| Never silently | The line above is printed on every aligned run, red or green. |

**It names the cause, when it cannot.** If nothing satisfying the pin is
installed, checkride changes nothing and the gate reports `could not run` rather
than a red, naming the pin, the Node the hook got, and the lever. What it must
never do is report a launch that never happened as a verdict on your code.

Since no edit can put a Node on the hook's `PATH`, that verdict **stands down**
rather than blocking: it exits 0 with no `decision`, having said that nothing was
verified. Blocking would re-ask the same agent every turn for a fix it cannot
make. See [the contract](./contract.md) for the full split.

`CHECKRIDE_NODE_BIN` is the escape hatch, and the wrapping point for a layout
checkride does not know:

```bash
CHECKRIDE_NODE_BIN=/opt/node/22.22.3/bin   # prepend this, whatever the repo pins
CHECKRIDE_NODE_BIN=off                      # never align; leave PATH alone
```

`checkride doctor` reports what it can see of this from your shell — the `node
pin` row names the install a hook would be aligned to, or says none was found.
It is never required, so it flags the risk without failing a repo that works.

Two pnpm-version notes for the publish slots: `pack` prefers
`pnpm pack --dry-run` (added in pnpm 10.26.0) and, on an older pnpm that
rejects the flag, falls back automatically to a real pack into a temp
directory outside the repo, deleting the tarball after reading the file list —
same verdict either way.

## Slot tools

Each slot is filled by one tool. A slot no config entry names runs only when
its detect file is present (built-in checks always run). The default tool per
slot in the ts and repo packs (every other pack's are in
[Packs and pins](./packs.md)):

| Slot | Tool | Install with | Detect file |
| ---- | ---- | ------------ | ----------- |
| `types` | `tsc` | `pnpm add -D typescript @types/node` | `tsconfig.json` |
| `format` | `prettier` (opt-in) | `pnpm add -D prettier` | `.prettierrc.json` |
| `lint` | `oxlint` | `pnpm add -D oxlint oxlint-tsgolint` | `.oxlintrc.json` |
| `struct` | `ast-grep` | `pnpm add -D @ast-grep/cli` | `sgconfig.yml` |
| `dead` | `fallow` (dead-code) | `pnpm add -D fallow` | `fallow.toml` |
| `dupes` | `fallow` (duplication, opt-in) | `pnpm add -D fallow` | `fallow.toml` |
| `health` | `fallow` (complexity, opt-in) | `pnpm add -D fallow` | `fallow.toml` |
| `test` | `vitest` | `pnpm add -D vitest @vitest/coverage-v8` | `vitest.config.ts` |
| `docs` | `markdownlint-cli2` | `pnpm add -D markdownlint-cli2` | `.markdownlint-cli2.jsonc` |
| `links` | built-in | — (always available) | — |
| `spell` | `cspell` | `pnpm add -D cspell` | `cspell.json` |
| `prose` | `vale` (opt-in) | `pnpm add -D @vvago/vale` | `.vale.ini` |
| `mutation` | `stryker` (opt-in) | `pnpm add -D @stryker-mutator/core @stryker-mutator/vitest-runner` | `stryker.config.mjs` |
| `security` | `pnpm audit` | — (built into pnpm) | — (opt-in) |
| `publint` | `publint` | `pnpm add -D publint` | — (opt-in) |
| `attw` | `attw` | `pnpm add -D @arethetypeswrong/cli` | — (opt-in) |
| `build` | consumer's `build` script (opt-in) | — (built-in) | `scripts.build` |
| `pack` | built-in (opt-in) | — (built-in) | `exports`/`main`/`types`/`bin` + `README` |
| `smoke` | built-in (opt-in) | — (built-in) | `exports` (fallback `main`) |
| `snippets` | built-in (opt-in) | — (built-in) | tagged doc fences (README + `docs/*.md`) |

Note the npm package names differ from the binary names: `ast-grep` ships in the
`@ast-grep/cli` package, `stryker` ships in `@stryker-mutator/core`, `attw`
ships in `@arethetypeswrong/cli`, and `vale` ships in `@vvago/vale`.

The `mutation` slot ships **uncapped** (`timeout: 0`) by default — the one
catalogue slot that does, in the rust pack's cargo-mutants as in stryker. A
real stryker run legitimately takes from fifteen minutes to hours (a full run
over checkride itself takes about three), and
cargo-mutants builds and tests a crate once per mutant, both past the
ten-minute cap every other slot runs under, and because
`mutation` is opt-in and never part of the definition-of-done gate that cap
protects, letting it run to completion costs the gate nothing. It also runs
`single` (exclusive, nothing else in flight) because stryker saturates every core.

New projects start on TypeScript 7, the native compiler, and every default tool
above runs on it. checkride itself runs whatever TypeScript a project installs, so
a project on 5 or 6 keeps checking with its own compiler. TypeScript 7 no longer
ships the JavaScript compiler API older releases had, and some tools still need
it:

- **stryker** before 10.2.0 rewrites tsconfig files in its sandbox through that
  API and crashes under TypeScript 7 (`ts.parseConfigFileTextToJson is not a
  function`). Upgrade it, or point `tsconfigFile` in `stryker.config.mjs` at a
  file that doesn't exist: stryker then skips the rewrite, which the vitest
  runner doesn't need.
- **knip** 5 crashes at startup under TypeScript 7. Upgrade it: knip 6 parses
  without TypeScript.
- **typescript-eslint** supports TypeScript only up to 6.0, and **ts-jest** only
  up to 6. A project that relies on either stays on TypeScript 6 until they
  catch up.

Mutation testing on vitest 5 needs stryker's vitest runner at 10.1.1 or later.
The 10.0.0 runner filters tests by name with the separator vitest 4 used, so
under vitest 5 every mutant run executes zero tests, every mutant survives, and
no error says why
([stryker-js #6210](https://github.com/stryker-mutator/stryker-js/issues/6210),
fixed in 10.1.1). `init` pins `@stryker-mutator/core` and
`@stryker-mutator/vitest-runner` at 10.3.0; a project that added `mutation` on
10.0.0 bumps both, or stays on vitest 4.

And `fallow`, the one unfamiliar name in the table: a Rust-native
codebase-intelligence tool (unused code, duplication, circular dependencies,
complexity hotspots, architecture drift). checkride splits it across three slots
so each analysis gates and baselines on its own:

| Slot | What it finds | fallow 4 runs | fallow 3 runs | Default? |
| ---- | ------------- | ------------- | ------------- | -------- |
| `dead` | unused code, cycles, boundary violations | `fallow --only-analyses dead-code,architecture` | `fallow dead-code` | on (when fallow has a config) |
| `dupes` | code duplication (clones) | `fallow duplication` | `fallow dupes` | opt-in |
| `health` | function complexity / maintainability | `fallow health` | the same | opt-in |

`dupes` and `health` are **opt-in** (like `format`) so adopting checkride never
fails a repo on duplication or complexity it never signed up for. Enable them by
naming them in `checkride.config.json` (`"dupes": "fallow"`) or with `--include
dupes,health` / `--all`. All three share the one `fallow.toml`.

**checkride owns the pass/fail decision for fallow.** Unlike most slots —
where the tool's exit code is the verdict — checkride reads fallow's JSON and
gates on the issue count. That is deliberate: fallow exits `0` over a finding
whose rule is at `warn`, as most of its rules are unless you set them, so keying
off the exit code would let a green ✔ hide real issues. Reading the count gates
all three analyses uniformly, and an **unrecognized report fails loudly** rather
than passing silently. So a rule at `warn` still fails the slot: to drop one, set
it to `off`.

A gate of fallow's own that failed on something other than a finding fails the
slot too, and no baseline masks it: a file fallow couldn't parse under
`failOnParseError = true`, a coverage gap under fallow 3's
`coverage-gaps = "error"`, a score below its floor. The status line names it.

checkride reads **fallow 4**, which `init` pins at `4.1.0`, and **fallow 3**
from 3.5 on. fallow 4 renamed two of the commands, so each check runs the ones
its own copy takes: the installed release's, or, with nothing installed, those of
the lowest release your `package.json` admits. A fallow older than 3.5, or one
whose reports have a layout checkride doesn't know, fails the slot with a message
naming the version to install.

To move a repo from fallow 3 to 4:

```bash
pnpm add -D fallow@4
pnpm exec fallow migrate v4 --write   # rewrites fallow.toml in the new names
pnpm check
```

fallow 4 refuses the old names, such as `unused-exports` and `[duplicates]`, and
fallow 3.59 and later read the new ones. `checkride.baseline.json` carries over:
a finding keeps its key from one major to the other. Expect a few new ones all
the same. fallow 4 counts each `?.` in a function's complexity, has more rules on
by default, and gives some clones another fingerprint. It leaves every test file
out of duplication, helpers under `test/` included, unless `[duplication.tests]`
sets `ignore = false`.

An entry with its own `args` runs them as written on either major. If yours name
`fallow dead-code`, change them to `--only-analyses dead-code,architecture` when
you move: on fallow 4 `dead-code` alone reports no cycle and no boundary
violation.

Baselines work two ways, and you can use either:

- **checkride's own baseline** (`checkride baseline`) fingerprints each fallow
  finding (kind + file + symbol) into `checkride.baseline.json`, grandfathering
  today's findings so only *new* ones fail. This is the same baseline that covers
  `lint`, `struct`, `docs`, `spell` and `prose`, and it ratchets: a fixed
  finding is dropped on the next full run.
- **fallow's native suppression baseline** (`fallow dead-code --save-baseline
  <file>`, then gate with `--baseline <file>`) is an alternative if you prefer
  fallow to own the grandfathering. Prefer `--save-baseline` (exact-finding
  suppression) over the count-based `--save-regression-baseline`.

One number people go looking for: the `test` slot's coverage thresholds live in
`vitest.config.ts` (`test.coverage.thresholds` — the scaffold sets 70 across
the board), not in `checkride.config.json`. checkride just runs vitest; it has
no coverage setting of its own.

Some slots accept alternates that checkride will also run if it detects their
config: `format` → `biome-format`; `lint` → `biome` or `eslint`; `dead` → `knip`; `test`
→ `jest`; `docs` → `rumdl`; `spell` → `typos`. The blessed default is the one
`init` scaffolds; the rest just need their own config file present. rumdl and
typos are single binaries with no npm package, so they're detected only where a
tool can come from `mise.toml` or `PATH`: a repo that declares targets, or one
whose root marks a pack other than ts.

The `format` slot is **opt-in**: `checkride init --add format` scaffolds
`.prettierrc.json`, then enable it by naming it in `checkride.config.json`
(`"format": "prettier"`) or with `--include format`. Keeping it opt-in means
adopting checkride never fails a repo on formatting it never signed up for.

### Tuning the links check

The built-in `links` check walks every `*.md` under the repo (minus a built-in
exclude set — `node_modules`, `dist`, `.git`, the tool caches, the
dependencies a toolchain installs in the tree (`vendor`, `.venv`, `target`, and
the `.terraform` directories `terraform init` fills), and any directory named
`fixtures`) and fails on any relative link or image written inline,
`[text](target)`, whose target doesn't exist on disk. Links inside fenced code
blocks and inline code spans are skipped — a `[text](target)` shown as an
example isn't a link to verify. Neither a reference link, `[text][label]`, nor
a file with another extension, such as `.mdx`, is read. A target is read as
Markdown and URLs read it: a title after it, the
`<…>` around it, a `?query` and a `#fragment` are no part of the file's name,
and `%20` is a space. One with a URL's scheme or a host, `tel:` or
`//example.com`, is external and skipped, though a `file:` URL isn't. Two
config knobs adapt it to repos that would otherwise false-positive, so you can
retire a bespoke link-checker script:

```jsonc
"links": {
  "use": "links",
  "exclude": ["docs", "research", ".ridgeline"],  // skip these dirs on top of the built-ins
  "allowlist": ["^\\$\\{", "example\\.com"]        // regex sources; a matching target is never a miss
}
```

- **`exclude`** adds directory *names* to skip — for generated or vendored
  markdown (a `.ridgeline/` build store, illustrative specs under `research/`).
  It only adds: nothing removes a built-in name, so a repo can't opt a
  `fixtures/` directory back in. Markdown there is test data, and a broken
  link in it is usually deliberate; keep docs you want checked out of any
  directory named `fixtures`.
- **`allowlist`** is a list of regular-expression sources tested against each
  link *target*; a match is treated as valid. For deliberately illustrative
  links — template placeholders or example targets that never resolve on disk. A
  pattern that doesn't compile is a friendly `invalid checkride.config.json`
  error (exit 2), not a crash mid-run.

Both are ignored on any slot other than `links`.

A link is followed only inside the repository: the git work tree the check
runs in, or its own directory where there is none. So a package checked from
its own directory can link to the `LICENSE` at the top of its repo. A link
that leads further out, by `..` or through a symlink, is reported as leading
outside the repository, with `"outside": true` in `links.json`, whether or not
anything is there. checkride doesn't look, so a repo's markdown can't be used
to ask which paths exist on the machine that runs the check. A link you mean
to keep, to a sibling checkout, say, goes in the `allowlist`.

### The `spell` slot: common typos, not unknown words

<!-- cspell:ignore recieve seperate occured -->

The scaffolded `cspell.json` sets `"unknownWords": "report-common-typos"`, so
`spell` flags a word only when cspell holds a preferred correction for it — the
`recieve`, `seperate`, `occured` family of slips — and never a word it has not
met. A tool name, a domain term, or an identifier is not a finding. A red
`spell` is a misspelling to fix in place, not a word to allowlist, which is why
the scaffolded `words` list ships empty and can stay that way.

The trade is recall: a novel misspelling of an ordinary word, one no
common-typos list records, passes. In dictionary mode that recall was paid for
with an allowlist entry per piece of jargon; checkride's own ran to 87 words
that 37 of its 247 commits had to touch before the mode changed.

`language` is `en,en-GB`, so Canadian and British spellings (`colour`,
`behaviour`, `organise`) pass beside American ones. For strict Canadian —
`colour` but not `organise` — install `@cspell/dict-en-ca`, import it, and set
`language` to `en-CA`.

To flag every unknown word again, set `"unknownWords": "report-all"`; it is a
config line, not a different tool. Before changing modes on an existing repo,
preview what each would report:

```bash
cspell --report all   --words-only --unique .
cspell --report typos --words-only --unique .
```

## The `schema` slot: data files against JSON Schemas

The `schema` slot validates data files against JSON Schemas: a skill's
frontmatter, a service's config, a workflow file, a directory of labels. It's
a built-in, it checks the repo as a whole, and it runs once the config holds a
`schemas` rule. A repo with no `schemas`, or an empty list, has no `schema`
check in any run, `--all` included.

```jsonc
"schemas": [
  { "files": ["skills/*/SKILL.md"],       "schema": "checkride:agent-skill" },
  { "files": ["config/*.json"],           "schema": "schemas/service.schema.json" },
  { "files": [".github/workflows/*.yml"], "schema": "schemas/workflow.schema.json" },
  { "files": ["fixtures/**"],             "schema": "schemas/case.schema.json", "format": "jsonc" }
]
```

Each rule runs in order. Its files are the ones git lists at the repo root,
tracked or untracked but not ignored, that one of its `files` globs matches;
outside a git repo they're every file but those under `.git`, `node_modules`,
`target` and `vendor`. Globs take `**`, `*`, `?` and `{a,b}`. `schema` is a
bundled schema or a path from the repo root, never a URL.

The slot reads nothing outside the repository. That matters most under
`--static-only`, which checks a repo whose author you don't know, and whose
config could otherwise point the slot at any file on the machine and have its
contents printed in a finding. One rule covers every file it opens: the
file's real path, symlinks followed, is inside the repository root.

- A rule's `schema` that is absolute, in POSIX or Windows spelling (`/etc/x`,
  `C:\x`, `C:/x`, `\\server\share`), or that holds a `..` segment, stops
  the config from loading (exit 2).
- A schema file, or a file a `$ref` names, whose real path is outside the
  repository fails the check with a reason that names the reference. The
  file isn't opened.
- A matched data file whose real path is outside, a symlink that leaves the
  repo, is a finding on that file under the keyword `symlink`, and isn't
  read. A symlink to a file inside the repo is read as that file.

Otherwise it's a slot like the rest. `--only schema` and `--skip schema`
select it, and a `checks.schema` entry tunes its `timeout`, `order` and
`optIn`, or turns it off with `false`. Under `--changed` it still runs every
rule over every file: one changed schema can fail a file nobody touched.

A repo may already have a custom check named `schema`, a `command` of its
own. With no `schemas` rule it stays exactly that: a custom check, gated by
its `detect`, run after the catalogue. A config that holds both that check
and a `schemas` rule doesn't load (exit 2), since one would stand in for the
other unseen. Rename the custom check.

### Formats

`format` says how a rule's files are read:

| `format` | Reads | Extensions |
| --- | --- | --- |
| `json` | strict JSON, so a comment or a trailing comma is an error | `.json` |
| `jsonc` | JSON with comments and trailing commas | `.jsonc` |
| `yaml` | the YAML 1.2 core schema, with a duplicate key an error | `.yaml`, `.yml` |
| `frontmatter` | the YAML between a file's first line, which must be `---`, and the next line that is exactly `---` | `.md`, `.mdx` |

With no `format`, each file is read by its own extension, so one rule can
cover `*.{yml,yaml}`. A glob whose extension names none of them, `config/*`
or `*.toml`, stops the config from loading (exit 2) until the rule sets
`format`. A file that doesn't parse is a finding on that file, with its line
where the parser gives one, and so is a `frontmatter` file with no block. A
byte order mark at the head of a file, or of a schema, is dropped before
either is read.

### Validation

A schema is read as draft 2020-12 or draft-07, by its `$schema`, and as
2020-12 when it names none. Any other draft fails the check with the reason.
`format` keywords (`email`, `uri`, `date-time`) aren't asserted.

A `$ref` within the schema file works, by JSON pointer or to an `$id` the
file itself declares, and so does one to another file by relative path, read
from beside the file that names it. A `$ref` to the draft's own meta-schema
works too, since `ajv` carries it. A `$ref` to any other URL is a finding on
the schema file, because a check makes no network call: keep the schema it
names in the repo. Only a `$ref` where a schema can sit counts. One inside an
`enum`, a `default`, an `examples` entry or an `x-` annotation is data.

A schema that's missing, isn't JSON, or isn't a valid schema fails the check
before any file is read, with a reason that names it. For one that isn't
JSON the reason gives the line and column where it stops, and none of the
file's text. A rule that matches no
file is a finding too, on the config file, as a `prose` slot whose exemplars
are gone is: a config that points at nothing mustn't stay green.

### Bundled schemas

Three schemas ship with checkride, each named `checkride:<id>`. Any other id
stops the config from loading, with the three it could have been.

- **`checkride:agent-skill`** is for an Agent Skill's `SKILL.md`. The
  frontmatter needs a `name` of lowercase letters and digits in
  hyphen-separated words, at most 64 characters, and a `description` of 1 to
  1024 characters, and may hold anything else. One rule no JSON Schema can
  state is checked beside it: `name` equals the directory's name, so
  `skills/pdf/SKILL.md` is named `pdf`. That finding's keyword is
  `directory-name`.
- **`checkride:checkride-config`** is checkride's own config schema, for a
  repo that keeps more configs than the one it runs: a preset, an example, a
  named suite's.
- **`checkride:checkride-local`** is the schema of a
  [local target's](targets.md#local-targets) file, the `checkride.config.json`
  at its root, which holds less than a repo's own config does.

### The libraries it needs

checkride depends on nothing at run time, so the slot validates with three
libraries the repo installs. They're optional peer dependencies of the
package, loaded from `node_modules` at the repo root, and only when a rule
needs them:

| Library | Supported | Needed for |
| --- | --- | --- |
| `ajv` | 8.x (`^8.0.0`) | any rule |
| `yaml` | 2.x (`^2.0.0`) | a `yaml` or `frontmatter` rule |
| `jsonc-parser` | 3.x (`^3.0.0`) | a `jsonc` rule |

A config of `json` rules needs `ajv` alone. A library a rule needs and the
repo lacks, or holds at another major, fails the check before it reads a
file, exit 1, with the fix as its reason:

```text
✘ schema   the `schema` slot needs `yaml`, which is not installed in this project: run `pnpm add -D yaml@^2`
```

A copy another dependency happened to bring in doesn't count. Only a library
the repo itself declares is there on every machine. A Yarn Plug'n'Play
install has no `node_modules` for them to be read from, so its reason names
no install command: it says to run the standalone binary or to set
`nodeLinker: node-modules`. `checkride doctor` gives
the slot a row: the versions a run would load, or the library that's missing
and the command that installs it. The [standalone
binary](./distribution.md#the-standalone-binary) bundles all three, so a repo
with no Node needs nothing installed, and there a copy in the repo is never
consulted.

### What it writes

`.check/schema.json`, or the named suite's own directory, holds each rule
with how many files it matched, and every error:

```json
{
  "rules": [{ "schema": "checkride:agent-skill", "files": 3 }],
  "errors": [
    {
      "file": "skills/pdf/SKILL.md",
      "rule": 0,
      "instancePath": "/name",
      "keyword": "pattern",
      "message": "must match pattern \"^[a-z0-9]+(-[a-z0-9]+)*$\"",
      "line": 2
    },
    {
      "file": "skills/docx/SKILL.md",
      "rule": 0,
      "instancePath": "",
      "keyword": "required",
      "message": "must have required property 'description'",
      "param": "description",
      "line": 2
    }
  ]
}
```

`rule` is the rule's index in `schemas`, `instancePath` a JSON pointer into
the file, and `keyword` the JSON Schema keyword the value broke, or one of the
slot's own: `parse`, `frontmatter`, `files` for a rule that matched nothing,
`$ref` for a URL, `symlink` for a file that resolves outside the repo,
`directory-name`. `param` is there when the keyword names
what is at fault: the property a `required` error misses, the one an
`additionalProperties` error found, the name `propertyNames` refused. `line`
is there when the parser kept positions, which strict `json` doesn't.

The errors are findings like a linter's. A red run lists them beneath the
slot's line as `path:line  message  [keyword]`, `--annotate github` annotates
them, and a [baseline](./baseline.md) keys each by its file, keyword and
pointer, with its `param` where it has one, and never by its message. A
reworded pattern doesn't turn a grandfathered finding new, and a
grandfathered missing `name` doesn't cover a missing `description`.

## The publish-ready bundle

Four opt-in slots take the definition of done past static publishing lint
(`publint`, `attw`) and out to the artifact a consumer actually installs. Each is
a **built-in** (or runs the consumer's own `build`/`tsc`), so enabling them adds
**zero devDependencies** — nothing to install, nothing to pin.

| Slot | Wave | What it catches |
| ---- | ---- | --------------- |
| `build` | 10 | The package won't build — runs the consumer's `build` script so the checks below inspect fresh output, not stale `dist/`. |
| `pack` | 20 | The tarball ships the wrong files — packs a dry-run and fails if a required file (a resolved `exports`/`main`/`types`/`bin` target, or `README`) is missing, or a forbidden one (`src/`, tests, `.ts` sources) is present. |
| `smoke` | 20 | The built package throws on `import` — loads every `exports` entry through the package's own resolution and asserts each value export it declares is live at runtime. A name it passes on from anything but a relative path isn't looked for, since it may be a type. |
| `snippets` | any / 20 | Doc examples have rotted — type-checks the fenced code blocks tagged `<!-- snippet: check -->` in `README.md` and `docs/*.md`, against your source in any wave, or, as `snippets-dist`, against the built `.d.ts` in wave 20. |

Because they carry waves, the bundle **orders itself with no config**: `build`
runs first (wave 10), then `pack`, `smoke`, `publint` and `attw` share wave 20
and run concurrently against the built artifact. `snippets` checks your source
by default, so it needs no build and runs in any wave; `snippets-dist`, which
checks the built `.d.ts`, joins wave 20. Enable the bundle
with `--all`, with `--include build,pack,smoke,snippets`, or by naming each
slot's tool in `checkride.config.json`; `checkride init` on a library can
scaffold it for you.

### Configure a slot without opting it in

Naming an opt-in slot's tool in `checks` normally opts it into every run — which is a
problem when you only want to *configure* it. Giving `attw` an `esm-only`
profile, for instance, shouldn't drag `attw` (and, if you also name them,
`build`/`pack`/`smoke`) into the default `checkride` run. Add `"optIn": true` to
the entry to break that coupling:

```jsonc
"attw": {
  "use": "attw",
  "profile": "esm-only",   // shortcut for appending --profile esm-only to attw's args
  "optIn": true            // configured here, but runs only under --all / --include attw
}
```

The slot keeps its configuration but stays out of the default run, reachable with
`--all` or `--include attw`. The field is general: `"optIn": true` on a
normally default slot (or on a heavy custom check like an integration suite)
demotes it to full-sweep-only, and `"optIn": false` forces an opt-in slot into
the default run. `checkride doctor` reflects the result — a slot held back this
way lists as **opt-in**, not **default**.

The `profile` shortcut above is `attw`-specific: it appends `--profile <name>`
(for example `esm-only` for an ESM-only package, `node16`) to the attw invocation so you
don't retype the whole `args` array just to set one flag. It is ignored on any
other slot.

Two details worth knowing:

- **`snippets` has two modes.** The default `snippets` adapter checks the fenced
  examples against your **source**; naming `snippets-dist` instead
  (`"snippets": "snippets-dist"`) checks them against the built `.d.ts`, which is
  what a consumer sees. A slot opted in with **no** tagged fence anywhere is a
  hard error (opting in with nothing to check is a misconfiguration, not a
  vacuous pass) — tag a fence, or don't enable the slot.
- **`pack` is npm/pnpm only.** It shells the manager's `pack --dry-run`, whose
  JSON shape is shared by npm and pnpm; on yarn/bun the slot reports
  **unavailable** until a per-manager adapter lands, exactly like `security`.
  Under pnpm it checks the manifest that ships: the `exports`, `main`, `types`,
  `typings` and `bin` a `publishConfig` gives stand in for the manifest's own,
  and a `publishConfig.directory` is packed with the manifest found there.

## When to write a custom check

The slot catalogue covers what most repos share. A genuinely repo-specific
invariant is a **custom check** — a config entry keyed by a name that isn't a
built-in slot, running a plain command (see [Configuration](./configuration.md#custom-checks)
for the config shape).

A worked example: the origin repo (`fascicle`) enforces that every provider SDK
is declared as an *optional* peer dependency and that the root manifest never
carries `"private": true`. That's a manifest-shape rule no catalogue slot knows
about, so it lives in a `scripts/check-deps.mjs` and is wired as a custom check:

```jsonc
{
  "checks": {
    "deps": {
      "command": "node",
      "args": ["scripts/check-deps.mjs"]
    }
  }
}
```

That's the boundary: reach for a custom check when the rule is specific to *your*
repo's manifest, layout, or conventions. When the rule is one many packages
share — "the tarball is clean", "the built package imports" — prefer a slot, so
the whole ecosystem gets it once rather than re-implementing it per repo.

### A custom check whose findings the baseline keys

A custom check's output is read by the parser of the adapter its `name`
names, and by none when it has no `name`, which records it as
`custom:<key>`. So a check that runs a tool checkride already parses can join
the [baseline](./baseline.md) by naming that tool. The usual case is a
stricter rule set adopted with findings it already has, such as Angular's
template accessibility rules on a repo whose `lint` slot runs another config:

```jsonc
"a11y": {
  "command": "pnpm",
  "args": ["exec", "eslint", "--config", "eslint.a11y.config.js", "src", "--format", "json"],
  "name": "eslint"   // keyed by eslint's parser, as the eslint adapter is
}
```

`checkride baseline --only a11y` then grandfathers the findings it reports
today, and a run fails only on new ones. The check's output has to be the
format that parser reads: eslint's `--format json` here, or biome's
`--reporter=json`, oxlint's `--format=json`, and so on, as the adapter's own
args print it. A clippy check needs `-- -W warnings` beside
`--message-format=json`, as [the rust pack](./packs.md#the-rust-pack) runs it:
its report then decides whether it passes, and under `-D warnings` no baseline
masks it. The summary records the check's `adapter` as that name.

### A custom check that can't run everywhere

A custom check that wraps a tool can land on a machine where it can't run: the
tool isn't installed there, a service it needs is down, the platform is wrong.
Exiting 0 then claims a pass that verified nothing, and exiting 1 reports a
failure that isn't a finding. Declare a `skipExitCode` and exit with it instead:

```jsonc
"licenses": {
  "command": "node",
  "args": ["scripts/check-licenses.mjs"],
  "skipExitCode": 77   // "could not run here"
}
```

A run that sees exit 77 records the check as skipped, the same shape as a slot
with no tool: `ok: true`, `skipped: true`, `exit_code: null`, `duration_ms: 0`
and no artifact. Its `reason` is the check's last stderr line followed by
`(exit 77)`, so print why before exiting. A skipped check doesn't count toward
`checks_run`, so a run where every check skipped itself is still a
[vacuous green](contract.md#vacuous-green), and `--strict` exits 2 on it.
`checkride fix` reports the check's fix command as skipped when it exits the
same code.

The value is an integer from 1 to 255, and it belongs only on a `command`
entry. Pick one the check never uses for a real failure: with `1`, every
ordinary failure would read as a skip. 77 is the usual choice, the code
automake's test harness reads as "skipped".

## When `doctor` reports a missing tool

`doctor` prints a row per slot. A slot whose tool is not installed shows `not
installed` with a hint. Two cases:

### The tool should already be there

You have the config file (so the slot is active) but the package is gone — for
example after a fresh clone or a pruned `node_modules`. Restore everything from
the lockfile:

```bash
pnpm install
```

### Adding a tool that is not in the project yet

Say you want the `dead` (fallow) or `struct` (ast-grep) slot but the repo never
had it. Scaffold the config, then install the package:

```bash
pnpm exec checkride init --add dead,struct   # writes fallow.toml, sgconfig.yml, rules/
pnpm add -D fallow @ast-grep/cli              # installs the tools
pnpm check                                    # the slots now run
```

`init --add` writes only the config files; it does not touch
`devDependencies` — that is the `pnpm add -D` step. Once both the config and the
package exist, the slot is detected automatically on the next run.

For `struct` that means `sgconfig.yml` and `rules/no-deep-sibling-import.yml` —
the boundary rule, and nothing that legislates style. A repo that uses classes
or default exports is not adopting a broken convention, and a check that fails
on adoption for reasons unrelated to the check reads as checkride being wrong.
New-mode `init` is the exception: it writes the full rule set because it is
creating the package, so there is no prior decision to override.

## ast-grep, specifically

ast-grep is also distributed as a standalone binary (for example via Homebrew or
cargo). checkride invokes it through `pnpm exec ast-grep`, so for this project
prefer the npm package:

```bash
pnpm add -D @ast-grep/cli
```

That keeps the version pinned in your lockfile and resolvable at
`node_modules/.bin/ast-grep`, which is exactly what `doctor` probes for.

The standalone binary has its place in a repo checked past its package
manager, one that declares `targets` or whose root marks a pack other than
ts: there the same adapter runs the copy a `mise.toml` pins, or the one on
`PATH`, when no `package.json` dependency provides it. See
[Packs and pins](./packs.md#without-node).

### The `struct` slot runs *your* rules

`struct` is not tied to any one convention. It runs `ast-grep scan` over the
rule files in your repo — the `rules/` directory, per `sgconfig.yml`'s
`ruleDirs` — so the convention is whatever those files encode. `init` scaffolds
checkride's default deep-module pack (a barrel `index.ts` per folder, siblings
importing only the index; see `rules/no-deep-sibling-import.yml`), but you own
those files:

- **A different convention, same language.** Edit or replace the rules to match
  how your repo is organized — public/private folders, a naming prefix, an
  allowed-import list. `struct` enforces the new rules with no change to
  checkride itself.
- **Another language.** ast-grep is polyglot; set each rule's `language`
  (`typescript`, `python`, `go`, `rust`, …) and the same slot enforces
  boundaries in that language. `init --lang go` and `init --lang rust` write
  such rules under `rules/go/` and `rules/rust/`; see
  [Deep modules](./deep-modules.md#making-it-your-own).
- **Beyond ast-grep.** When a boundary lives in another ecosystem's linter —
  `import-linter` (Python), `depguard` (Go), `dependency-cruiser` (JS) —
  express it as a [custom check](#when-to-write-a-custom-check) that runs that
  tool, rather than forcing it into an ast-grep rule.

## The `prose` slot: writing style

`prose` gates the writing itself — doubled words, sentence-initial `There is`,
Latin abbreviations, hyphenated `-ly` adverbs, the lexical fingerprints of
model-generated prose — across markdown **and TypeScript doc comments**. It runs `vale` against a house style your repo owns
under `.vale/styles/`, detected on `.vale.ini` (or `_vale.ini`, vale's other
discovery name). The slot is **opt-in**, like `format`: adopting checkride
never starts failing a repo on writing style it never signed up for.

### Enabling it

`init --add prose` writes the config files only, like every `--add` — the tool
is its own install, and under pnpm the package needs a build approval first,
because `@vvago/vale` downloads its Go binary in a `postinstall` script that
pnpm blocks by default. Three steps:

```yaml
# 1. pnpm-workspace.yaml — approve the postinstall
allowBuilds:
  '@vvago/vale': true
```

```bash
# 2. scaffold the style, install the tool (pinned exact)
pnpm exec checkride init --add prose   # writes .vale.ini + .vale/styles/Repo/
pnpm add -D -E @vvago/vale
```

```jsonc
// 3. checkride.config.json — opt the slot in
"checks": {
  "prose": { "use": "vale" }
}
```

Skip step 3 to keep the slot out of the default run and reach it with
`--include prose` or `--all` instead.

In CI, installing `@vvago/vale` can fail with `Download failed with status code:
403`. Its postinstall fetches vale through GitHub's REST API without a token,
GitHub allows 60 of those requests an hour per IP, and hosted runners share
IPs, so a re-run inside the hour fails the same way. checkride carries a pnpm
patch that fetches the same files from the release's github.com download links
instead, which that limit doesn't count, and keeps the pinned sha256 check:
[`patches/@vvago__vale@3.25.1.patch`](../patches/@vvago__vale@3.25.1.patch).
A project on vale 3.25.1 can carry the same patch (copy the file and its
`patchedDependencies` entry in `pnpm-workspace.yaml`).

That postinstall unpacks the download with tar 7, and most of the advisories
against tar 7 are fixed only in 8, so a project that also opts into `security`
goes red on it. checkride's `pnpm-workspace.yaml` moves it to tar 8, which the
postinstall works with, and a project can carry the same entry under
`overrides`: `'tar@<8.0.2': '^8.0.2'`.

### Why cspell stays

vale does not supersede `spell`, and the scaffold makes sure the two never
compete. vale reads only markup and code *comments* — never an identifier,
never a string literal — so it cannot replace a spell checker that covers
code. And its plain `en_US` dictionary flags the technical vocabulary
(`tsconfig`, `oxlint`, `devDeps`) that cspell's programming dictionaries
accept, so you would not want it to. The scaffolded `.vale.ini` sets
`Vale.Spelling = NO` and `Vale.Terms = NO`: one wordlist, one owner per
question — `spell` answers "is this a word?", `prose` answers "does this
sentence stumble?".

### The verdict, and the `warning` edge

vale's exit code is honest — non-zero exactly when error-severity alerts
exist — so checkride trusts it as the verdict, where the fallow slots get
their JSON read instead. The edge worth knowing: demote a rule to `warning`
and it keeps printing while losing the power to turn the slot red. That is a
deliberate advisory tier, but it means severity is the on/off switch for
gating — which is why the scaffold ships every enabled rule at `error`, and
sets `MinAlertLevel = suggestion` so the advisory levels stay visible.
Raising `MinAlertLevel` stops the reporting, not the rule.

Findings land in the shared baseline: `checkride baseline` fingerprints each
error-severity alert (file + rule + message) into `checkride.baseline.json`,
grandfathering today's findings and ratcheting forward exactly as it does for
`lint`/`struct`/`spell`. Warnings are never fingerprinted — an alert that
cannot gate has no business in a gate's ledger.

### Scoping: vale reads no `.gitignore`

vale walks everything under the paths it is handed — no `.gitignore`, no
hidden-directory skip — so a bare `vale .` descends into `dist/`, tool
caches, and agent scratch directories. The default args end with `.` so a
fresh repo works at all; scope a real one by overriding `args` with explicit
paths, the same move this repo's `lint` entry makes:

```jsonc
"prose": {
  "use": "vale",
  "args": ["exec", "vale", "--no-global", "--output=JSON",
           "README.md", "docs", "src"]
}
```

Keep `--no-global` — it stops vale loading `~/.vale.ini`, which would hang the
verdict on machine state — and keep `--output=JSON`, which is how findings
reach `.check/prose.json`. The paths are the only scoping mechanism; the slot
has no `exclude` key, so a second mechanism never has to be kept consistent
with the first.

TypeScript rides on the scaffolded `[formats] ts = js` mapping: vale has no
native `.ts` format, and JavaScript mode lints doc comments while leaving code
and string literals alone. For markdown only, drop the source directories from
the path list.

### Where the styles live — and `vale sync`

The scaffold sets `StylesPath = .vale/styles` and writes the house rules to
`.vale/styles/Repo/`. vale's published convention is a top-level `styles/`
directory; checkride diverges on purpose, because a top-level `styles/`
collides with what that name means in a frontend repo. Everything in vale's
documentation still applies — only the path moved.

The shipped rules are plain YAML committed to your repo: no download, no
upstream, nothing to keep in sync. Each enabled rule is mechanical — a doubled
word is a doubled word in anyone's voice — and the one taste rule,
`Repo.Weasel`, ships disabled in `.vale.ini`, one edit from on, so the
subjective half is opted into deliberately. Disagree with a rule? Edit or
delete its file rather than suppressing findings line by line.

Two of the shipped rules are drift control rather than grammar. `Repo.Drift`
flags the documented fingerprints of model-generated text — vocabulary that
runs at many times its human base rate (`delve`, `tapestry`, `meticulous`) and
the stock `It's not just X — it's Y` frame — and `Repo.Minted` swaps the
minted corporate dialect back to plain English (`the ask`, `learnings`, the
verb `leverage`). The point is the loop, not the words: generated prose
becomes the next session's context, so every fingerprint that lands is the
example the next generation copies. Both lists are deliberately short and
high-precision — a hit is close to proof of provenance — and both are meant to
grow the tells your own repo accumulates.

To adopt a published third-party style — Google, Microsoft, `write-good` —
add a `Packages` line to `.vale.ini` and run `pnpm exec vale sync` yourself:
it downloads packages into `StylesPath`, so re-run it when you add or bump a
package. It is a setup command, never part of a check — no check but a
dependency audit in the `security` slot (`pnpm audit`, govulncheck or
cargo-deny) touches the network — which is also why the scaffold's default
path needs no sync at all.

### Voice exemplars

The rules above catch the lexical half of style drift — the words and frames
generated prose reaches for. The voice itself (rhythm, register, the sound of
a sentence) has no mechanical check, and the reliable way to keep
machine-written prose in your voice is to hand the model genuine samples of
that voice while it writes: style-imitation studies find real exemplars beat
bare instructions by an order of magnitude. The `exemplars` key names a
directory of them:

```jsonc
"prose": { "use": "vale", "exemplars": "docs/voice" }
```

Naming it does two things. `agent-setup` (and `init`) add a section to the
AGENTS.md stanza telling writing sessions to read the exemplars first and
imitate them — and never to edit or add to them, because a generated
"improvement" to an exemplar replaces the human original with a copy of the
model's own register. And the `prose` check goes red when the directory is
missing or empty: the exemplars are load-bearing anchor texts, and a config
that points at nothing should fail rather than quietly gate nothing.

The directory is one inside the repository, and its path is relative to the
repo root: `prose` runs once for the whole repo, so no target sets it. A path
that is absolute, in POSIX or Windows spelling, or that climbs out of the repo
as written is a config error, exit 2: `'prose' exemplars "../voice" leaves the
repository: it is read from the repo root, so name a directory inside the
repo`. A `..` that stays inside, `docs/../voice`, loads.

That is a courtesy. The guard is at the read: the check goes red when the
directory's real path is outside the repository, through a symlink at any
segment, with `` the `prose` slot names `docs/voice` as its voice exemplars,
and that path resolves outside the repository ``. It says that and nothing
else, and it says it without touching anything outside: the path is walked a
segment at a time inside the repo, a link is read and never followed out, and
the answer is the same whether or not anything is where the link leads. So a
config can't use the check to ask what is on the machine.

Inside the directory, an exemplar is a file, or a symlink to a file inside
the repository. Everything else is passed over, as a subdirectory always was:
a link to a directory, a link to nothing, a link that leaves the repository,
which is never followed or named, and an entry that can't be read. If that
leaves none, the directory `has no files in it`. A directory that can't be
listed says why, `can't be read (EACCES)`. A config is as untrusted as the
code beside it under `--static-only`, and this is the rule the
[`schema` slot](#the-schema-slot-data-files-against-json-schemas) holds its
files to.

Write the exemplars by hand — a few short passages in your own voice, in the
register you want the repo's prose to hold. What checkride never does is score
prose against them: no model judges voice at the gate, deliberately. A model
grading style approves its own register, and a passing voice score would
invite the one gate that works — a human reading the words — to stand down.
Presence is checked; imitation is prompted; judgment stays with the reader.

### Under npm

`@vvago/vale` produces its binary in that `postinstall` script, and npm writes
no bin shim for a binary that exists only after install scripts run — so under
npm, `npx --no-install vale` has nothing to resolve and the slot fails at tool
resolution, naming the tool. Run this slot under pnpm, or install vale by a
route that leaves a runnable `node_modules/.bin/vale`. Like `security`, it is
a manager-limited slot that says so rather than degrading quietly.

## Turning a slot off

If a slot is irrelevant to a repo, disable it in `checkride.config.json` rather
than leaving its tool half-installed:

```jsonc
{
  "checks": {
    "spell": false
  }
}
```

`doctor` then reports that slot as `disabled in config` instead of a failure.

See the [cheat sheet](./cheatsheet.md) for the full command and flag reference,
and the [README](../README.md) for the slot/adapter model in depth.
