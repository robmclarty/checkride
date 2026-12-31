# The checkride contract

This document names the surfaces a consumer may **rely on** — the promises, as
opposed to today's incidental behavior. Every surface listed here is backed by
a test that fails the build if it drifts — most in
[`test/contract/`](../test/contract/), and the rest in the unit suites under
`src/` beside the machinery they cover: the timeout and crash-consistency
promises in the suites named in [their section](#timeouts-and-interrupts)
below, and the config rules in the suite their [paragraph](#cli) names. Anything *not* listed here is
internal by definition and may change in any release.

Consumers of these promises include coding agents reading `.check/`, CI
pipelines gating on the exit code, and tools that delegate their definition of
done to checkride (plumbbob's commit gate, volley).

## Exit codes

| Code | Meaning | Consumer action |
| ---- | ------- | --------------- |
| `0` | Every executed check passed. | Proceed — but see [vacuous green](#vacuous-green) below. |
| `1` | At least one check failed. A **verification failure**: the work is not done. | Read `.check/summary.json`, then the failing slot's raw output. |
| `2` | The harness itself broke or was misused: a malformed `checkride.config.json`, an unknown command or flag, an internal error — or `--strict` with zero checks run. | Fix the invocation or environment; do not treat as "checks failed". |

The 1-vs-2 distinction is a promise: a gate may safely branch on it ("red
build" vs "broken harness"). `checkride doctor` uses the same `0`/`1` split
for "environment ok"/"environment has problems".

## Vacuous green

"Green because everything passed" and "green because nothing ran" are
distinguishable by every consumer:

- `summary.json` carries a top-level `checks_run` count of the checks that
  actually executed. `ok: true` with `checks_run: 0` means **nothing was
  verified**.
- A zero-run gets a loud stderr warning naming why each slot sat out and what
  would enable it.
- `--strict` turns a zero-run into **exit 2**. Anything that gates on
  checkride (CI, commit hooks, plumbbob) should run with `--strict`; a human
  exploring a fresh repo isn't punished by default.
- A custom check that exits its declared `skipExitCode` is **skipped**, not
  passed: it records the skipped shape below and stays out of `checks_run`, so
  a run where every check skipped itself is a zero-run, and `--strict` exits 2
  on it.
- `snippets` and `smoke` are **skipped**, not failed, when the scratch
  directory they generate files in, the `.check/` under their working
  directory (the repo root, or a target's root), can't be written, as in a
  read-only checkout that `--out` sent the artifacts away from. Their
  `reason` is `needs a writable ./.check for scratch files`.
- An active slot whose tool is not installed **fails** (exit 1); it does not
  skip. A skip would let the slot's absence read as coverage. Under
  `npx`/`bunx` the tool is resolved in the local tree rather than trusted to a
  per-user launcher cache, so the verdict follows the committed lockfile
  instead of varying by machine — see [tools.md](tools.md#package-managers).

## The `.check/` directory

Every run writes to `.check/`, or to the directory `--out` names (a named
suite's run writes to `.check/suites/<name>/`). This section walks what the
directory holds and how to read a red run; the sections after it are the
promises, field by field. The summary shape is published as a JSON Schema at
[`schema/checkride.summary.schema.json`](../schema/checkride.summary.schema.json);
fields are additive-only under a given `schema_version`.

- `summary.json` — the aggregate report:

  ```jsonc
  {
    "schema_version": 1,
    "timestamp": "…",
    "ok": true,
    "checks_run": 8, // checks that actually executed
    "total_duration_ms": 4200,
    "run": { "partial": false }, // the flags given, and whether they narrowed the run
    "git": { "head": "…", "dirty": false }, // the commit the checks read, in a git work tree
    "checks": [
      { "name": "lint", "adapter": "oxlint", "description": "…",
        "ok": true, "exit_code": 0, "duration_ms": 470, "output_file": "lint.json",
        "origin": "detected", "detected_by": ".oxlintrc.json", // why it ran
        "argv": ["pnpm", "…", "exec", "oxlint", "--format=json"], // what it spawned
        "pin_source": "js-lockfile", "tool_version": "1.87.0" } // which copy ran
    ]
  }
  ```

  A check that sat out carries `skipped: true` and a `reason`, and a check
  refused before its tool spawned (a tool the project never installed, say)
  fails with its `reason`. With [targets](./targets.md), the summary
  lists them under `targets`, and each target's check is named
  `<target>:<slot>` (`api:lint`).

  `ok: true` with `checks_run: 0` means **nothing was verified**: a
  [vacuous green](#vacuous-green), which `--strict` turns into exit 2.

- `<slot>.json` — the raw tool JSON when stdout parses as JSON, or
  `<slot>.jsonl` for a tool that prints JSON lines, such as `go test -json`;
  otherwise `<slot>.stdout.txt` / `<slot>.stderr.txt`. A target's checks write
  the same files under `.check/<target>/`. Tools that write their own files
  (vitest `--outputFile`, stryker) keep doing so.

When a [baseline](./baseline.md) masks a slot's findings, that check gains an additive
`"baselined": <n>` field counting the grandfathered findings; it is absent on
runs with no baseline, so `schema_version` is unchanged. A check that fails on
findings the baseline doesn't grandfather gains `"new_count": <n>` and `"new"`,
the first 50 of their keys, so a reader can tell what failed it from the debt
it carries.

- `digest.md` — written only under `--digest`: a **token-bounded** Markdown
  excerpt of the *failing* slots, so an agent working through a big red repo
  reads a capped index instead of every raw file. Each section lists the first
  findings (reusing the baseline fingerprint extractors, or a tail of raw text
  for slots without one) and links the authoritative `.check/<slot>.json`, which
  is never modified. A check a baseline masked lists the findings it didn't
  grandfather, and counts the rest; a `go test` check lists its failing tests,
  with what each printed, and any still running when a timeout stopped it. The bound: **ten findings per slot, 8 kB overall** —
  roughly two thousand tokens; past the cap, remaining failing slots are named
  but not rendered, and a first section longer than the cap on its own is cut
  where it runs out. It **truncates, never normalizes**; a green run leaves no
  digest (any stale one is removed), so its presence always means "this run
  failed". A red run prints the same text on stderr, last, below the `report:`
  and `digest:` lines and any warning or `hint:` beneath them, so an agent
  reads what failed in the run's own output. The report never prints it on
  stdout, so the machine-output split holds, but the summary carries the same
  text as `digest`, so a `--json` run, which prints no report, hands it over
  inside the JSON on stdout.

### Reading a red run

Start from the run's own lines. Beneath each red check's
status line, the run says why it failed when the check says, then what it
found, then the file that holds all of its output:

```text
  ✘ lint         40ms  Oxlint, type-aware with oxlint-tsgolint
           src/a.ts:3:7  Variable 'x' is declared but never used.  [eslint(no-unused-vars)]
           src/b.ts:12:9  Expected === and instead saw ==  [eslint(eqeqeq)]
           full output: .check/lint.json
  ✘ deploy        8ms  Custom deploy check
           stderr:
             error: service "api" has no healthcheck
               at manifests/api.yaml:14
           stdout:
             loaded 3 services
           full output: .check/deploy.stdout.txt, .check/deploy.stderr.txt
```

What it found is the first of these that applies: the findings a baseline
didn't grandfather, by key; a `go test` run's failing tests, then up to eight
of the lines they printed; a vitest run's failing tests, up to four, each
with the first line of its error beneath it, as
`src/sum.test.ts > sum > adds` then `AssertionError: expected 3 to be 4`,
then `… and N more`; for a tool checkride parses, up to five of the
findings that can fail the check, each as `path:line:col`, its message and
its rule, then `… and N more`; and for any other check, a custom `command`
among them, the last eight lines it printed that aren't blank. Those come
from whichever stream holds any. When both do, the run shows both, each
under its name, four lines each, and either takes what the other leaves
unused, since nothing says which stream a tool reports on. Each line is
printed without its colour codes and cut at 200 characters, and a carriage
return counts as a line break. A JSON report is never shown as text: a check
that failed with a report checkride reads no finding in says so in one line.
A check whose reason line is the whole cause, one that timed out or was
refused before its tool ran, prints no excerpt beneath it. The `full output:`
line names the file to open for the rest, both files where it showed both
streams, under `<target>/` for a target's check and in a named suite's own
directory. A `--json` run prints none of this, and the summary doesn't carry
it: these lines are the human report, and a consumer that parses reads the
summary and the raw files instead. Then read `summary.json` to find the
failing slot, and that slot's raw output for structured diagnostics. On a
large repo, run with `--digest` for a capped starting point, printed below
the report and kept in `digest.md`.

## `.check/summary.json`

The aggregate report every run writes. Its shape is versioned by
`schema_version` (currently `1`) and published as a JSON Schema at
[`schema/checkride.summary.schema.json`](../schema/checkride.summary.schema.json),
which ships in the npm package.

**The additive-only discipline:** under a given `schema_version`, fields are
*added* (in lockstep with the published schema), never renamed, removed, or
retyped. A consumer written against schema version 1 keeps parsing every 1.x
summary. A non-additive change requires a `schema_version` bump and is a
breaking release.

Additive fields to date: per-check `baselined` (0.2.0), top-level `checks_run`
(0.3.0), per-check `origin`, `detected_by`, `argv`, `pin_source`,
`tool_version`, `narrowed`, `target`, `slot`, `pack` and `cwd`, `reason` on a
failed check, top-level `run`, `git` and `targets` (0.15.0), per-check
`baseline_captured_with` and `toolchain_version` (0.16.0), per-check
`new_count` and `new`, with `reason` on a check that reached no verdict
(0.17.0), top-level `digest` (0.19.0), `suite` (0.21.0) and `artifacts`.

The tables below name every field the schema allows, each with the rule for
when it's present. A field whose rule isn't "always" is left out otherwise,
never written as `null` or `false`, so absence is part of the shape. Inside
`run`, `git`, `git.base` and a `targets` or `artifacts` entry, "always" means whenever that
object is present.
[`summary.contract.test.ts`](../test/contract/summary.contract.test.ts) holds
each list equal to the schema's properties, and the "always" rows equal to its
required ones, so a field can't reach the schema without a row here.

**Top-level fields.**

| Field | Type | Present when |
| --- | --- | --- |
| `schema_version` | integer, `1` | always |
| `timestamp` | string, ISO 8601 | always: the time the report was written |
| `ok` | boolean | always: true when every check passed after baseline masking; a skipped check counts as passed, so read it with `checks_run` |
| `checks_run` | integer, 0 or more | always: the checks that executed, skipped entries left out |
| `total_duration_ms` | number, 0 or more | always: the run's wall-clock span |
| `suite` | string, a suite's name | `--suite` or `CHECKRIDE_SUITE` named a suite: the [named suite](#cli) the run was of. A run of the default suite carries no such field |
| `run` | object, below | always: what the run selected, and whether it saw the whole pipeline |
| `git` | object, below | the working directory is in a git work tree whose `HEAD` names a commit, and git answered within 5 seconds |
| `targets` | array of target entries, below | multi-target mode, when `checkride.config.json` declares `targets` or `--discover` proposes them: each target the run checked, in config or discovery order |
| `artifacts` | array of artifact entries, below | a run outside its suite's usual output directory leaves raw files or a digest, and so does one whose usual directory is a symlink when git can't list the files there. Sorted by file, including unchanged files a partial run left alone |
| `checks` | array of per-check entries | always: one per selected check, skipped ones and those a `--bail` run never reached included, plus a skipped entry for each check `--only` or `--skip` left out, in the order below |
| `digest` | string, Markdown | `--digest` was given and a check failed: the text the run wrote to `digest.md`, held to 8,000 bytes, so a reader of `--json` gets what failed in the same read |

**`run` fields.**

| Field | Type | Present when |
| --- | --- | --- |
| `partial` | boolean | always: true when `--only`, `--skip`, `--changed` or `--static-only` narrowed the run, it was a `checkride baseline` capture, which runs only the checks it can key, or `--bail` stopped it at a failure |
| `only` | array of strings | `--only` was given: the names it listed |
| `skip` | array of strings | `--skip` was given: the names it listed |
| `include` | array of strings | `--include` was given: the names it listed |
| `all` | `true` | `--all` was given |
| `changed` | `true` | `--changed` was given |
| `static_only` | `true` | `--static-only` was given |
| `discover` | `true` | `--discover` was given |
| `config` | string, an absolute path | `--config` or `CHECKRIDE_CONFIG` named the config file |
| `defaults` | string, an absolute path | `--defaults` or `CHECKRIDE_DEFAULTS` named the defaults file |
| `pins` | string, an absolute path | `--pins` or `CHECKRIDE_PINS` named the pins file |
| `out` | string, an absolute path | `--out` or `CHECKRIDE_OUT` named the output directory |

**`git` fields.**

| Field | Type | Present when |
| --- | --- | --- |
| `head` | string | always: the full sha `HEAD` named as the run started |
| `dirty` | boolean | always: true when `git status --porcelain` listed anything, untracked files included |
| `base` | object, below | `--changed` was given: the base the run measured changes from |

**`git.base` fields.**

| Field | Type | Present when |
| --- | --- | --- |
| `ref` | string | always: the base as `--base`, `CHECKRIDE_BASE` or `changedBase` named it, or `origin/main` or `HEAD` when nothing named one |
| `sha` | string | always: the full sha `ref` named |

**`targets` entry fields.**

| Field | Type | Present when |
| --- | --- | --- |
| `name` | string | always: the target's name, which names its checks `<name>:<slot>` and its directory `<out>/<name>/` |
| `pack` | string | always: the pack that checks it: `ts`, `bash`, `go`, `rust`, `python`, `terraform` or `odin` |
| `root` | string | always: the directory its checks run from, relative to the repo root and normalized, `.` for the root itself |
| `discovered` | `true` | `--discover` proposed the target |

**`artifacts` entry fields.**

| Field | Type | Present when |
| --- | --- | --- |
| `file` | string | always, relative to the output directory |
| `size` | integer, 0 or more | always, in bytes |
| `mtime_ms` | number | always, the file's modification time in milliseconds since the Unix epoch |

**Per-check fields.**

| Field | Type | Present when |
| --- | --- | --- |
| `name` | string | always: the slot name (`lint`), or the custom check's config key; `<target>:<slot>` (`web:lint`) for a target's check |
| `target` | string | multi-target mode, on a target's check: the target it belongs to |
| `slot` | string | multi-target mode, on every check: the catalogue slot or custom check name it fills |
| `pack` | string | multi-target mode, on every check, and implicit mode when the repo root marks a pack other than `ts` (a `go.mod`, `go.work`, `Cargo.toml`, `pyproject.toml`, `setup.cfg`, `setup.py`, `.terraform.lock.hcl`, `*.tf` or `*.odin` file): the pack that fills it, the target's for a target's check and `repo` for a check of the repo as a whole, a top-level custom check included |
| `cwd` | string, repo-relative | the check ran from a directory other than the repo root, as a target's check does when its root isn't `.` |
| `adapter` | string or `null` | always: the adapter that ran or would have run (`oxlint`, or `custom:<key>` for a custom check with no `name`); `null` when the slot resolved to nothing |
| `description` | string | always: the adapter's description, or the slot name when the slot resolved to nothing |
| `ok` | boolean | always: pass or fail after baseline masking; `true` for a skipped check |
| `skipped` | `true` | the check didn't execute |
| `reason` | string | with `skipped`: why the check sat out, `static-only: <cause>` for one `--static-only` left out, and `not reached: --bail stopped at <check>` for one behind the failure a `--bail` run stopped at; on a failed check whose adapter declares `failOnOutput`, or whose report is its verdict, as clippy's is: `<adapter> exited 0 but reported findings on stdout`, or, where that report can't be read, `<adapter> exited 0 but printed no report checkride can read`; on a check refused before its tool spawned, with `exit_code` 1 (a tool the project never installed, a setup step not yet run, `prose` exemplars that are missing): the refusal's first line, whose whole text is in its `.stderr.txt`; on a check that never reached a verdict, with `exit_code` -1: what stopped it, `timed out after <N>s` for a timeout, and `check-<slot>: fallow could not run: <message> (exit <n>)` when fallow printed its own error report in place of one; on a fallow check that failed on a gate of fallow's own, such as a file it couldn't parse under `failOnParseError`: that gate, ``a failed `parse-error` gate (src/a.ts)``, after how many findings its report counts when it counts any; on a failed check a committed baseline couldn't mask, since its tool stopped short of some errors, as tsc does on a syntax error and clippy at a crate with an error: why, `tsc stopped short …, so the baseline neither masked its findings nor pruned its keys` |
| `exit_code` | integer or `null` | always: the tool's exit code, `-1` when it never reached a verdict: it failed to spawn or timed out, a built-in couldn't complete (`security` with the advisory endpoint unreachable), or fallow reported that it couldn't run, such as on a `fallow.toml` it can't read; `null` when skipped |
| `duration_ms` | number | always: wall-clock milliseconds, `0` when skipped |
| `output_file` | string or `null` | always: the JSON or JSON-lines (`.jsonl`) file the run wrote in the output directory (`.check/` unless `--out` named another), relative to it and so `<target>/<file>` for a target's check, or `null` when it wrote none |
| `origin` | `config`, `detected`, `built-in`, `custom` or `defaults` | `adapter` isn't `null`: why the check is in the run |
| `detected_by` | string | `origin` is `detected`: the matched detect file, `package.json: <dep>`, `package.json: scripts.<name>`, `<file>: [<table>]` for a TOML table that configures the tool, such as `pyproject.toml: [tool.ruff]`, or `<file>: <key>` for a pin that declares the tool, such as `mise.toml: shellcheck` |
| `argv` | array of strings, the command first | the check spawned its own tool: the command and arguments exactly as spawned, after package-manager translation |
| `pin_source` | `override`, `js-lockfile`, `go-mod-tool`, `rust-toolchain`, `uv-lock`, `tf-version`, `mise`, `nix` or `path` | the check's tool resolved through a pin source: the one that declared the copy that ran, `override` for one the `--pins` file pins, `nix` for a Nix dev shell's copy, or `path` for a tool nothing declared |
| `tool_version` | string | with `pin_source`, when a file read found the version of the tool that ran, or the pin source itself resolved it, as mise does |
| `narrowed` | `{ units, total }`: `units` the package patterns it ran, `total` how many modules the workspace uses | `--changed` narrowed a Go check to the workspace modules a change touched and their dependents |
| `baselined` | integer, 1 or more | a committed baseline masked at least one of the check's findings: how many |
| `new_count` | integer, 1 or more | the check failed with findings a committed baseline doesn't grandfather: how many, every finding of a key it doesn't hold and each one past a key's count |
| `new` | array of 1 to 50 strings | with `new_count`: the keys of those findings, sorted, the first 50 |
| `toolchain_version` | string | with `pin_source`, on a check of a pack that names a toolchain, `go` for the go pack: the release of that toolchain the check's tool ran on, when it could be found |
| `baseline_captured_with` | `{ pin_source, tool_version?, toolchain_version? }` | the check ran another copy of its tool than the baseline's `captured_with` records capturing its keys with: that record, so its new keys may be the tool's churn, and the ratchet held its keys back |

**Every check says why it's in the run.** `origin` is `config` when
`checkride.config.json` names the slot, presets it `extends` included, since
the two can't be told apart once folded. It's `detected` when no entry named
the slot and a detection signal chose the adapter, `built-in` when detection
chose an adapter that needs no signal (`links`, for one), `custom` for a
custom check keyed by a name outside the catalogue, and `defaults` when a
`--defaults` file filled a slot the repo's config and detection left empty, or
added a custom check of its own. A check that sat out
keeps the `origin` of the adapter that would have run, so a slot `--only` left
out, or a custom check that skipped itself, still says why it was selected.
The status line each executed check prints on stderr ends with the same fact
as a tag only when checkride chose the check on its own: `[detected:
<detected_by>]` or `[defaults]`. A check whose origin is `config`, `custom`
or `built-in` prints no tag, since the repo asked for it or it always runs.
`checkride doctor` ends its slot rows with the tag for every origin.

**A custom check can skip itself.** One that exits its declared
`skipExitCode` records the same entry as a slot with no tool: `skipped: true`,
`ok: true`, `exit_code: null`, `duration_ms: 0` and `output_file: null`. Its
`reason` is its last stderr line followed by `(exit N)`, and it writes no
artifact.

**A check that spawned its tool records what it ran.** `argv` holds the
command and its arguments exactly as checkride handed them to `spawn`. That's
after package-manager translation, so the canonical
`pnpm exec oxlint --format=json` reads `npx --no-install oxlint --format=json`
under npm, and under pnpm it keeps the `--config.verify-deps-before-run=false`
checkride puts ahead of `exec` and `run`. Under `--changed`, `{base}` is
already expanded. A tool that failed to start or timed out keeps its `argv`
beside its `exit_code: -1`, so the entry names what failed. A check that
spawned no tool of its own has none. That covers a built-in adapter (`links`,
`unclaimed`, `schema`, `pnpm-audit`, `pack`, `smoke`, `snippets` and
`snippets-dist`), which checkride runs itself even when it starts processes along the way. It covers a check
refused before its tool started: an `npx` or `bunx` tool missing from the
local tree, or a `prose` slot whose exemplars are missing. And it covers every
skipped entry, a custom check that skipped itself included, since that entry
keeps the skipped shape above.

**A spawned tool says which copy ran.** A check's tool resolves through its
pack's pin chain (see [Packs and pins](./packs.md)), and `pin_source` names
the source that declared the copy that ran: `js-lockfile` for a
`pnpm exec <tool>` the project's package manager runs, a package script
(`pnpm run build`) included, `go-mod-tool` for a Go tool the target's
`go.mod` declares in a `tool` directive, run as `go tool <tool>`,
`rust-toolchain` for cargo, rustfmt or clippy, which a `rust-toolchain.toml`
pins with its toolchain, `uv-lock` for a Python tool the project's `uv.lock`
lists, run from the project's environment, `tf-version` for the `terraform`
or `tofu` CLI a `.terraform-version` or `.opentofu-version` declares, run
from `PATH` once it reports the release the file names, `override` for a tool the run's
`--pins` file pins, `mise` for a
tool a `mise.toml` in the repo names under `[tools]`, `nix` for a tool nothing
declared whose copy on `PATH` a Nix dev shell the repo declares put there,
which the repo's Nix files pin, and `path` for a tool nothing declared, found
on `PATH` and so unpinned. A toolchain's own executable, such as `go` or
`gofmt` in a go target, records `mise`, `nix` or `path` the same way.
[Packs and pins](./packs.md#pin-sources) says when a copy counts as a Nix
dev shell's. The values `pin_source` takes grow additively, as fields do:
one may be added in a release, never renamed or removed, so a consumer reads
an unknown one as a source it doesn't know yet. `tool_version` adds the
version when a file read finds it, or when the pin source itself resolved
it, never by running the tool: for `js-lockfile`, the `version` in
`node_modules/<package>/package.json` nearest the check's directory, for a tool
whose npm package checkride knows, for `go-mod-tool`, the version `go.mod` requires
for the module that provides the tool, for `rust-toolchain`, the file's
channel when it names an exact release, for `uv-lock`, the version the
lock pins the tool's package at, for `tf-version`, the file's release when it
names one exactly, for `nix`, the version the copy's store path names,
such as `2.11.4` for `golangci-lint-2.11.4`, for `mise`, the version mise
resolved the pin to, which `mise which --version` prints as it confirms the
pinned copy is installed, such as `0.11.0` for `shellcheck = "0.11"`, and for
`override`, the release `mise where` resolved the `--pins` file's version to.
A mise pin that resolves to no release, such as `system`, records none, and
`path` records none, since the machine decides it. `pin_source` appears exactly where
`argv` does, apart from a command spawned as written through no pin source,
such as a custom check's `node scripts/x.mjs`, which records only its `argv`.
A custom check whose command is `pnpm exec <tool>` or another `pnpm`
subcommand, or a toolchain in a chain that reads `mise`, resolves and records
its `pin_source` as a catalogue check does. A declared pin whose source can't run the tool fails
the check with exit 1, naming the source; checkride never falls back to
another copy.

**A go check says which Go it ran on.** A pack whose checks all run on one
toolchain names it, and the go pack names `go`: golangci-lint compiles its
type checker and gofmt in and type-checks through the `go` it finds, so a new
Go release can re-key its findings while golangci-lint's own version stands
still. Each check of such a pack that records a `pin_source` adds
`toolchain_version`, the toolchain's release, found without running it: for
a check that runs `go` or `gofmt` itself, the version its pin source named;
for a tool a `go.mod` declares, the release of the `go` it runs through,
where mise or `--pins` resolved it; for any other tool mise runs, the `go`
mise resolves, which costs one `mise which --version go`; and otherwise the
release in the `VERSION` file at the GOROOT of the `go` the spawn's `PATH`
finds. A mise shim, a development build or no `go` at all leaves it out, and
the other packs' checks record none.

**A run records what it selected and the tree it read.** `run` names each
selection flag the run was given, so a narrowed run says so in the artifact
and not only on screen. `partial` is the test the baseline ratchet applies: a
run with `partial: true` didn't observe every check, so it never prunes
`checkride.baseline.json`. `git` names the commit the checks read and says
whether the work tree held changes that commit doesn't, and under `--changed`
it adds the base the run measured from. checkride asks git as the run starts,
alongside the checks, so the answer normally costs no time. A run whose checks
finish first waits for it, at most 5 seconds from the start, and
`total_duration_ms` counts that wait. When git hasn't answered by then, the
directory isn't in a work tree, or `HEAD` names no commit yet, `git` is left
out. git reads the tree as the checks start, and a gitignored `.check/`, as
`init` writes it, keeps the run's own artifacts out of `dirty`.

**A target's slots run once for that target, from its root.** When
`checkride.config.json` declares `targets`, the run checks the repo as a whole
once, at its root, and each target once from its own root. A repo-scope slot
(`struct`, `docs`, `links`, `spell`, `prose`, `unclaimed`, `schema`) and a
top-level custom check keep
their bare names, run from the repo root and write into the output directory.
Every other slot runs once for each target whose pack fills it, or whose own
`checks` or pack block names it, as `<target>:<slot>`. Its entry comes from the
target's `checks`, then `packs.<pack>.checks`, then the top level's, then
detection, which reads the target's root: the first of those that picks a tool
or switches the slot off decides it, and `optIn`, `timeout` and `order` come
from the highest one that sets each. A target's custom checks, from its own
block or its pack's, run the same way. Each target's check runs with the
target root as its working directory and writes into `<out>/<target>/`, so its
`output_file` is `<target>/<file>`, and `{out}` in its args expands to that
directory as an absolute path, which keeps two targets' reports apart; a
repo-scope check's `{out}` is the absolute output directory. A built-in's
scratch files sit under the working directory's `.check/`, so a target's are at
`<target root>/.check/`, where they resolve the target's own modules, and its
skip reason names `./.check` relative to the entry's `cwd`. Before anything
runs, the run clears what it left for each target that the output directory's
previous `summary.json` listed in `targets` and the config no longer declares:
the files that summary's checks of the target name (`<slot>.stdout.txt`,
`<slot>.stderr.txt`, `<slot>.json` and each `output_file`), then the
`<target>/` directory once nothing else is in it. Nothing else is deleted: not
a file those checks didn't name, so a folder of yours under `--out` that shares
a target's name keeps your files, not one git tracks where `.check` is a
symlink, and not anything under a directory the previous summary didn't list,
a symlink, or a directory that holds the repo or that target's own root.
Without `targets` the run is unchanged, apart from clearing what those targets
left when the config has just dropped its `targets`.

**Without `targets`, the repo is one target of the pack its root marks.** The
pack is the first match: a root `package.json` or `tsconfig.json` picks `ts`, a
root `go.mod` or `go.work` picks `go`, a root `Cargo.toml` picks `rust`, a root
`pyproject.toml`, `setup.cfg` or `setup.py` picks `python`, a root
`.terraform.lock.hcl` or `*.tf` file picks `terraform`, a root `*.odin` file picks `odin`, and nothing picks `ts`. The top-level `checks` are that target's own entries, so
for a target-scope slot or a custom check they rank above
`packs.<pack>.checks`, as they will once `target add` moves them into the
target, and the pack block is read for the root's pack alone. A ts root runs
exactly as 0.14 did when its config has no `packs`, and its entries carry no
`pack`. Any other root resolves as a target of its pack rooted at `.` would,
its pin chain and spawn environment included, and the repo-scope slots and
top-level custom checks as the `repo` pack, but every check keeps its bare
name, runs from the repo root, writes into the output directory, and records
its `pack`, with no `target`, `slot` or `cwd`. A top-level entry may pick a
target-scope slot's tool, since only one pack fills it. `init` adopts such a root as an existing repo, and refuses `--lang` there.

**Array order is deterministic.** The `checks` array is ordered by the run's
group sequence — `'first'`s, then each numeric wave ascending, then `'single'`s,
then `'last'`s; within a group by catalogue position, then repo scope before
target scope, then target order, then custom checks in config order (the
top-level ones, then each target's) — independent of the order the checks
actually *finish*. The same selection
produces the same array order on every run, even when concurrency interleaves
completion. `total_duration_ms` is the **wall-clock** duration of the whole run;
when execution is sequential (including any `--bail` run) it equals the sum of
the per-check durations, exactly as before, unless the run waited on git as
described above.

**Raw output stays authoritative.** The per-tool files beside the summary —
`.check/<slot>.json` when the tool emits JSON, `<slot>.jsonl` when it emits
JSON lines, `<slot>.stdout.txt` / `<slot>.stderr.txt` otherwise, under
`<target>/` for a target's check — are the tool's own bytes, never normalized,
reshaped, or filtered. The summary is an index; the raw file is the truth.
This is the product's thesis and will not change.

Only a check that declares an `outputFile` gets a JSON file, and the declared
extension says which form: a `.json` file takes stdout that parses as one
JSON value, and a `.jsonl` file takes stdout with at least one non-empty
line, every one of which parses as JSON on its own. A check that declares no
`outputFile`, a custom check included, keeps its stdout in
`<name>.stdout.txt` whatever it prints. JSON lines are a capture format, not
a normalization: the file holds the same bytes the tool printed.

An `outputFile` names a file inside the check's own artifact directory,
`report.json` or `reports/lint.json`. checkride deletes that file before the
check runs and writes it after, so a value that leads out of the directory,
an absolute path or one with a `..` segment, is a config error and exit 2
before anything runs. The check's own name starts the names of its other
files, so a name with a `..` segment is the same error, and a check named
`db/lint` keeps them in `db/`.

The one thing dropped is output that is not the tool's. A launcher can print to
stdout before the tool does — pnpm narrates its dependency check there ahead of
`exec`/`run` — so a `<slot>.json` or `<slot>.jsonl` is written from the first
character of the JSON onward, discarding at most ten leading non-JSON lines, and
without the lines a package manager adds once a script it ran has failed, pnpm's
`[ELIFECYCLE] …` and yarn's footer.
Nothing *inside* the tool's output is touched, and a slot whose output doesn't
take its declared form, JSON lines with a line of text among them included,
keeps every byte in `<slot>.stdout.txt` instead.

**A tool that reports by printing can still fail its check.** Some tools,
`gofmt -l` among them, list what they found on stdout and exit 0 anyway. An
adapter that declares `failOnOutput` fails its check when the tool exits 0
with anything but whitespace on stdout: the entry is `ok: false`, keeps the
tool's `exit_code: 0`, and records `reason` as
`<adapter> exited 0 but reported findings on stdout`. A baseline can still
mask the check, as it masks any other. The go pack's `gofmt` and `deadcode`
declare it.

clippy's report decides the same way. The rust pack runs it under
`-W warnings`, which leaves each lint a warning, so cargo goes past a crate
with one and exits 0, and a lint in the report fails the check: the entry is
`ok: false`, keeps `exit_code: 0` and records the same `reason`. A report
checkride can't read fails it too, as
`clippy exited 0 but printed no report checkride can read`. A custom check
whose `name` is `clippy` is judged this way when its args hold
`-W warnings` and `--message-format=json`, and by its exit code otherwise.

**`output_file` names a file that exists.** It is what the run actually wrote,
not what the adapter declares it usually writes: a slot that declares
`<slot>.json` but emitted text this run (or was skipped) reports `null`, and its
bytes are in `<slot>.stdout.txt`. A consumer may open a non-null `output_file`
without a guard.

**Artifacts are crash-consistent.** `summary.json`, the raw slot files,
`digest.md`, and `checkride.baseline.json` are written atomically
(temp-file-then-rename). A run killed at any point leaves each file either
previous-run-consistent or absent — never half-written. A consumer may parse
them without guarding against torn JSON.

**`digest.md` presence semantics.** Written only under `--digest` and only
when a check failed; a green `--digest` run removes any stale digest. Its
existence always means "this run had failures".

**A red `--digest` run prints its digest.** The text it writes to `digest.md`
also goes to stderr, last: below the `report:` and `digest:` lines and every
notice beneath them, such as a baseline that couldn't be parsed or the `hint:`
that new findings were grandfathered until a recent commit, so an agent
reading the run's output sees what failed without opening a file, and reads
what changes how the red reads first. stdout
stays as [stream discipline](#cli) keeps it, and a `--json` run prints no
human report, so there the digest rides in the summary's `digest` field,
which holds the same text, and in the file.

## `checkride.baseline.json`

The committed baseline: the file `checkride baseline` writes at the repo root,
beside `checkride.config.json`, and every run reads to subtract grandfathered
findings. Its shape is versioned by its own `schema_version` (currently `1`,
independent of the summary's) and published as a JSON Schema at
[`schema/checkride.baseline.schema.json`](../schema/checkride.baseline.schema.json),
which ships in the npm package. [The baseline](./baseline.md) explains
what the file is for; this section names what a consumer may rely on.

```jsonc
{
  "schema_version": 1,
  "slots": {
    "lint": ["src/legacy.ts:eslint(no-unused-vars):Variable 'legacy' is declared but never used."],
    "spell": ["docs/old.md::teh"]
  },
  "captured_with": {
    "lint": { "pin_source": "js-lockfile", "tool_version": "1.87.0" },
    "spell": { "pin_source": "js-lockfile", "tool_version": "9.0.0" }
  },
  "counts": {
    "lint": { "src/legacy.ts:eslint(no-unused-vars):Variable 'legacy' is declared but never used.": 2 },
    "spell": {}
  }
}
```

**The same additive-only discipline as the summary.** Under schema version 1
the file has `schema_version`, the integer `1`, `slots`, and optionally
`captured_with` and `counts`, and no other top-level field. `slots` is an object from
check name to an array of key strings: the slot name, or `<target>:<slot>`
for a target's check. A slot
whose adapter can be fingerprinted and had nothing to grandfather is present
with an empty array; a slot whose adapter has no parser, or whose output that
parser can't trust, is absent. `captured_with` records how
`checkride baseline` captured each check's keys: check name to the
`pin_source` its tool resolved through, the `tool_version` that source
named, when it named one, and the `toolchain_version` its tool ran on, for a
check of a pack that names a toolchain, as the run's summary recorded them. It holds only
checks `slots` holds, and only those whose tool resolved through a pin
source, and it's absent when none did. `counts` says how many findings each
key grandfathers, for a counted check: check name to each of its keys found
more than once, with how many times. It holds only checks `slots` holds with
at least one key, and it's absent when no check is counted. Fields
are added in lockstep with the published schema, never renamed, removed, or
retyped; a non-additive change bumps `schema_version` and is a breaking
release. The schema describes what checkride **writes**. What it accepts on
read is wider — see the tolerance promise below.

**A key names a finding by what it is, not where it sits.** Every key is a
string the slot's parser built; a consumer may compare keys, count them, and
diff them, never parse them. For the diagnostic parsers — oxlint, eslint and
biome, and the go, rust, bash, python and terraform packs' golangci-lint,
staticcheck, clippy, shellcheck, ruff and tflint (`lint`), ast-grep (`struct`),
markdownlint-cli2 and rumdl (`docs`), cspell and typos (`spell`), and vale
(`prose`) — the key is
`<file>:<rule>:<message>`: the message whitespace-collapsed, the rule empty for
cspell and typos (`<file>::<message>`). Only a finding that can fail the slot
is keyed:

- oxlint's and ast-grep's error-severity findings, unless the check's argv
  lets a warning fail too (oxlint's `--deny-warnings` or `--max-warnings`,
  ast-grep's `--error`, or an argv that runs the tool through a wrapper and so
  hides its flags), or oxlint's own config does (`denyWarnings`, or a
  `maxWarnings` the run went past, in the `options` of the file `-c` names,
  else of the nearest one from the check's root up to the repo's, or of a JSON
  one it extends), in which case every finding is keyed;
- eslint's errors (severity 2, a file it couldn't parse among them, keyed on an
  empty rule) and biome's `error` and `fatal` diagnostics, a warning as well
  when the argv lets it fail (eslint's `--max-warnings`, biome's
  `--error-on-warnings`, or a wrapper that hides the flags), and never a biome
  `info`;
- vale's error-severity alerts, and markdownlint-cli2's `error` lines, read
  from stderr where it prints them: a rule set to `"warning"` prints but can't
  fail the slot;
- every cspell, typos, golangci-lint and ruff finding;
- every staticcheck problem but an `ignored` one;
- clippy's lints under `-W warnings`, as the rust pack runs it, and none that
  another argv leaves a warning, nor a warning about `clippy.toml`, which
  names no lint. An error can fail the slot too, but it stops cargo short of
  the crates above it (below), so a run that hits one keys nothing;
- shellcheck's comments at or above the argv's `--severity`, and rumdl's at or
  above its `--fail-on`, every one by default;
- tflint's issues at or above the argv's `--minimum-failure-severity`, every
  one by default, a notice included, and none under `--force`.

The `schema` built-in's key has the same three parts and no message:
`<file>:<keyword>:<instancePath>`, so `skills/pdf/SKILL.md:pattern:/name`, and
`config/app.json:parse:` for a file that doesn't parse. An error with a
`param` adds it, `<file>:<keyword>:<instancePath>:<param>`, so a missing
`name` is `skills/pdf/SKILL.md:required::name` and a missing `description` a
key of its own: two errors of one keyword at one pointer never share a key,
and one can't be swapped for the other under a baseline that counts them. A
message quotes the schema, and a parser's own wording moves with its version,
so neither a reworded pattern nor a library bump turns a grandfathered
finding new. Every error is keyed, since each fails the slot.

tsc's key (`types`) has the same form, its rule the diagnostic's `TS` code and
its message the first line of tsc's with what tsc filled into it written
`…`: each single-quoted span as `'…'`, then each double-quoted span as
`"…"`, each span in backticks as `` `…` ``, the list a "following …:" message
ends on as `…`, and every run of digits as `…`. So
`src/a.ts:TS2322:Type '…' is not assignable to type '…'.`,
`src/a.ts:TS2554:Expected … arguments, but got ….`, and
`src/a.ts:TS2740:Type '…' is missing the following properties from type '…': …`.
That text changes on edits elsewhere, as an anonymous object type prints its
whole shape, a property added to a type lengthens the list of those a value
lacks, and an older tsc names a module by its absolute path, so the key names
the error rather than what it mentions, and the errors it names alike in one
file are counted under it. A quote with a letter or digit on its outer side,
as in `can't`, bounds no span. Every tsc diagnostic can fail the slot and is
keyed. Where a run lists such a key's new findings, on stderr beneath the key
and in the digest, it shows each finding as tsc printed it, its place and
message whole. A run that stopped tsc short of some errors observes nothing, as one
that timed out doesn't: it masks nothing and prunes nothing, its check's
`reason` says why, and `checkride baseline` keeps the check's previous keys
and says why too, while `checkride/findings` still serves every finding it
printed. tsc stopped short when:

- it reported a diagnostic with no file, or on a `.json` file, where it
  reports a config it couldn't read or rejected: it type-checks none of a
  project whose options it rejects, and an unknown option, which it only
  reports, counts too;
- it reported a syntax error, a code tsc's parser reports (read from tsc
  7.1.2's), after which it type-checks none of that project;
- a content mapper (TypeScript 7.1) failed on a file or reported an error of
  its own, either of which tsc counts as a syntax error. An error of a
  mapper's own is keyed on the prefix it prints where `TS` would be, as in
  `src/App.vue:vue2304:…`;
- it reported `TS6305`, a referenced project whose declarations weren't
  built, whose types every file importing it then lacks;
- its output shows it died part way: killed by a signal, as pnpm, yarn or
  Node, under typescript 7's own launcher, reports one, or crashed, as a Go
  panic or fatal error, a Node heap or stack failure, or an uncaught
  exception shows. A line of a diagnostic, whatever its type holds, never
  counts;
- it found anything in a build that skips each project depending on one with
  errors: under `--stopBuildOnErrors`, with one dash or two and unless `false`
  follows it, or, before TypeScript 5.6, under `--build` itself, when the
  check's pin names the version and the build spans project references (it
  names more than one project, or the tsconfig it builds, `tsconfig.json`
  when it names none, holds `references` or can't be read). An argv that
  hides tsc's flags behind a script reads as tsc's default.

Some of what tsc hides a run can't show. Under `--noEmit` any other error in
a project hides its declaration-emit errors, and a project that skips its
emit under `noEmitOnError` never reports them. A referenced project that
emitted no declarations leaves each file importing it by its package's name
with `TS2307`, a module tsc can't find, or with an older build's
declarations where those still sit. Either way a run can prune the key of an
error it hid, which comes back as new once tsc reports it again.

Three more things read as a tool that stopped short, with the same outcome:

- cargo hit an error, and it checks no crate that depends on one with an
  error: a crate that doesn't compile, a build script that failed, or a lint
  that is an error, since the code or its `Cargo.toml` denies or forbids it, or
  a custom check named `clippy` runs it under `-D warnings`. Where a lint did
  it, the `reason` says what gets past it: `warn` in place of `deny`, or
  `-W warnings` in place of `-D warnings`, each of which still fails the
  check;
- a signal killed the tool of any check the baseline keys, beneath a launcher
  or a shell that then exits by itself: pnpm's
  `Command was killed with SIGKILL` line, yarn 1's
  `Command failed with signal "SIGKILL"` or `Exit signal: SIGKILL`, or an exit
  code of 128 and the signal's number, `137` for an out-of-memory kill. A run
  its launcher's own signal ended records `-1`, which observes nothing either;
- cspell said on stderr that it couldn't read a file, a config or a
  dictionary, or found anything under `failFast`, from `--fail-fast` or the
  config it reads, which ends its run at the first file with a finding. A
  `failFast` set only in a config that one imports isn't seen.

Such a check, tsc's apart, still lists in `new`, and on stderr, what it
found that the baseline doesn't hold. tsc's lists nothing there, since the
error its `reason` names is the one to fix first.

A finding that fails the slot but names no file, such as staticcheck's
`compile` problem or a typos misspelling in a file name, keys with an empty
file. go build's, cargo check's, mypy's and basedpyright's type errors are
parsed for `checkride/findings` but never keyed, since each tool can stop
before it reports every error, and a run can't say which of the errors it
never reached were fixed: go build at ten errors in a package, building no
package that imports a broken one; cargo check at the first crate with
errors; mypy at a blocking error, a syntax error among them; and basedpyright,
in a file, at a syntax error its parser's recovery swallows the rest past.
Neither are terraform validate's errors, from a configuration that can't plan
either, trivy's misconfigurations, and pnpm audit's advisories. Line and column are never part of these
keys, so a finding keeps its key when unrelated edits move it — the property
the ratchet and the merge story stand on. Neither is a place the message
itself names, which a key writes `…`: ruff's `from line 8`, govet's `at line
6`, eslint's `on line 3 column 7`, revive's `(lines 56 and 58)`, and both
ranges of dupl's ``28-39 lines are duplicate of `a.go:41-52` ``. Where a run
lists such a key, on stderr and in the digest, it shows each of its findings
whole, as it does tsc's. fallow's three slots (`dead`, `dupes`, `health`)
key on category and symbol instead, in the forms the parser documents, and
add a position only for a finding with no symbol to name. A `health` unit
fallow emits once to a file counts as a symbol: an Angular component's
`<component>` roll-up, and the one `<template>` of a markup file (an Angular
`templateUrl` file, or a `.vue`, `.svelte` or `.astro` component). An inline
template in a script file keeps its position, since nothing else tells two in
one file apart, and so does a Svelte `<snippet:NAME>`, since two in one file
may share a name. An import across a zone boundary keys on the two files it
joins, and a package cycle on its packages' roots. fallow 4 lays its reports
out anew, under new rule names, and its findings key as fallow 3's did, so one
baseline holds under both, but for a clone 4 gives another fingerprint. A
fallow finding the parser
can't key still counts, so no baseline masks its check: the line beneath the
check's status says what the keys miss, and `checkride baseline` says so on
stderr. So does a gate of fallow's own that failed on something other than a
finding: a file it couldn't parse under `failOnParseError`, a coverage gap
under fallow 3's `coverage-gaps = "error"`, a score below its floor. Through 0.27 a
duplicate export alias, a namespace escape, a dependency override, an uncaught
error tag, a constant parameter and a test fallow calls low-signal keyed on
their position; a baseline that holds one under it still grandfathers it
there, until the next capture. Such a test keys on its titles now, and on its
position only where one of them is computed. A file in a key is
named from the repo root: a target's check prints paths relative to its root,
and the key joins the root on, so `src/a.ts` from a target at `apps/web` keys
as `apps/web/src/a.ts`. A check at the repo root keeps the path as printed. An
absolute path inside the repo, which staticcheck, ruff and basedpyright print
for every finding, is made relative to the repo root, so a key reads the same
on every machine.

**A key grandfathers as many findings as it was captured with.** A key has
no position, so two of one finding in a file, two unchecked `x.Close()` calls,
share it. A check `counts` names is counted: each key grandfathers its count,
or one when the entry doesn't list it, and a finding past that is new. It
fails the check as a new key does, and stderr lists the key with both numbers,
`(3 found, 2 grandfathered)`. stderr lists a check's first ten keys with new
findings, sorted as the summary's `new` is, then a line saying how many more.
A check `counts` doesn't name was captured before
counts, by a release before them, and each of its keys grandfathers any number
of findings, as every key did then, so an upgrade changes no verdict. A
summary's `baselined` counts the findings the baseline grandfathered, not its
keys.

**The message inside a key belongs to the tool.** A key carries the tool's own
wording. A tool upgrade that rewords a message, renames a rule, or restructures
its report re-keys those findings, and they report as new until
`checkride baseline` recaptures them; a change to one of checkride's own
parsers does the same (0.6.0 and 0.9.4 were two), and the release notes say
so under that release. What is promised is the notice, never the wording.

So a run notices when a check ran another copy of its tool than
`captured_with` records: where both sides name a `toolchain_version`, one on
another `major.minor` line, such as Go 1.25.3 and 1.26.0 but not 1.25.5; past
that, where both sides name a `tool_version`, a different one, whatever
source named it, and where either names none, a different `pin_source`, such
as keys captured from `PATH` and a run in a Nix dev shell.
A record from a release whose `mise` source named no version reads as the
same copy as any run through mise. Such a check carries `baseline_captured_with` in the
summary, and a `baseline:` line on stderr names both copies when it has new
keys, or keys the ratchet held back, as its digest section does when it
fails. Its verdict is
unchanged: a new key still fails it. The ratchet prunes none of its keys,
since the copy the baseline was captured with may still report them. A check
with no record in `captured_with` is never held back.

**Written canonical, written atomically.** Every writer — `checkride baseline`
(including `init --baseline`), the ratchet, `recover --pick` — writes one shape:
slot names sorted, keys within each slot sorted and unique, `captured_with`
after `slots` with its checks sorted and each entry's `pin_source` before its
`tool_version`, and that before its `toolchain_version`, then `counts`, its
checks and keys sorted, each count two or more, two-space indentation, a trailing newline, through the
temp-file-then-rename write of the crash-consistency promise above. Two
branches that grandfather the same debt with the same tools produce
byte-identical files, and a write that would change nothing is skipped. A hunk
in `git diff` of this file is a change to the debt set or to the tools that
captured it, never to its formatting.

A baseline file can be a symlink to a file elsewhere in the repo, or sit in a
directory that is one. checkride reads and writes the file the link names,
and the link stays. It never reads or writes a file outside the git work
tree, and it writes nothing where a symlink would make two of the repo's
baseline files one. A run also stops before using another suite's baseline
to mask findings. It checks for other suites' baseline names at the repo
root, at each declared target's root and beside the files the links name.

When checks move between baseline files, checkride writes the receiving
files before removing any old copies. It checks for concurrent edits before
the move and again before cleanup. A failed move can leave duplicate copies.
Review the files and retry after resolving any conflict.

**Read is tolerant, and fails closed on the future.** A malformed baseline
never breaks a run. A file that does not parse, or whose `slots` is not an
object, masks nothing, and the run says so on stderr; `doctor` flags the same
file between runs. Inside a file that does parse, an unknown top-level field is
ignored, a slot whose value is not an array is dropped, a non-string key is
dropped, a `captured_with` entry that names no `pin_source` string, or no check
in `slots`, is dropped, a `counts` entry for a check `slots` doesn't hold is
dropped, and so is a count for a key the check doesn't hold, or one that isn't
a whole number of two or more. A `counts` entry that isn't an object still
counts its check, each key once, and a `counts` that isn't an object counts
every check, so a damaged count fails closed. A missing
`schema_version` reads as `1`. A `schema_version` above
the one this release writes is dropped whole: the run reports every finding
that is there rather than guess which ones a newer file meant to mask. The
reader takes text, not a path, so a historical copy from `git show` parses
under the same rules — which is what `recover` is built on. A key an earlier
release wrote in a form this one replaced reads as the key it takes now, so an
upgrade that moves a key without a change in what it names changes no
verdict: the `health` keys 0.18 wrote for `<component>` and a markup file's
`<template>`, which carried a position, read without it, and so do the keys
through 0.27 that hold a place their message names. A counted check
whose old keys read as one key grandfathers as many findings under it as they
did together. The file on disk keeps the old form until the ratchet or a full
`checkride baseline` rewrites it, since a narrowed capture and
`baseline --versions` leave every check they don't touch as the file holds
it.

**Who writes to it.** Keys are added only by `checkride baseline` and
`recover --pick`; a normal run only removes them, and only on a fully observed
run — the ratchet rule in [Timeouts and interrupts](#timeouts-and-interrupts),
and so does `checkride baseline --versions`, which never adds one. Counts
follow keys: `checkride baseline` counts every check it observes that holds a
key, the ratchet and `--versions` only lower a count to what the run found,
and never count a check, and `recover`'s union keeps each current key's count,
taking a recovered key's from the first counted snapshot that holds it.
A release before counts drops `counts` when its ratchet rewrites the file,
which leaves every key grandfathering any number again.
A check observes its entry only when it reached a verdict on its own findings.
One that timed out, failed to spawn or was interrupted (exit `-1`), whose tool
stopped short, or that failed without a single finding its parser could read (a
refusal, missing setup, a crash), observes nothing: it prunes none of its keys, and it is never
masked green, so a timeout whose partial output holds only grandfathered keys
stays red, fallow's included, whatever report it had printed.
A launcher reporting an interrupted fallow process also leaves its check
red, even with a complete report. The dependency check treats unexplained
audit failures, unknown severities and incomplete or invalid severity
counts as no verdict, with `exit_code: -1`. Its evidence cannot prune keys.
`checkride baseline` keeps such an entry's previous keys, and its
`captured_with` record, and names the check on stderr, rather than writing it
empty. It does the same for a check that skipped itself, and for an opt-in
check, which a capture runs only where `--only` names it. A check that failed
on a finding the baseline doesn't hold prunes none of its keys either, on that
run: what failed it can hide the rest, as a syntax error hides every other
finding in its file from a linter, so what was fixed is pruned by the next full
run the check passes. fallow passes over a file it couldn't read whole, so a
key that names one stays until it can. Only `checkride baseline` writes `captured_with`: the ratchet carries it
as it is, and `recover --pick` keeps the current file's record for each check
that has one. `checkride baseline --versions` writes a check's record only as
[its rule](#cli) admits: for a check that ran to a verdict, reported no key its
entry lacks and no more findings of a key than it grandfathers, and ran a copy
the repo's pins chose, its toolchain included. A release before
0.16.0 rewrites the file without it.
`recover`'s own promises are in [CLI](#cli). The generated `protect` hook denies
an agent's edits to the file, so a change to it arrives as a reviewed diff.
It denies them to a file of that name anywhere in the repo, which covers a
[local target's](#checkridebaselinejson) own, under every harness.

A [named suite](#cli) keeps its own baseline beside it,
`checkride.<name>.baseline.json`, of the same shape and under the same rules.
`protect` denies edits to those files too.

**A local target's file.** A [local target](./targets.md#local-targets) keeps
its checks' keys in a file of the same name at its own root:
`web/checkride.baseline.json` for the target at `web`, and
`web/checkride.<name>.baseline.json` under a named suite. It is a schema
version 1 file of the same shape, holding only that target's checks, the
`web:lint` and `web:types` of a target named `web`. The file at the repo root
holds the repo-scope checks and every target that isn't local. A run reads
them all as one baseline:

- a target's findings are masked from the file at its root, and a repo-scope
  check's from the root file;
- a local target's keys still in the root file are read too, so making a
  target local turns none of its grandfathered findings red;
- a file left at the root of a declared target that is no longer local is
  still read, for that target's checks;
- a file at a target's root is read for the checks of the targets at that
  root and no others, so an entry there for another target's check, or for a
  repo-scope one, masks nothing, and a file at the root of no declared target
  is never read;
- where two files hold one check, the file that owns it stands: its
  `captured_with` record is the check's, each key takes the count it gives,
  and a key only the other file holds grandfathers what that file records,
  or one finding where the owner counts the check and the other doesn't;
- each file has its own state, so one that can't be parsed masks nothing of
  its own and every other file masks as usual;
- and a file at a target's root that resolves outside the repository, through
  a symlink, is never opened.

A repo with no target below its root reads the one file at its root, as it
always has, and so does one with no file at any target's root. A baseline
handed to `runChecks` stands in for every file.

The ratchet writes each file on its own, under the rule above: only a fully
observed run of the repo's own writes any, and a partial run writes none.

- A file is written only when what it holds changes, so a key fixed in `web`
  rewrites `web/checkride.baseline.json` and leaves every other file
  byte-identical.
- Each check's keys land in the file that owns them and leave every other
  file. A local target's keys still in the root file move to its own, which
  the run creates when it isn't there, and a file left by a target that is
  no longer local gives its keys to the root file and is removed. A baseline
  file at a target's root that holds none of that target's checks, a nested
  repo's own, say, was never its shard, and is left alone.
- A file that couldn't be parsed, or that resolves outside the repository,
  is never written, and an entry another file holds for one of its checks
  stays where it is, unpruned, until the file is repaired. The warning under
  the summary names the file, and `recover` restores it.
- An entry in a target's file for a check that isn't its target's is never
  read, and no writer moves or drops it.
- stderr names each file written, `baseline: ratcheted
  web/checkride.baseline.json to 3 grandfathered finding(s)`, and each one
  removed. The red-run hint reads each file's history, and names the file
  when there is more than one.

`checkride baseline` writes through the same map.

- A capture of every check writes each check's entry to the file that owns
  it, and takes it out of every other file that is read for it, so stray keys
  move both ways at once: a local target's leave the root file, and a file
  left by a target that is no longer local is removed. The root file is
  always written, and so is a local target's file that is already there; a
  local target with no key to hold gets no file. stderr has a `baseline:
  wrote <file> — N finding(s) across <checks>` line for each file written.
- Under `--only` or `--skip` each check the capture recorded takes its new
  entry in the file that owns it and leaves every other file, and every other
  entry stays as its file holds it. A file that owns none of the recorded
  checks, and holds no stray entry for one, is left byte-identical.
- `baseline --versions` re-records in place. A re-recorded check takes its
  new capture record in every file that holds it, each file's keys for it are
  pruned to the ones the check still reports and its counts lowered, and no
  key moves between files. A file is written only when an entry of its own
  changes, and stderr names each one.
- `doctor`'s `baseline` row counts every file on disk, `4 grandfathered
  finding(s) across 3 files`, and says how many keys sit in a file that
  doesn't own their check, which the next full run moves. A file that can't
  be parsed is named, and so is a file of the baseline's name at no declared
  target's root, which nothing reads; a baseline beside a config of its own,
  an example's or a fixture's, is a nested repo's and is left out. The row is
  never required.
- None of the three writes over a file it couldn't read. With the baseline
  spread over more than one file, a file that can't be parsed, or that
  resolves outside the repository, is exit 2 naming it, before anything
  runs. A repo whose baseline is the root file alone, targets declared or
  not, is as it was: a capture of every check replaces a mangled file whole,
  and a narrowed one and `--versions` refuse it.

## CLI

The command set — `checkride` (run), `init`, `doctor`, `fix`, `baseline`,
`recover`, `target`, `agent-setup`, `hooks`, `gate`, `protect`, `triage`,
`qa` — and the run flags:

```text
--only <a,b>  --skip <a,b>  --include <a,b>  --all  --changed  --base <ref>
--bail  --json  --digest  --strict  --concurrency <n>  --config <path>
--out <dir>  --defaults <path>  --discover  --pins <mise.toml>  --static-only
--suite <name>  --annotate github  --summary github  --progress <auto|log>
```

are promised. New commands and flags are additive; removing or repurposing one
is a breaking change. `baseline` additionally promises `--versions`, whose
rule is below, and `--only` and `--skip`, and `init` and `agent-setup` promise
`--hook <a,b>` (select which hooks to write: `gate`, `dirty`, `protect`; an
unknown name is a usage error naming the valid set; omitted, they write
`protect` plus every hook the harness's config already carries, so the stop
gate is opt-in for a new repo and kept refreshed in one that has it),
`--no-hook` (write none; a usage error beside `--hook`),
`--remove-hook <a,b>` (tear installed ones back out — the config entry and the
generated script; same usage-error rule, and naming one hook in both `--hook`
and `--remove-hook` is a usage error), and `--harness <a,b>` (which harnesses to
write them for: `claude`, `cursor`; same usage-error rule). Omitting `--harness`
selects `claude` plus any harness the repo shows evidence of. `init` also
promises `--lang <ts|go|rust>` for a new project, its `--shape` values for each
(`flat`, `monorepo` and `hybrid` for ts, `module` and `workspace` for go,
`crate` and `workspace` for rust), and `--module <path>` for a Go module's
path. A `--shape` its `--lang` doesn't take is a usage error, and so is a
`--lang` other than `ts` in an existing repo, which `init` reads the languages
of for itself.

**A word that belongs to no flag is refused.** A run, `fix`, `doctor`,
`init` and `agent-setup` exit 2 on one before they do anything, since
`--only lint types`, with its list cut short by a space, would otherwise be
green without `types`. A bare `--` is ignored wherever it sits, so
`pnpm check -- --only lint`, which hands it on, narrows the run as
`npm run check -- --only lint` does. `triage` and `qa` take one word, the path
of the repo to read, and exit 2 on a second.

**`fix` runs the selected fixers over the repo as it stands.** It takes
`--only`, `--skip`, `--include`, `--all`, `--concurrency`, `--config` and
`--suite` as a run does, and `CHECKRIDE_CONFIG` and `CHECKRIDE_SUITE` too. It refuses, with exit 2 before
anything runs, the flags that would change which files its fixers rewrite
or with which tool: `--static-only`, `--discover`, `--base`, `--out`,
`--defaults`, `--pins`, `--annotate`, `--summary` and `--progress`, each named with why, as in `fix doesn't take
--static-only: fixers rewrite files and can load the repo's code`. It
accepts the other run flags 0.14 accepted, `--changed`, `--bail`, `--json`,
`--digest` and `--strict`, without acting on any of them, and it never reads
`CHECKRIDE_PINS`, `CHECKRIDE_DEFAULTS`, `CHECKRIDE_OUT`,
`CHECKRIDE_BASE`, `CHECKRIDE_ANNOTATE` or `CHECKRIDE_SUMMARY`. Each fixer is the copy of its tool the repo pins, over the
targets its config declares.

**`--config <path>` and `CHECKRIDE_CONFIG` name the config file.** Run,
`doctor`, `fix` and `baseline` read that file in place of
`<cwd>/checkride.config.json`. The flag beats the variable, and an empty
variable counts as unset. A relative path resolves against the working
directory; the file's own relative `extends` resolve against the file, while
paths inside its values stay relative to the repo being checked. A named file
that doesn't exist is exit 2, never a fall back to the repo's config. A run
whose file sits outside the repo (the directory checkride runs in) never
ratchets and never writes `checkride.baseline.json`, because it doesn't speak
for the repo's own gate; stderr says so when a ratchet would have pruned keys.
A file inside the repo, and the `baseline` command wherever its file sits,
behave as they do without the flag. `gate` takes neither: it strips
`CHECKRIDE_CONFIG` from the check it spawns, which always reads the repo's own
config.

Root configs, included configs and `extends` chains stay inside the work
tree, including package manifests and package entry points. A file the
caller explicitly names outside the checkout starts its own chain in that
file's work tree or, outside git, its directory. Paths inside the checks
still refer to the checkout. A `detect` marker must be relative and resolve
inside the checkout. A path that leads out is exit 2 whether or not its
destination exists.

A preset package under Yarn's Plug'n'Play is the exception. Yarn writes no
`node_modules` there and keeps each package in an archive, by default in the
user's home folder, and checkride reads the preset from its archive. Only the
map that Yarn loads into a process it starts says where an archive is, and
checkride never loads one itself: started any other way it exits 2 and says to
run `yarn checkride`. A preset in an archive can name the other files of its
own package and the packages that package depends on, and no other file outside
the work tree. A package that `link:` or `portal:` takes to a folder outside
is refused, even if the folder's name ends in `.zip`. When a relative
`extends` crosses into a different workspace, that workspace supplies the
dependencies for the next preset.

A config that is a symlink finds its relative `extends` beside the link. A
local target's file finds them beside the file the link names.

**`--defaults <path>` and `CHECKRIDE_DEFAULTS` layer a config below
detection.** Run and `doctor` read the named file as a defaults layer, which
fills only what the repo leaves empty. A slot that no entry of the repo's
decides and detection leaves without a tool takes one from the file's
`packs.<pack>.checks`, then its `checks`; its entry records
`origin: "defaults"`, and its status line ends `[defaults]`. A tool detection
found, a repo entry that picks a tool or says `false`, and an inactive slot
stay as they are. A defaults `false`, or an entry naming an adapter the
check's pack doesn't have, fills nothing, so a ts linter at the file's top
level never lands on a go target. A filled slot keeps the opt-in status the
repo gives it, so an opt-in slot still needs `--include`, and the repo's
`optIn`, `timeout` and `order` apply over the file's. A custom check of the
file's joins only under a name the repo's config declares in none of its
blocks, a `false` included, and records `origin: "defaults"` too. The file's
top-level `timeout` and `requirePins` apply only where the repo's config sets
neither. The file holds only `checks`, `packs`, `extends`, `timeout`,
`requirePins` and `schemas`: `targets`, or any other key, exits 2. So does an
entry that breaks a rule resolution holds entries to, or a top-level entry
naming an adapter no pack has, whether or not it fills a slot in this repo,
and every such error names the file. The flag beats the variable, an empty
variable counts as unset, a relative path resolves against the working
directory, the file's own `extends` resolve against the file, and a named file
that doesn't exist is exit 2. A run with it never ratchets and never writes
`checkride.baseline.json`, wherever the file sits, and its summary records the
file as `run.defaults`. `gate` strips `CHECKRIDE_DEFAULTS` from the check it
spawns.

**`--pins <mise.toml>` and `CHECKRIDE_PINS` override the repo's pins.** A
run reads the named file's `[tools]` entries with their versions, each a
string or an inline table's `version`; an entry with no version, a
`[tools.<id>]` table, a file that pins no tool at all (no `[tools]` table, a
mistyped `[tool]` among them, or an empty one), or a missing file exits 2,
naming the file. The file
becomes an `override` source at the head of every pack's pin chain, ahead of
the repo's own pins: a tool whose mise id it names runs as
`mise exec <id>@<version> -- <bin>`, offline and with mise's installs off, and
records `pin_source: "override"` with the release `mise where` resolved that
version to as its `tool_version`, `2.14.0` for a `2.14`, as `doctor` reports
it. A
toolchain it names, such as `go`, runs that copy too. A version mise hasn't
installed, as `mise where` reports it, fails the check naming the tool and the
`mise install` that would fix it, and nothing downloads. It changes which copy
runs, never which checks run, so detection still reads only the repo's files.
mise reads no config file inside the repo for such a tool: checkride adds the
repo root to `MISE_IGNORED_CONFIG_PATHS`, after any paths it already holds, on
both the `mise where` and the `mise exec`, so a `mise.toml` there that mise
hasn't trusted neither fails the check nor gets trusted, and its `[env]` never
reaches the tool. A refusal names `mise trust` only for a config file above the
repo, which mise still reads.
The flag beats the variable, an empty variable counts as unset, and a relative
path resolves against the working directory. A run with it never ratchets and
never writes `checkride.baseline.json`, its summary records the file as
`run.pins`, and `gate` strips `CHECKRIDE_PINS` from the check it spawns.
`doctor` reads the flag and the variable the same way, and probes the copies
such a run would launch: each check whose tool or toolchain the file pins
reports `pinSource: "override"` and, as `toolVersion`, the version
`mise where` finds for it, a prefix resolved to the installed release. A
version mise hasn't installed reports the tool missing, naming the
`mise install` that would fix it, and a tool the file pins leaves the
unpinned rows.

**`--static-only` selects checks for a run before the repo is installed.**
Run both passes over untrusted code inside a sandbox. The selector looks
at names and known config keys. A tool release can add a way to load code
that the selector misses. A config whose keys checkride needs to inspect
but cannot read inside the repo makes its check skip.
A selected check stays in only when every
rule holds, and is otherwise skipped with the reason `static-only: <cause>`:

1. Its adapter is marked static in the registry, or a defaults file's entry
   vouches for it with `static: true`. A custom check from the repo, or an
   entry that swaps a static adapter's command, never qualifies, and neither
   does an entry whose `args` or `changedArgs` add an argument the adapter's
   own don't carry, such as prettier's `--plugin`, whether the repo's config
   sets it or a preset it extends does. An entry that only drops or reorders
   the adapter's arguments, as oxlint without `--type-aware` does, keeps the
   mark, as long as a tool the package manager runs still comes first, after
   `exec`: without `exec`, `pnpm prettier` is a package script of that name,
   where the repo has one, so that swaps the command too. A defaults entry
   with `static: true` keeps its vouch. The skip names what the entry did: the
   command it swapped in, or the first argument it added.
2. Its argv carries none of the adapter's flags that need the install, such
   as oxlint's `--type-aware`, which the blessed oxlint invocation carries
   wherever a package.json from the check up to the repo root declares
   `oxlint-tsgolint` or `tsrs`, and none that load code, such as tflint's `--config`. A
   flag counts with its value after `=` as well.
3. None of the adapter's code configs, such as `.markdownlint-cli2.cjs`,
   `oxlint.config.ts` or `prettier.config.mts`, sits where the tool reads a
   config, in any case of its name: under the check's directory, and for
   prettier and oxlint, which take the nearest config above a file, directly
   inside each directory above a target's root too, up to the repo root. The sniffs
   read what's on disk there, files git ignores included, but never inside a
   `node_modules`, whose packages' configs no static tool reads; a vale
   `StylesPath` or a cspell `import` that reaches into one counts instead,
   since what it names goes unread, as does a `StylesPath` outside the repo:
   absolute, under the home directory, or climbing out with `..`.
4. None of the config keys that load code is set in a config file it reads,
   such as `jsPlugins`, `extends` or a true `typeAware` in `.oxlintrc.json` or
   `.oxlintrc.jsonc`, `outputFormatters` in `.markdownlint-cli2.jsonc`, the
   `command` of a rumdl code-block tool, or a script, JavaScript or
   TypeScript, in cspell's `import` or `reporters`, in any of the config names
   cspell reads. A config held
   in `package.json` counts the same way, read from its `prettier`, `cspell`
   or `markdownlint-cli2` property, and a dependency of that name doesn't. A
   config that names a shared config, as a `.prettierrc` or `package.json`'s
   `prettier` can by holding a module's name as a string, counts, and so does
   a `package.json` that won't parse. A vale style that `extends: script`
   counts in any directory, since `StylesPath` can name any.
   A key counts however the file's parser would still read it: spelled with
   `\x`, `\u` or `\U` escapes, opening a flow mapping such as
   `{plugins: [./x.mjs]}`, or after a comma. A longer name that ends in it,
   such as `no-plugins`, doesn't. A key's value is read the way the parser
   reads it too, so a cspell `import` of a script counts with a `#` inside its
   quotes, split by YAML's escaped line break, past a comment at column 0 in
   its list, running on over lines, or behind a tag, and a YAML alias counts
   without being read.
5. Its tool resolves without an install. A tool whose pin source can't run it
   here, such as a `pnpm exec` tool missing from `node_modules/.bin`, skips
   with `static-only: needs an install (<detail>)` instead of failing.

The static adapters are prettier, biome and biome-format, oxlint, ast-grep,
markdownlint-cli2, rumdl, cspell, typos, vale, shellcheck, shfmt, gofmt, ruff
and ruff-format, terraform-fmt, tflint and trivy-config, and the `links`,
`unclaimed` and `schema` built-ins; the rest never qualify. Three ways to load code are
known and not sniffed: a `prettier` key in a `package.yaml`, a cspell
`import` of a bare package name that resolves to a script, and whatever
trivy-config's own config can load. A terraform target's tflint
also skips wherever it would run a plugin binary, as
[Packs and pins](./packs.md#the-terraform-pack) lists. The run is
partial, so `run.partial` and `run.static_only` are `true`, and it never
ratchets or writes `checkride.baseline.json`. `doctor --static-only` reports
what such a run would do: each check it would skip carries the same
`static-only: <cause>` as `skip` and fails nothing, the run's own launcher
says whether each kept check's tool resolves without an install, and a
missing install is a warning rather than a failure.

**`--discover` checks the targets the repo's files propose.** Run and
`doctor` take the targets discovery proposes, the ones existing-mode `init`
would write, and apply them in memory as if the config declared them, writing
nothing. A config that already declares `targets` keeps them: run and `doctor`
check those targets as they would without the flag, and stderr carries one
note naming them as the reason, `--discover: the config declares its targets
(web, api), so they stand in for discovery`. The summary still records
`run.discover`, no target carries `discovered`, and the run never ratchets.
Otherwise, discovery reads the files git lists. A root that holds a
`package.json`, `pnpm-workspace.yaml` or `tsconfig.json` and runs a ts tool
of its own proposes one `ts` target at the root, which claims every nested ts
project. The root runs one when the config picks a tool for a target-scope
slot, at its top level or in `packs.ts.checks`, or when detection finds a
default ts check's tool there: a config file such as a `tsconfig.json`, an
`.oxlintrc.json` or a vitest config, or a package the root `package.json`
lists in `dependencies` or `devDependencies`. Otherwise each top-most
directory below the root holding a `package.json` or `tsconfig.json`
proposes its own, and a root `package.json`, which only installs tools, is
added to `unclaimed.ignore` in memory, since no ts target can claim it.
Each top-most `go.work` directory proposes a `go` target that claims the
modules its `use` directives name, and each top-most `go.mod` no go target
claims proposes one more. Each top-most `Cargo.toml` with a `[workspace]` table
proposes a `rust` target, and each top-most `[package]` manifest outside it one
more; a cargo-fuzz harness, whose `[package.metadata]` sets `cargo-fuzz =
true`, proposes nothing, so the crate above it claims it. Each top-most
directory holding a `pyproject.toml`, `setup.cfg` or `setup.py` proposes a
`python` target. Each directory holding a `.terraform.lock.hcl` proposes a
`terraform` target, one below another included: a root module no module call
reads, which the outer one's `validate` never checks. Such a nested target
switches `lint`, `format` and `security` off, since the outer one's
`tflint --recursive`, `fmt -recursive` and `trivy config` already read its
files, and runs `validate` alone. Each top-most directory holding `.tf` files
that none of those claims proposes one more. Each directory holding a `.odin`
file proposes an `odin` target, a package nested in another's directory
included. Where a pack's second rule
finds a root above one its first rule proposed (a `go.mod` above a `go.work`,
a `[package]` above a `[workspace]`, `.tf` files above a lock file), the inner
root wins and the outer one proposes nothing, since two targets of one pack
can't nest, terraform's lock-file roots and odin's packages apart: its markers
stay unclaimed, so
`unclaimed` reports them rather than the run failing. The shell files outside all of those gather into one
`bash` target, those at such an outer root included. A
target is named after its root's last segment, `.` becoming `app`. When two
targets would take one name, or one would take a slot's, a reserved or a
custom check's name, each of them takes a longer one, whatever order they were
found in: targets at one root their pack's name (`ts` and `go`), targets at
different roots the shortest run of their root's trailing segments no other of
them shares (`api-infra` and `web-infra`), and one with neither its pack's
name after its own (`test-ts`), then a number. When discovery proposes nothing, or only one target at the root of
the pack the root marks, the repo stays in implicit mode and the run is
unchanged. Otherwise the target at the root of that pack takes the top-level
entries for target-scope slots and the baseline's entries, `lint` read as
`app:lint`, as `target add` would hand them over, so masking keeps working.
With no such target, those entries are dropped, and stderr names each. The
summary's `targets` entries carry `discovered: true` and `run.discover` is
`true`. The run never ratchets or writes `checkride.baseline.json`.

**`--changed` measures from one base ref.** It resolves from `--base <ref>`,
then `CHECKRIDE_BASE` (an empty variable counts as unset), then the config's
`changedBase`, then `origin/main` when it names a commit, then `HEAD`. A check's
`changedArgs` say `{base}` where they need it: vitest runs `--changed {base}` and
jest `--changedSince {base}`, so with nothing named and `origin/main` present the
argv is the one 0.14 spawned. A base that `--base`, the variable or the config
names and that doesn't name a commit exits 2 before anything runs, because
narrowing from some other base would check a different change. A defaulted
`origin/main` that doesn't resolve, as in a clone without that remote, falls
back to `HEAD` with a warning on stderr. Outside `--changed` the base is never
resolved, and `gate` strips `CHECKRIDE_BASE` from the check it spawns, as it does
`CHECKRIDE_CONFIG`.

**With `targets`, `--changed` skips the targets nothing changed under.** The
changed paths are every path that differs between the work tree and the merge
base of the base and `HEAD`, committed, staged or not, plus the untracked files
git doesn't ignore. A rename counts as both its paths, and with no merge base
the base itself stands in. git names a submodule that changed, or an untracked
repository nested in this one, by its own path and no more, so such a path
counts as a change under every root inside it. Each check of a target with no
changed path under its root is recorded as skipped, with the reason `no
changes under <root>`.
Repo-scope and top-level checks run as before, and an affected target's checks
get their `changedArgs`. When git can't list the paths, as outside a git
repository, no target is skipped and stderr says so. A repo without `targets`
narrows through `changedArgs` alone, as it always did.

**A Go check names its packages with `{go-packages}`.** An adapter argument
that is exactly `{go-packages}` expands, in a go target or a Go root without
targets, to `./...` at a module root, and to `./<dir>/...` for each `use`
directive at a `go.work` root, in `go.work` order, since a workspace root's own
`./...` matches none of its modules. `argv` records the expansion.

**A Go workspace narrows to the modules a change touched.** At a go target
whose root holds a `go.work`, `go build` and `go test` run only the modules
that hold a changed path, the deepest `use` directory winning, and every
module that depends on one of them, transitively, where a module depends on
another by requiring its module path or replacing a module with its
directory, in its `go.mod` or the `go.work`, or by importing one of its
packages from any `.go` file, a `_test.go` file included, since a workspace
resolves an import no `require` names. An import belongs to the workspace
module whose path is the longest prefix of it; a module's files are the ones
its `./...` reaches, stopping at a directory that holds its own `go.mod`, and
a `.go` file checkride can't read makes its module depend on every other.
Their argv names `./<dir>/...` for each, in `go.work` order, and the entry records
`narrowed: { units, total }`. A change to `go.work`, `go.work.sum` or any
`go.mod`, to a submodule that holds one of the modules, or a workspace file
checkride can't read, runs every module and records no `narrowed`; a change
under none of the modules skips both checks
with the reason `no Go module changed under <root>`. deadcode and govulncheck
read the whole program, so they never narrow, and a single module has
nothing to narrow.

**With `targets`, `unclaimed` reports the code no target checks.** It's a
repo-scope slot that runs in every multi-target run. A marker is a file that
marks one language's code: `package.json` and `tsconfig.json` for `ts`,
`go.mod` and `go.work` for `go`, `Cargo.toml` for `rust`, `pyproject.toml`,
`setup.cfg` and `setup.py` for `python`, `.terraform.lock.hcl` and every
`*.tf` file for `terraform`, and every `*.odin` file for `odin`. A marker is claimed when a target of its pack is
rooted at the marker's directory or above it, so a target at the root of a
workspace claims every package in it. Every marker no target claims fails the check (exit 1),
except one under `node_modules/`,
`vendor/`, `target/`, `.venv/`, `.terraform/`, `.check/`, the output directory,
any `testdata/` or any `test/fixtures/`, and one an `unclaimed.ignore` glob
matches, the glob matching the path or a directory above it. The files it
reads are the ones git lists, tracked or untracked but not ignored, or every
file outside a git repository. It writes `unclaimed.json` in the output
directory, in checkride's own format, even when it passes:

```json
{ "unclaimed": [ { "path": "tools/gen/package.json", "kind": "ts",
                   "suggest": { "name": "gen", "lang": "ts", "root": "tools/gen" } } ] }
```

`suggest` is the target that would claim the marker, named as discovery
names its targets: after its directory, or `app` at the root, and longer when
a slot, a target, a custom check or another suggestion holds that name. A root `package.json` above
ts targets in their own directories is unclaimed, and because two ts targets
can't nest, the way to quiet it is `unclaimed.ignore: ["package.json"]`. The
same holds for any marker whose suggested target would hold a target of its
pack, such as a root `go.mod` above a `go.work` discovery proposed, and the
message says so in place of suggesting that target. Terraform's targets nest,
so for its markers the message suggests the target, and says to switch
`format`, `lint` and `security` off in each one it would hold, as
`target add` does when it adds one target inside or around another.
Without `targets`, `unclaimed` is **inactive**: absent from `checks`, as an
unselected opt-in slot is, but under `--all` too. Its name stays a valid token,
so `--only unclaimed` or `--include unclaimed` records one skipped entry with
the reason `runs only when checkride.config.json declares targets`. A config
entry that picks a tool for the slot, such as a custom check of the same
name, runs either way.

**With `schemas`, `schema` validates data files against JSON Schemas.** It's
a repo-scope built-in that runs once the config's `schemas` holds a rule, the
defaults layer's where the repo's config has no `schemas` key. Each rule runs
in order, over the files git lists at the repo root, tracked or untracked but
not ignored, or every file outside a git repository, that one of its `files`
globs matches. A file is read by the rule's `format`, or by its own extension
where the rule sets none: `json` is strict, `jsonc` allows comments and
trailing commas, `yaml` is the YAML 1.2 core schema with a duplicate key an
error, and `frontmatter` is the YAML between a file's first line, which must
be `---`, and the next line that is exactly `---`. A schema is draft 2020-12
or draft-07 by its `$schema`, 2020-12 when it names none; `format` keywords
aren't asserted; a `$ref` reaches the schema file itself, by pointer or by an
`$id` it declares, the draft's own meta-schema, and sibling files by relative
path, and is read only where a schema can sit. Under `--changed` it runs every rule over every file.

It writes `schema.json` in the output directory, a named suite's own for a
suite, in checkride's own format, even when it passes:

```json
{ "rules": [ { "schema": "checkride:agent-skill", "files": 3 } ],
  "errors": [ { "file": "skills/pdf/SKILL.md", "rule": 0, "instancePath": "/name",
                "keyword": "pattern", "message": "must match pattern ...", "line": 2 },
              { "file": "skills/docx/SKILL.md", "rule": 0, "instancePath": "",
                "keyword": "required", "message": "must have required property 'description'",
                "param": "description", "line": 2 } ] }
```

`rules` holds each rule, in order, with how many files it matched. Each error
names its `file` from the repo root, the index of its `rule`, the JSON pointer
`instancePath`, a `keyword` and a `message`; `param`, what the keyword names
as at fault, when it names something (the property a `required` or
`dependentRequired` error misses, the one an `additionalProperties` or
`unevaluatedProperties` error found, the name `propertyNames` refused); and
`line`, 1-based, when the parser kept positions, which strict `json` doesn't.
A byte order mark at the head of a file or a schema is dropped. `keyword` is the JSON
Schema keyword the value broke, or one of the slot's own: `parse` for a file
that doesn't parse, `frontmatter` for one with no block, `files` for a rule
that matched no file, reported on the config file at `/schemas/<n>/files`,
`$ref` for a reference to a URL, reported on the schema file, `symlink` for a
matched file whose real path is outside the repository, and
`directory-name` for a skill whose `name` isn't its directory's. More
keywords would be more values, which is additive. It exits 0 with no errors
and 1 otherwise.

**The slot reads no file outside the repository**, whatever a config, a
schema or a symlink names, so a `--static-only` run of an untrusted repo
can't be made to print another file's contents. One rule covers every file it
opens: its real path, symlinks followed, is inside the repository root. A
rule's `schema` that is absolute (`/x`, `C:\x`, `C:/x`, `C:x`, a leading
backslash or a `\\server\share`) or holds a `..` segment is a config error,
exit 2. A schema file, or the target of a relative `$ref`, that resolves
outside fails the check, exit 1, with a reason that names the reference
(`… which resolves outside the repository: a schema is read only from inside it`),
and is never opened; a `file:` URL is a URL, a `$ref` finding. A matched data
file that resolves outside is one `symlink` error on that file, counted among
the rule's files and never read, and a symlink that stays inside is read as
the file it names. A schema file that isn't JSON is reported as
`is not valid JSON`, with the line and column where it stops when the parser
gives one, and none of its text.

Two things fail the check before it reads a file, exit 1, with the cause as
the entry's `reason` and no `schema.json`. One is a schema it can't use:
missing, outside the repository, not JSON, not a valid schema, or of a draft
it doesn't read. The
other is a library it needs and the repo hasn't installed. The package
declares `ajv` (`^8.0.0`), `yaml` (`^2.0.0`) and `jsonc-parser` (`^3.0.0`) as
optional peer dependencies and depends on none: it loads each from
`node_modules` at the repo root, `ajv` for any rule, `yaml` for a `yaml` or
`frontmatter` rule and `jsonc-parser` for a `jsonc` one. A missing one, or
one at another major, gives the reason
``the `schema` slot needs `yaml`, which is not installed in this project: run `pnpm add -D yaml@^2` ``,
with the install command of the repo's package manager, and under
`--static-only` skips the check as any tool that needs the install does, with
the same reason on `doctor --static-only`'s row. Installed or not, the npm
package never loads them under `--static-only`: a library under the repo's
`node_modules` is the repo's code, so the check is skipped with
`static-only: validates with libraries loaded from the repo's node_modules`,
on the run and on `doctor`'s row alike. The standalone binary validates with
its bundled copies, so there a static run checks the rules. A Yarn Plug'n'Play install
writes no `node_modules`, so there the reason names no install command:
``the `schema` slot reads `ajv` from node_modules, which Yarn Plug'n'Play doesn't write: run the standalone checkride binary, which bundles it, or set `nodeLinker: node-modules` in .yarnrc.yml``.
The standalone binary bundles all three and reads no copy from the repo, and
no file the npm package ships imports any of them.

Three schemas ship, `checkride:agent-skill`, `checkride:checkride-config`
and `checkride:checkride-local`. The first holds a skill's frontmatter to a
`name` matching `^[a-z0-9]+(-[a-z0-9]+)*$` of at most 64 characters and a
`description` of 1 to 1024, allows any other property, and adds the
`directory-name` check. The second is the config schema, and the third the
schema of a [local target's](./targets.md#local-targets) file.

Without a `schemas` rule, `schema` is **inactive** exactly as `unclaimed` is
without `targets`: absent from `checks` under every flag, so a repo that
configures none sees the output and the `summary.json` it always has, and
`--only schema` records one skipped entry with the reason
`runs only when checkride.config.json declares schemas`. An empty `schemas`
list is no rule. A custom check named `schema`, a `command` entry with no
`use`, is untouched by the slot in a config with no rule: it resolves and
runs as the custom check it was, `origin: "custom"`, gated by its `detect`.
A config that holds both that check and a `schemas` rule is exit 2,
`checks.schema is a custom check, and schemas switches on the built-in schema check, which takes that name: rename the custom check`,
so neither stands in for the other. `doctor` gives the slot a row either way: `not configured`,
the versions of the libraries a run would load, or the library that's missing
with its install command.

**`checkride target add` declares a target and converts a repo that has
none.** `checkride target add <name> --lang <pack> --root <dir>` adds the
target to `checkride.config.json`, creating the file when it's absent, and
names in its `checks` each non-opt-in tool detection finds under its root.
`--add <a,b>` names the blessed tool for those slots too, and for a ts,
python or terraform target scaffolds its config under the root. In a repo that declares no targets, the
implicit target becomes an explicit one of its pack named `--root-name`
(default `app`), rooted at `.`: the top-level `checks` entries for target-scope slots move into
its `checks`, and `checkride.baseline.json`'s entries move from `<slot>` to
`<name>:<slot>` with their keys unchanged, so the next full run masks exactly
what the last one did. A target of the implicit pack rooted at `.` takes the
implicit one over instead. A root that marks no pack, which resolves as ts
only by default, converts only when it resolves a target-scope check that
runs a tool, through detection, an entry or `packs.ts.checks`, or a
top-level entry picks one; otherwise the new target is declared alone, and
the top-level entries, which can then only switch a slot off or tune it,
stay where they are. Every change is printed; `--dry-run` prints them and writes nothing.
The new config is merged and validated first, so a change that breaks a rule
(a ts target nesting under the converted root, for one) exits 2 having written
nothing, as does a baseline that can't be parsed. So does `target add` typed
inside a local target, whose file can't declare targets, and the error names
the directory to run it from. Beside an included file, it adds the target to
that file.

**`init` in an existing repo proposes the targets its files suggest.** A
directory is an existing repo when its root holds a `package.json` or another
shipped pack's marker, or, holding none, when discovery proposes a project
below it, as in a repo whose languages all live in subdirectories; only a
directory with neither gets a new project scaffolded. `init` reads the repo's
files as `unclaimed` does and proposes a ts target at the root when the root
holds a `package.json`, `pnpm-workspace.yaml` or `tsconfig.json` and runs a ts
tool of its own, as `--discover` reads it, claiming every nested package, and
otherwise one for each top-most `package.json` or `tsconfig.json` directory
below it, listing a root `package.json` in `unclaimed.ignore`. The repo's
implicit target becomes a target of its own only when its root marks a pack
and, for a ts root, runs a ts tool of its own, so `init` never declares a ts
target at `.` that checks nothing. Shell files
outside every other proposed target's root propose one bash target, at the
deepest directory holding them all, named `scripts` when that directory is
the root's `scripts/` and `shell` otherwise. Other names come from each
root's last segment, `.` becoming `app`, and a name that collides takes a
longer one, as `--discover` names them above. When it proposes no more than
one target at the root, of the pack the root marks, that is the mode the repo
already runs in, so nothing changes. Anything more is printed as
a `targets` block and written the way `target add` writes it, unless
`--dry-run`. A config that already declares `targets`, or includes a file that
does, is left alone. So is a local target's file, which can't declare any:
typed in that target's directory, `init` writes the rest of its files and names
the targets it found there that the repo could still declare. The go, rust,
python, terraform and odin targets it proposes follow the rules `--discover`
gives above. `init` runs each default-on catalogue check once to see what
fails, never an opt-in one, a custom check or `unclaimed`, under the config
it would write, the targets it proposes included, `--dry-run` too, or the
repo's own config when it has one, and names each by its check name,
`api:lint` for a target's. A check it disables is written `false` in its own
entry, a target's under that target's `checks`, in a config it writes, or,
in a repo with its own, for a target it declares there, and under
`--baseline` it captures the baseline after the config declares every
target, so each one's keys are grandfathered. A failing check that a repo's
own config runs is left on, and the report names it. A `package.json` that
isn't a JSON object stops `init` and `agent-setup`, with exit 2, before either
writes a file.

**`init --add <slots>` writes a config only for an empty slot.** Each slot it
names gets the blessed tool's config, unless another tool fills that slot, found
by detection or named by the config, or a file configures the blessed tool
already. The report says which it left, as in `not scaffolded: --add lint
(biome fills it already)`. `publish`, or a slot of the publish bundle, becomes
an entry in the config `init` writes; a repo's own config isn't edited, and the
report gives the entries to add to it. A name that scaffolds nothing is exit 2
before anything is written. `target add --add` names the blessed tool in the
target, so there only a file that configures that tool stops a new one.

**`init` adds a `check` script only where it can run.** The script it adds to
a `package.json` is `checkride`. One that's there already is kept, and the
report says so when it doesn't name checkride. Where `mise.toml` pins the only
checkride the repo declares, `init` adds none, and the stanza and the hooks run
`mise exec -- checkride`.

**A new project's name is one its language takes.** `--name @acme/app` reads as
`--scope @acme --name app`, and a scope may leave off its `@`. A name a Go
module's last element or a Rust crate can't have, `vendor` and `fn` among them,
or a TypeScript one that holds any other slash, is exit 2, naming `--name`.

**A bash target's checks run over its files.** An adapter argument that is
exactly `{files}` expands, in a target of a file-list pack (bash), to the files
under the target's root that git lists, tracked or untracked but not ignored,
or every file under it outside a git repository. Its `include` globs keep a
file, by default every `.sh` and `.bash` file and each extensionless file whose
first line is a `bash`, `sh`, `dash` or `ksh` shebang, and its `exclude` globs
drop a file or a whole directory. A symlink that leads out of the git work
tree, or out of the run's own directory where there is none, is dropped too.
Paths are relative to the target's root, one argument each, a
name that opens with `-` as `./-name`, so `argv` names every file the check
read. A target whose list
matches nothing records its checks as skipped with the reason
`no files matched`. A list that would take a check's argv past 200,000 bytes
is a usage error (exit 2), raised before any check runs or any artifact is
written, and the message names the target's `include` and `exclude`.

**`--out <dir>` and `CHECKRIDE_OUT` move a run's artifacts.** The summary, the
raw files and `digest.md` are written to that directory instead of
`<cwd>/.check`, and `output_file` stays relative to it. The flag beats the
variable, an empty variable counts as unset, a relative path resolves against
the working directory, and the flag with no directory is exit 2. `baseline`
takes it for its capture run, `triage` reads from it and passes it to the run it
starts as `CHECKRIDE_OUT`, `qa` reads from it, and `doctor` probes that
directory instead of `.check`. Every line that names an artifact names the
directory the run used: the `report:` and `digest:` lines, the digest's raw
pointers, and the `triage` and `qa` reports. It's written relative to the
working directory when it sits inside it, so `.check/` by default, and absolute
when it sits outside. `{out}` in a check's `args` or `changedArgs`, a custom
check's included, expands to the same directory: `.check` with no flag or
variable, so 0.14's argv holds, and the absolute path when one names it. With
`targets` declared it's always absolute, and a target's check gets its own
`<dir>/<target>` ([above](#checksummaryjson)).

Checkride checks its own output paths before running the first check. The
output directory can be a symlink, or sit below one, while it stays inside the
work tree, so `.check` can link to a directory the repo keeps elsewhere. One
that leads out of the work tree is refused. So is a symlink anywhere below the
output directory, a target or report subdirectory included, and one on the way
to an output directory outside the work tree. In the suite's own directory,
every file with a report's name is checkride's to clear or replace. The
exception is a file git tracks where a symlink leads to that directory: it's
the repo's, and a run that would touch it stops. So does a run that would
write a report inside a nested repository below that directory, or one
whose output link changes destination between checks. In any other directory, and
where a symlink leads into a submodule or git can't list the files, an existing
raw file or digest must match the last summary's `artifacts` entry before
checkride will clear or replace it. An unrelated `summary.json` also stops the
run. A collision is exit 2. Choose a fresh directory if an older run
left files with no inventory. The inventory helps avoid accidental overwrites
in shared directories. Use a private directory for untrusted runs, since
another writer could change files and their inventory together. The inventory
covers captured streams, declared reports, the built-in test runners' JSON
reports and the digest. Tools can also write files of their own. Read `checks`
for the current run's results.

Scratch isn't output. `snippets` and `smoke` generate files that have to
resolve the repo's own modules, so they write under the `.check/` of the
directory they run from, the repo root or a target's root, whatever `--out`
says, and skip when it can't be written. In a linked directory, a check
that would replace a tracked scratch file fails and leaves the file alone.
`smoke` resolves imports from the package under test even when the link
leads to a different package. A run whose directory sits
outside the repo never ratchets and never writes `checkride.baseline.json`,
like a `--config` outside it, while `baseline --out` still writes the file at
the repo root. `gate` strips `CHECKRIDE_OUT` from the check it spawns and reads
`<repo>/.check/`, and the hooks never pass it. Separate `--out` values keep two
runs' artifacts apart; they don't keep the tools apart, since build info, test
caches and `.fallow/` are shared, so concurrent runs that write those belong in
separate worktrees.

**`--suite <name>` and `CHECKRIDE_SUITE` name a suite.** A repo may keep more
than one suite of checks. The default suite is the one every release has run:
`checkride.config.json`, `checkride.baseline.json` and `.check/`. A named
suite is three paths at the repo root, each fixed by its name:

| Suite | Config | Baseline | Output directory |
| --- | --- | --- | --- |
| default | `checkride.config.json` | `checkride.baseline.json` | `.check/` |
| `evals` | `checkride.evals.config.json` | `checkride.evals.baseline.json` | `.check/suites/evals/` |

The flag beats the variable, and an empty variable counts as unset. A name is
a lowercase letter and then lowercase letters, digits and hyphens; any other
name is exit 2, and so are `config` and `baseline`, whose files would read as
the default suite's. A suite with no config file is exit 2, never a fall back
to the default suite: the message names the path it looked for and the suites
the repo does hold, or says it holds none. `--suite` beside `--config`,
`--defaults` or `--discover` is exit 2, on the run and on `doctor`, whether a
flag or a variable names the config or the defaults. `--out` is allowed, and
it wins for the directory. A config error in a suite's config names the file
by its short name, `checkride.<name>.config.json`.

A named suite runs exactly the checks its config declares: each entry that
names an adapter, each custom check, and the `schema` check when its config
holds a `schemas` rule, since the rules are what the suite wrote to be
checked and they need no `checks.schema` entry beside them. Detection fills
no slot, no built-in joins on its own, and `unclaimed` never runs. An entry that tunes a slot and
names no tool is a config error, whatever tools the repo holds, unless
another layer of a target's check names the tool. `extends`, `order`,
`timeout`, `optIn` and `targets` work as they do in the default suite.

A suite's run is the repo's own, so a full one ratchets
`checkride.<name>.baseline.json` under the rules a default run follows, and
never reads or writes another suite's file. A run whose `--out` sits outside
the repo still never ratchets. Its summary carries `suite`, its `Running`
line names the suite, and every line that names an artifact names
`.check/suites/<name>/`. A default run never clears, lists or reads
`.check/suites/`. The built-ins' scratch follows: a suite's `snippets` and
`smoke` write under `.check/suites/<name>/` of the directory they run from,
where the default suite's write under its `.check/`, so neither clears the
other's. Every hint a suite's command prints names a command with
`--suite <name>`, so it never sends its reader to the default suite's files.

Run, `fix`, `doctor`, `baseline`, `baseline --versions`, `baseline diff`,
`recover`, `gate`, `triage` and `qa` take `--suite`, and each reads the
suite's config, baseline and output directory where it reads the default
suite's without it; `recover` and `baseline diff` read the git history of the
suite's own baseline file. `doctor` without it lists the suites it finds on
one `suites` row. `init`, `agent-setup`, `hooks` and `target add` don't take
the flag, which is an unknown option there.

`triage --suite <name>` passes `--suite <name>` to the check it starts, after
the entry command and behind npm's `--`, as `gate --suite` does, so its suite
wins over one the script or the environment names. It exits 2 before starting
anything when that run couldn't be the suite's: `CHECKRIDE_CONFIG` or
`CHECKRIDE_DEFAULTS` is set, or the repo's `check` script passes `--config`,
`--defaults` or `--discover`. Its report, and `qa`'s, name the suite's config
and baseline.

`gate` reads the flag alone. It strips `CHECKRIDE_SUITE` from the check it
spawns, so a bare `gate`, the form every generated hook runs, always gates
the default suite. `gate --suite <name>` passes `--suite <name>` to the
check, reads the `gate` profile of the suite's config and the suite's output
directory, and leaves the edit marker for the default suite's gate to clear.
A name it can't gate, one outside the grammar or one whose suite has no
config, is never a usage error there: the gate blocks with the reason in the
harness's protocol, a `decision: "block"` body and exit 2 under Claude Code
and a `followup_message` and exit 0 under Cursor, as it does for a config it
can't read. Each command a suite's verdict names carries `--suite <name>`,
behind `--` where the package manager is npm.

**`--annotate github` and `CHECKRIDE_ANNOTATE` write a run's findings as
GitHub Actions annotations.** The flag, else the variable (an empty variable
counts as unset; the flag wins), and `github` is the only value: any other is
exit 2, as `invalid --annotate 'gitlab' (expected github)`, naming the flag or
the variable that gave it. Nothing else switches it on, `GITHUB_ACTIONS`
included. The run takes it, beside any other run flag. `fix` and `doctor`
refuse the flag with exit 2, as `fix doesn't take --annotate: only a run has
findings to annotate`, and it is an unknown option to every other command.
None of them reads the variable: one set for a whole CI job is ignored there
without a word, whatever it holds. `gate` strips `CHECKRIDE_ANNOTATE` from
the check it spawns, as it does the consumer variables.

**`--summary github` and `CHECKRIDE_SUMMARY` append a run's verdict to the
GitHub step summary.** The flag, else the variable, as `--annotate` takes
them: an empty variable counts as unset, the flag wins, `github` is the only
value and any other is exit 2 (`invalid --summary 'markdown' (expected
github)`), `fix` and `doctor` refuse the flag with exit 2 (`fix doesn't take
--summary: only a run has a verdict to summarize`), no other command reads
the variable, and `gate` strips `CHECKRIDE_SUMMARY` from the check it spawns.
A run asked for it appends to the file `GITHUB_STEP_SUMMARY` names, once the
summary is written, so a second run in the same step lands its table beneath
the first:

```markdown
### checkride: default suite

**✘ failed**: 1 of 18 check(s) failed in 70.4s

Baseline against `origin/main` (4f2c1e0): 1 key(s) added, 0 removed.

| Check | Status | Time | New findings | Keys added | Keys removed |
| --- | --- | ---: | ---: | ---: | ---: |
| `lint` | ✘ fail | 1.4s | 1 | 1 | 0 |
| `types` | ✔ pass | 0.5s | 0 | 0 | 0 |

Skipped: `security`.
```

The heading names the suite (`suite evals` for a named one), and the verdict
line says `a partial run` for a narrowed one. Each check that ran is one row,
in the summary's order, named as the summary's `name` names it; the checks
that sat out are named on one line beneath. `New findings` is the check's
`new_count`, `0` for a check that passed, and `-` for a red check no baseline
masked. `Keys added` and `Keys removed` count the check's baseline keys
against the base `--changed` resolves: `--base` or `CHECKRIDE_BASE`, then the
config's `changedBase`, then `origin/main`, and never `HEAD`. A base that
can't be read, because it names no commit, git can't be asked, or either copy
of the baseline can't be parsed, drops those two columns, and the base line
says why in their place. With `GITHUB_STEP_SUMMARY` unset, or a file that
can't be appended to, the run warns on stderr and writes nothing. Neither
changes the exit code, the report or `summary.json`.

A run asked for annotations writes these lines to stderr, below the `report:` and
`digest:` lines and every notice beneath them, and above the digest a red
`--digest` run prints, which stays last. Under `--json` they are all of
stderr and stdout is the summary alone. A run with no red check writes none.
Each line is one of three shapes:

```text
::error file=<path>,line=<n>,col=<n>,title=<title>::<message>
::error title=<title>::<message>
::notice title=checkride::<N> more finding(s) not annotated; see <summary path>
```

A red check's lines are drawn from what the report lists beneath its status
line, and never from something the report leaves out:

- **A finding** of a red check whose tool has a parser: each one that can
  fail the check, in the tool's order, where the report lists the first
  five. Where a baseline masked some, the report lists the new findings by
  key, and the lines are those: each finding under a key the baseline
  doesn't hold, and, for a key found more often than it grandfathers, one
  line, on the first finding under it, its message followed by a space and
  `(<M> found, <N> grandfathered)`. `title` is `<check name>: <rule>`, or
  the check's name alone for a finding with no rule, the name as the
  summary's `name` gives it, so `web:lint` for a target's check. The message
  is the first line of the finding's message, or its rule where it has none.
- **A failing test** of a vitest or `go test` run: `title` is
  `<check name>: <test name>`, the name as the tool gives it, a vitest
  project's `|<project>|` prefix included, and the message is the first
  line of its error, or `failed`. It carries `file`, with no `line`, only
  where the test's name gives a path, which a `go test` name never does.
- **Any other red check** is one line with no `file`, titled with the
  check's name: one with no parser or no finding its parser reads, and one
  whose reason is the whole of why it failed, a timeout, a tool that
  couldn't start, a refusal, or a run a baseline couldn't mask because it
  stopped short and that lists no new finding, whatever its partial output
  holds. A `go test` run alone
  lists its failing tests beneath such a reason, and is annotated with
  them. The message is the reason the run prints beneath its status line
  when it has one, else the first line of the excerpt it prints there, else
  `failed; see <file>`.
- **`file`** is present only for a regular file on disk whose real path
  sits inside the git work tree, and is relative to the work tree's top
  level, with forward slashes, whichever target the check ran in and
  whichever directory of the work tree, or symlink to one, the run started
  from. Outside a git repository the run's directory stands in for the top
  level. A finding about anything else, a package name, a directory, a file
  outside the work tree, is written without `file`, `line` or `col`.
- **`line`** is present beside `file` when the finding's line is 1 or more,
  and **`col`** beside `line` when its column is 1 or more.
- **At most ten `::error` lines** a run, taken in the order `summary.json`
  lists its checks, then the one `::notice` when there were more, counting
  them and naming the run's summary file as its report does.
- **Escaping** is GitHub's: `%`, carriage return and line feed become `%25`,
  `%0D` and `%0A` in a message, and in a `file` or `title` value `:` and `,`
  become `%3A` and `%2C` as well. Escape sequences and control characters
  are removed first, each value is one line, and a title or a message is cut
  at 200 characters, ending in `…`.

Nothing else about the run changes: its exit code, `summary.json`,
`digest.md` and every other line it prints are those of a run without it.
More formats would be more values, which is additive; changing a line's shape
is a breaking change.

**A capture runs only the checks whose findings it can key.** `checkride
baseline` skips each check whose adapter no parser the baseline keys with
reads, a test runner's, a built-in's, and a type checker's other than tsc's
among them, with
`baseline: <adapter>'s output adds no key` as its summary entry's reason,
since its output could add nothing to the file, and its summary records
`run.partial: true`. `--only` and `--skip` select
the checks a capture runs as they select a run's, an unknown token or an empty
list being exit 2, and the capture then rewrites only the entries of the
checks it recorded: every check they leave out keeps its keys, its counts and
its `captured_with` record as the file holds them when the capture writes, byte
for byte, and a capture that records no check, because none it selected is one the baseline
keys or none ran to a verdict, writes nothing and says so. A file that can't be parsed
stops a narrowed capture with exit 2 before anything runs, since the checks it
leaves out couldn't keep their keys; a capture of every check replaces such a
file whole, as it always did. `baseline --versions` takes `--only` and
`--skip` too, and names only the checks they select.

**`baseline diff` says what the working tree grandfathers, and writes
nothing.** `checkride baseline diff [<ref>] [--json]` reads `<ref>`'s committed
`checkride.baseline.json` through git (default `HEAD`), compares it with the
working-tree file, and prints the keys added and removed per check. A file
missing on either side reads as empty, so a ref from before the baseline
existed reports every current key as added. `--json` prints one object:

```json
{
  "ref": "origin/main",
  "sha": "4f2c1e0b9d8a7c6b5a4f3e2d1c0b9a8f7e6d5c4b",
  "added": { "lint": ["src/a.ts:eslint(no-unused-vars):Variable 'x' is declared but never used."] },
  "removed": { "struct": ["src/b.ts:no-class:no classes"] },
  "added_count": 1,
  "removed_count": 1,
  "recounted": { "lint": { "src/c.ts:errcheck:Error return value of `x.Close` is not checked": { "from": 1, "to": 2 } } },
  "recounted_count": 1
}
```

`ref` is the ref as given, `sha` the full sha it resolved to, and `added` and
`removed` map each check that changed to its sorted keys, leaving out checks
that didn't. `recounted` maps each check to the keys both copies hold whose
count changed, each to `{ "from": n, "to": n }`, the findings it grandfathers
at `ref` and in the working tree, `null` for a check captured before counts,
and `recounted_count` counts them. Fields are added, never renamed or removed. It exits 0 whenever
it ran, keys added or not, because the diff is evidence rather than a verdict,
and 2 when the ref names no commit, git is missing, or either copy can't be
parsed (a file from a newer checkride included).

`--fail-on-added` makes the diff a guard. It exits 1, never 2, when the
working tree grandfathers more than `<ref>`: a key `<ref>`'s copy lacks, or a
key both hold whose count grew. A count grows when it rises, or when a number
becomes `null`; a `from` of `null` already grandfathered any number, so nothing
grows from it, and a count that falls is no growth. Removals alone exit 0, and
a `<ref>` that holds no baseline file reads as empty, so any key fails the
guard. The flag has no override. It prints the same report or `--json` object, and
says on stderr why it failed. A grown baseline is sometimes honest (adopting
checkride, a new target over old code, a tool that reports more), so the
recipe in [`ci.md`](./ci.md#guard-the-baseline) runs it as its own job outside
the required set, where a code owner of the baseline file can merge over it.
`baseline` rejects a stray argument, so a misplaced `diff` never rewrites the
file.

`baseline diff` walks every file the baseline is spread over, and the object
it prints keeps its eight fields.

- It loads the config as a run does: the config above the directory it's
  typed in, a suite's with `--suite`, and the file `--config` or
  `CHECKRIDE_CONFIG` names, which it takes as a run does. A named file that
  is missing is exit 2, and so is one beside `--suite`.
- The working tree is read as a run reads it: the root file and each
  [local target's](#checkridebaselinejson), as one baseline.
- `<ref>` is read for the root file and for the file at each target's root
  that the config `<ref>` committed declares, or that the working tree's
  config does, read as one baseline the same way. So a file only `<ref>`'s
  config declares is read, and its keys read as removed. A config that
  `--config` or `CHECKRIDE_CONFIG` names stands for both sides.
- Keys are compared by check and key across the files, so a key that moved
  from one file to another is no change, and `--fail-on-added` exits 1 on a
  key added to any of them.
- A config that can't be read is no error. When it is the working tree's,
  stderr says `baseline diff: can't read the config (<why>), so it compares
  checkride.baseline.json alone`, and both sides are read for the root file
  alone. When it is `<ref>`'s, stderr says so and `<ref>` is read for the
  files the working tree's config declares.
- A file on either side that can't be parsed is exit 2 naming it, as the
  root file is.

The step summary's two key columns count the same files against its base.

**`baseline --versions` records the copy each check ran, and adds no key.**
A tool upgrade holds a check back from the ratchet when it ran another copy
than `captured_with` records, and a capture would grandfather whatever is new
in the run along with the churn. `checkride baseline --versions` runs the
checks as a capture does, masking nothing, then changes a check's entry only
when all three hold: the check ran to a verdict on its own findings; every
key it reported is already in its entry, found no more often than its count
allows; and its tool resolved through a pin
source other than `path`, the repo's own pin, as did the toolchain it ran on
where it records one (the `go` the repo's `mise.toml` pins, or its Nix
shell's, not one from a machine's `PATH` or a user's own mise config), so CI
runs the same copy. A prefix pin, such as mise's `"0.11"`, resolves per
machine among the releases installed, so pin a release exactly where CI and
the machine that runs this have to agree. Such a
check's `captured_with` record becomes the copy that ran, and the keys that
copy no longer reports are pruned, and each count lowered to what it found. Every other check keeps its entry and
record byte for byte. stderr names each check it re-recorded, with both
copies and how many keys it pruned, and each it left, with why: it didn't
run, it reached no verdict, it reported new keys, or it ran an unpinned tool
or toolchain.
The file is written only when a check was re-recorded. It never adds a key
and never changes a verdict, since a key a check doesn't report can't fail
it, which is why an agent may run it; plain `baseline` stays a human's call.
It takes `--config` and `--out` as `baseline` does, and exits 0 whenever it
ran, and 2 when there's no `checkride.baseline.json`, the file can't be
parsed, `--config` names a file outside the repo, which could run fewer checks
and prune keys the repo's run still reports, or it's given a stray argument.

**`recover` rebuilds the baseline from git history and never mutates git
state.** `checkride recover` takes `--pick <n|sha|union>`, `--exact`,
`--dry-run`, `--depth <n>`, and `--json`. Without `--pick` it is a reader: a
Markdown listing of candidate states reconstructed from the baseline file's
recent commits, both sides of a merge among them, on stdout, exit 0
(`--json` for the machine shape). With
`--pick` it writes `checkride.baseline.json` atomically — the union of the
candidate and the current file by default (nothing removed; the ratchet prunes
stale resurrections on the next full green run), the snapshot verbatim under
`--exact` — as an ordinary working-tree edit: no `git checkout`, no index
writes, nothing committed on your behalf. Exit codes are 0 (listed or applied)
and 2 (usage or environment error — git missing, not a repository, unknown
pick); never 1, because nothing here is a check failure. `--pick` takes
`union`, a listing number of up to three digits, or a sha prefix of four
characters or more, which may be digits alone. Before writing, `--exact`
refuses a baseline file with uncommitted changes, including an ignored or
untracked file. For a symlink, git must report both the link and the file
it names clean.

`recover` rebuilds every file the baseline is spread over, together.

- It loads the config as `baseline diff` does: the config above the
  directory it's typed in, a suite's with `--suite`, and the file `--config`
  or `CHECKRIDE_CONFIG` names, missing or beside `--suite` being exit 2.
- A commit that touched any of the baseline's files is walked, and read as
  the one baseline a run would have masked with: the root file and the file
  at each target's root that the commit's own config or the working tree's
  declares. A commit with a file that can't be parsed is skipped, and
  counted, as it always was.
- The candidates, their numbers and `--pick` are one list for the whole
  baseline. An apply writes each key to the file that owns its check, and
  only the files that change, so restoring `web`'s keys leaves every other
  file byte-identical. It writes over a file that can't be parsed, which no
  other writer does, since that is the damage it repairs.
- The listing has a `- file:` line for each file, and the `--json` listing
  and apply result gain `files` when the baseline is more than one file: the
  files with their state and keys, and the files written. stderr's `recover:
  wrote` line names the files written.
- A config that can't be read is no error, since the merge that dropped
  baseline entries may have mangled it too: stderr says `recover: can't read
  the config (<why>), so it recovers checkride.baseline.json alone`, and the
  root file is recovered as in a repo with no target below its root.

Setup checks the paths it will write, including parent directories, during
both a dry run and a real run. It follows a symlink that stays inside the work
tree: the file the link names is written, and the link stays. It refuses one
that leads out of the work tree, into its `.git` or to nothing, and one that
would make two of the files it writes the same file. `--force` authorizes none
of these. This applies to `init`, `agent-setup`, hooks and target edits.
`init` and `agent-setup` check instructions, the package manifest and the
selected hooks and skills together, including files that need no update.

**`hooks` manages hooks and touches nothing else.** `checkride hooks add [a,b]`
and `checkride hooks remove <a,b>` write or tear out the harness config entries
and generated scripts for the named hooks, taking `--harness <a,b>` and
`--dry-run`. They never read or write AGENTS.md — so no state of that file can
block them, and no run of them can change it. `add` defaults to every hook,
the gate included, which makes a bare `hooks add` the one-command opt-in;
`remove` requires an explicit list, because a bare command that tore out the gate
would be the silent un-gating this tool exists to prevent. Both are idempotent.

**`protect` answers a harness's edit-guard hook, and never fails one.**
`checkride protect --harness cursor` reads a hook payload as JSON on stdin and
decides whether the call writes to `checkride.baseline.json`, a named suite's
`checkride.<name>.baseline.json`, or `.check/` and anything under it. A
baseline file is guarded by its name at any depth inside the project, since
a [local target](#checkridebaselinejson) keeps its own at its root,
`web/checkride.baseline.json`, and the guard reads no config to learn which
directories those are. The same name outside the project is not guarded. A
symlink hides neither a baseline nor `.check`: a write is judged by the path it
names, and by what that path becomes as each symlink on it is followed. A
baseline at the project's root is also guarded by the name of the file it leads
to, wherever that is. The file a local target's linked baseline leads to, and
the files in a folder a linked `.check` leads to, are guarded only through the
link. A guarded write is denied in Cursor's protocol: one JSON object on stdout,
`{"permission":"deny","user_message":"…","agent_message":"…"}`, and exit 0,
since Cursor reads a non-zero hook as a broken one. Anything else is allowed:
no output, exit 0. So is a payload that is empty, not JSON, or of a shape it
doesn't know, because a guard that can't read its input must not become a repo
where nothing can be edited. Reads are never denied. `cursor` is the only
harness it answers, and the default; any other `--harness` is exit 2, naming
that one. A fault of the command's own, one that isn't about the payload, is
never an allow: it is one line on stderr, nothing on stdout, and exit 1, as a
script that crashed gives. It decides as the generated
`.cursor/hooks/checkride-protect.cjs` does: the decision is written twice,
and one table of payloads, tested against both, holds each to the other's
exit code and output. A hook invokes it; it isn't a command a person runs.

**What a hook *is* belongs to the harness, not to checkride.** The three hook
names are promised; whether one lands as a config entry, a permission rule, or a
generated script is checkride's to choose per harness, and may change. Under
Claude Code, `protect` is `permissions.deny` rules and `dirty` is an inline
command, so only the gate needs a script. Under Cursor,
`protect` is the generated script in a repo whose entry command is a
package-manager script, and a hook that calls `checkride protect`, with no
script, where the entry is `mise exec -- checkride` or `checkride` from
`PATH`; a re-run moves a repo whose entry command changed from one to the
other, deleting the script it no longer runs. That hook never fails bare:
where the command isn't there to run, or exits non-zero, it allows the call
with `{"permission":"allow","user_message":"…","agent_message":"…"}` saying
the guard didn't run, repeats that on stderr, and exits 0. An entry is
checkride's by what it invokes: any hook command that runs `checkride
protect`, under any wrapper and with any flags, is refreshed in place and
removed with the hook. What is promised
about the deny rules is the part a consumer builds on: checkride **appends** its
own and removes only those, so rules you add beside them survive every refresh.
Where a baseline at the project's root is a symlink to a file inside the
project whose name isn't a baseline's, one more rule names that file from the
root, as `Edit(/config/quality.json)`. Setup records the extra rules it adds
in `.claude/checkride-protect.json`. `hooks remove protect` removes the record
and only the extra rules it lists for files the links still name. A rule
already present before setup, one without a record and one for a file the
link no longer names are yours to delete.

Where `.check` links to a directory in the repo, the `dirty` hook leaves
tracked markers, git metadata and nested repositories alone. The gate checks
ownership before it reads or clears a linked directory's marker. If the gate
can't verify ownership or the hook lacks permission to create a missing
marker, `gate --if-dirty` blocks the turn.

**checkride owns the AGENTS.md stanza, and only the stanza.** Everything outside
the `checkride:begin`/`checkride:end` markers is yours and is never rewritten;
the marked region is checkride's and is refreshed in place. The begin marker
carries a hash of the body checkride generated, so the two stay distinguishable:
a run whose stanza no longer matches its hash refuses rather than overwrite it,
exits 2, and writes nothing at all, so a refused run leaves the repo as it found
it. `--force` overrides, on both `init` and `agent-setup`. Silently discarding a
repo's own additions is the failure this prevents; the exit code and the "writes
nothing" rule are the promise.

A stanza written before the hash existed is checked against the wordings
checkride actually released: one that matches is its own output and refreshes
normally, and only one that matches nothing is treated as edited. The guard is
for repos that customized their stanza, not for every repo that upgraded.

**Your CLAUDE.md gains one line, `@AGENTS.md`, and nothing else.** Claude
Code reads AGENTS.md on its own only while a repo has no CLAUDE.md, so once
one exists the stanza reaches Claude Code only through that import. `init`
and `agent-setup` write a CLAUDE.md that imports AGENTS.md when there is
none. They leave a CLAUDE.md alone when it already imports AGENTS.md (outside
code) or carries the stanza itself, and when it is a symlink: one to AGENTS.md
already loads it, and one to anywhere else may not be the repo's file. Where
AGENTS.md is a symlink to CLAUDE.md the two are one file, so it gets the stanza
and needs no import. They
replace one that is exactly the pointer an earlier release wrote, which only
linked to AGENTS.md. Any other CLAUDE.md keeps its text, and the import goes
on a line of its own at the end, in the file's own line endings, in place of
any blank space it ended with. A
second run writes nothing, and a run the stanza guard refuses leaves CLAUDE.md
as it found it. `doctor` reports an `unchecked ts configs` row, which fails
nothing, when a ts target's `types` or `test` found no tool while configs for
it sit in the packages below, and the stanza `init` and `agent-setup` write
names them under `Not covered`. `doctor` reports an `agent instructions` row when a CLAUDE
file keeps the stanza from loading.

**`gate` is the one command outside the 0/1/2 split**, because it answers a
harness's hook protocol rather than checkride's own. Under `--harness claude` it
exits 2 while the pipeline is red (Claude Code blocks on 2 and ignores 1) and 0
when green. Under `--harness cursor` it **always exits 0** and carries the
verdict as `{"followup_message": …}` on stdout, because Cursor reads a non-zero
stop hook as a broken hook and lets the turn end.

If a wrapper returns 0 but this run's summary reports a failure or no
executed check, the gate blocks the turn. A check script that writes no
fresh summary still supplies its verdict through its own exit status.

**A launch that never happened is not a red.** A package manager can refuse to
start the check script and exit non-zero for it — pnpm answers an `engines.node`
mismatch with `ERR_PNPM_UNSUPPORTED_ENGINE` and exit 1, exactly as a failing test
does. A `check` script whose own shell finds no `checkride` to run, in a repo
that never installed one, fails the same way (`sh: checkride: command not
found`, a line of its own); the same line a recursive run prefixes with one of
its packages is not read as one, since another package's checks may have run.
`gate` reports either as **could not run**, naming the cause, and `triage`
reports it as `could-not-start` where the package manager exits 1, as pnpm does
for both. npm, yarn and bun exit 127 for the second, which `triage` reports as
off-contract, as it reports every exit outside checkride's 0/1/2. The promise is
what the two verdicts mean: a red says the check failed, and `.check/` describes
this run when the run wrote its summary; a could-not-run
says **nothing ran and no artifact was written**, so no `.check/` file describes
this turn and no code change will clear it.

**A could-not-run blocks only when blocking could lead to a fix.** Since 0.11.0
the verdict splits by who can clear it. A refusal the *repo* can fix — no `check`
script, no package.json, a config the gate can't read — blocks exactly as a red
does, on every turn until it's fixed, because the agent holding the edit tools
can fix it, and could also make one to get past a red gate. A refusal only the *environment* can fix — an
`engines` pin the hook's Node fails, a pnpm the repo's `packageManager` pin
doesn't name, a package manager corepack will not verify, a checkride that was
never installed, whose verdict names the install — **stands down**: `gate` exits 0 with no
`decision`, and says so. Two things are promised about that path and neither may
be weakened: it is never silent (Claude Code gets a `systemMessage`, Cursor a
single `followup_message`, both stating that nothing was verified — and both get
stderr as well), and it is never reported as green (`ran: true, green: false`).
Cursor's copy is rationed to one per conversation because that field submits a
new turn; the generated hook script exports `CHECKRIDE_GATE_RETRY` (`0` or `1`)
from the stop payload to say whether the one message has been spent, and
checkride sends it only on an explicit `0`. A hook script that exports neither
value gets stderr alone, which is what keeps an unrefreshed repo from looping.
Blocking on a cause the turn cannot reach does
not produce a fix; it re-asks the same agent every turn until someone removes the
gate, which is a worse outcome than a loud stand-down.

**The generated stop-hook scripts bound every cause that keeps checkride from
answering.** Claude Code's Stop payload carries `stop_hook_active` and Cursor's a
`loop_count`. The generated gate reads whichever its harness sends, and on the
second consecutive could-not-run it stands down rather than blocking again —
including for causes this document does not enumerate. A **red** pipeline is
never bounded this way: that loop is the gate working. Neither is a refusal the
repo can fix, which checkride does answer with.

**`gate.preflight` is the supported seam for wrapping the gate.** checkride owns
the generated hook scripts and overwrites them on every refresh, so a repo with
something to say before the gate needs somewhere that survives one. A
`"preflight"` under `gate` in checkride.config.json names a repo-relative script
the generated gate runs, from the repo root, *before* checkride is started —
which is what lets it answer for a repo where checkride itself cannot start.
The script must be a regular file under that root. Absolute paths, `..`
segments and symlinks are refused. A hook installed in a local target
inherits its owning config's preflight. It runs that script from the
owning root and returns to the target for the gate.

What is promised is the exit-code reading, which is the gate's own: **0** runs
the gate, **2** blocks the turn, and any other status stands the gate down. Both
non-zero branches use the script's output as the message and never start
checkride. A configured path that does not exist **blocks**, so a typo cannot
silently disarm the gate. Because the path is re-read from config on every
`hooks add`/`agent-setup`, a bare refresh restores the wiring rather than
clobbering it — that is the whole reason this is a config key and not a flag. A
preflight narrows nothing, so it never puts narrowing words on a verdict.

**A gate profile narrows the gate, and the gate says so.** `checkride.config.json`
may carry a `gate` key (`only`, `skip`, `changed`) that applies to the stop-gate
run and nothing else; its flags are appended after the check script's own, so the
profile wins. A profile token no check answers to, or a config the gate can't
read, a malformed `gate` included, blocks the turn with a "could not run"
verdict naming the mistake, before anything spawns, rather than exiting 2,
which Cursor would read as a broken hook. The promise is the disclosure: while a profile is active, every
verdict the gate emits names the narrowing in its parenthetical — `only types,
lint`, `without test`, `affected-only` — so a narrowed green can never read as a
full green. That would be the vacuous pass this contract exists to prevent, so
the disclosure is part of the feature rather than a nicety. A profile that
narrows nothing (`"gate": {}`) is treated as no profile, and the verdict says
nothing.

**checkride aligns the check run to the repo's Node pin.** When the repo names an
exact interpreter (`.nvmrc` or `.node-version`), the running Node does not
satisfy it, and a matching one is installed under a known version-manager layout,
`gate` prepends that interpreter's `bin` to the check run's `PATH` and says so on
stderr. Agent harnesses run hooks in a non-login shell, so a hook otherwise gets
the machine's default Node rather than the contributor's. `engines.node` is a
*range* and never selects an interpreter — it is read only to explain a failure.
`CHECKRIDE_NODE_BIN` is promised: a directory to prepend verbatim, or `off` to
disable alignment. Nothing is ever downloaded and no version manager is invoked.

`gate` also writes its verdict to **stdout as a single-line JSON hook body**, in
the calling harness's schema, and that is where a *user-visible* report lives —
`systemMessage` under `--harness claude` (both green and red), the
`followup_message` under `--harness cursor` (red only, because that field
submits a turn). The exit code above is unchanged and remains the promise; the
body is additive, and a hook script that ignores stdout still gates correctly on
the code alone.

**A red verdict carries what failed, and names only what this run wrote.** The
gate always runs the check with `--digest`. When this run wrote a summary and a
digest, the agent's half of the body, `reason` under `--harness claude` and
`followup_message` under `--harness cursor`, carries the digest's text, held to
its 8,000-byte budget, below the instruction, which names `.check/digest.md` as
its copy, so the agent reads what failed without opening a file. A digest file
with no text counts as none. `systemMessage` stays the one-line verdict, and
the stderr line doesn't repeat the digest, which the check's own output above it
already printed. A red whose run wrote no digest points at `.check/summary.json`.
One whose run wrote no summary either, as a `check` script that fails before
checkride runs leaves it, points the agent at no `.check/` file, since each one
there is an earlier run's: it says the run wrote no summary, and to run the
check to see why. A file is this run's when its mtime is no more than a second
before the gate started, the slack a coarse filesystem clock needs.

One exception is promised alongside it: under `--harness claude`, `gate` reports
`ran: false` and exits 0 without running the pipeline when Cursor is executing
the repo's Claude Code hooks *and* a native Cursor gate is registered — Cursor
runs every matching hook source, and two gates for one turn is two pipelines in
one `.check/`. See [Cursor](./cursor.md#cursor-also-runs-your-claude-code-hooks).

`triage` and `qa` render a Markdown report on stdout and exit 0 whenever a
report was produced — the verdict is in the report, not the process status, so a
red repo never looks like a broken reader.

**Selection takes tokens, and is validated.** `--only`, `--skip` and
`--include`, and a gate profile's `gate.only` and `gate.skip`, name checks with
tokens:

| Token | Selects |
| --- | --- |
| `lint`, a slot | That slot in every target whose pack fills it, or the one check of that name in a repo with no targets. |
| `links`, a repo-scope slot | The repo-scope check. |
| `licenses`, a custom check | That custom check. |
| `api`, a target | Every check of that target a full run would run. |
| `api:lint` | One check. |

Naming a slot opts it in, so `--only format` runs `format` even though it's
opt-in. A target token names no slot, so `--only api` leaves `api`'s opt-in
slots out unless `--all` or an `--include` token lets them in. `--skip`
narrows `--only`, so `--only api --skip api:test` runs every check of `api`
but its tests, and a check both lists name sits out. A token that
selects no check is a **usage error (exit 2)**, not a silently empty selection,
and so is an empty list: the error names the bad token and every valid one. A
typo like `--only lints` must never quietly disable the gate. The gate checks
its profile's tokens before it spawns anything, so a bad one is a **could not
run** that names `gate.only` or `gate.skip` and the valid tokens. It blocks,
because the repo can fix it, and under `--harness cursor` it still exits 0. In
a repo without `targets`, no check has a target, so a target name or
`<target>:<slot>` is an unknown token there.

**A config's targets and packs are validated before anything runs.**
`checkride.config.json` takes `targets` (named targets, each a `lang` pack and
a `root` directory), `packs` (slot config for every target of one pack),
`requirePins` and `unclaimed` beside the keys it already took. A config that
breaks one of these rules exits 2 with `invalid checkride.config.json: <reason>`,
or the `--config` or `--defaults` path in place of the file name, naming the
target, pack or entry at fault, before any check runs or any artifact is
written:

- A target name is a lowercase letter and up to 31 more lowercase letters,
  digits and hyphens. It's never a slot's name, `schema` and `unclaimed`
  included, nor any custom check's, at the top level or in a target's or a
  pack's `checks`, so a selection token means one thing. Nor is it
  `doc-snippets`, the directory the `snippets` check keeps its scratch in,
  nor `suites`, the directory named suites write under. A top-level custom
  check never takes the name of a target's own check, `web:lint` say, for the
  same reason.
- A root is an existing directory inside the repository, given relative to
  the repo root, never absolute, through `..`, or by a link that leads out of
  the git work tree.
  Two targets of one pack never share their roots, and never nest them, apart
  from terraform's, whose root modules nest, and odin's, whose packages do;
  targets of different packs may do either.
- `include` and `exclude` belong only to a pack that checks a list of files
  (bash).
- Once targets are declared, by the config or a file it includes, a top-level
  entry for a target-scope slot is `false` or sets only `optIn`, `timeout`, `order` and `note`. An entry that
  picks a tool belongs under `packs.<pack>.checks` or a target's own `checks`,
  and the message names both.
- A preset that `extends` names never declares targets, and `targets` is never
  empty. A preset's top-level entry that picks a target-scope slot's tool,
  by an adapter's name or `{ use }`, lands in `packs.<pack>.checks` of the
  pack that has that adapter wherever it can't apply at the top level: when
  the repo declares targets, or when the pack its root marks has no such
  adapter. It reaches that pack's checks alone, below the preset's own pack
  block, so a fleet preset's `"lint": "oxlint"` neither breaks the rule above
  in a repo with targets nor switches a Go root's linter off. What a later
  file, a preset or the repo's own config, says of that slot at its top level
  still reaches the pick: `false` drops the check, and `timeout`, `order` or
  `optIn` tunes it. A pick the root's pack can run stays at the top level and
  deep-merges with the repo's own entry as before, and the repo's own entries
  keep the rule above.
- A `packs` key names a pack, and every adapter a `packs` block or a target
  names belongs to that pack. A repo-scope slot is configured only at the top
  level.
- `schemas` is an array of rules, and each rule's `schema` names a bundled
  `checkride:<id>` schema or a path relative to the repo root: never a URL,
  because a check never fetches, and never an absolute path, in POSIX or
  Windows spelling, or one with a `..` segment, because a schema is read only
  from inside the repository. A bundled id is one of the
  three that ship. A rule's `files` is an array of globs and its `format`, when
  set, one of `json`, `jsonc`, `yaml` and `frontmatter`; with none set, each
  glob's extension has to name one (`.json`, `.jsonc`, `.yaml`, `.yml`, `.md`
  or `.mdx`).
- `skipExitCode` sits only on a `{ command }` entry, and a repo's config never
  sets `static`, which only a defaults file may.
- A `timeout` is a number of seconds, 0 or more. An entry's `use` and
  `command` are strings, the `command` not an empty one, and its `args`,
  `changedArgs`, `fixArgs` and `detect` lists of strings. `checks` is an
  object, `requirePins` a boolean and every `note` a string.
- A defaults file declares no `targets`, and nor does anything it `extends`.
- `gate` holds only `only` and `skip`, each a list of check names, `changed`,
  a boolean, `preflight`, a path, and `note`.

**A local target keeps the rest of itself in the file at its root.** A target
entry that says `"local": true` holds `root`, `local` and `note`, and
`<root>/checkride.config.json` holds the target's `lang`, `checks`, `include`,
`exclude`, `timeout` and `extends`, with `note` and `$schema`. The run reads
the two as one target, held to every rule above: its checks are named, placed
and reported as any target's are, and the file's `checks` rank where a
target's own do, above `packs.<pack>.checks` and the top level. `timeout` is
the default for the target's checks, over the config's `timeout` and under a
check's own. Under a named suite the file is
`<root>/checkride.<suite>.config.json`. Each of these exits 2 with
`invalid checkride.config.json: <reason>`, before any check runs:

- A key the entry sets beside `"local": true`, other than `root` and `note`.
  The reason names the entry and the file the key belongs in:
  `targets.web sets lang beside local: true, and a local target's entry holds only root, local, note: move lang to web/checkride.config.json`.
- A local file that sets `targets`, `packs`, `schemas`, `unclaimed`, `gate`,
  `changedBase` or `requirePins`, which belong to the whole repo. The reason
  opens with the file: `web/checkride.config.json sets schemas, …`.
- A local file that is missing, or that isn't a JSON object.
- Two local targets at one root, naming both, and a local target at `.`, the
  directory of the file that declares it.
- A rule above that the composed target breaks, a `lang` that is no pack or
  an adapter of another pack. The reason ends by naming the file, as
  `(in web/checkride.config.json)`.
- A local file, or a preset path its `extends` chain names, that resolves
  outside the repository, links followed. Neither is read.

A preset the local file extends hands over only the keys a local file may
hold. Each other top-level key, and each `checks` entry for a repo-scope slot,
is dropped with a warning on stderr that names the preset and the local file,
and a tool pick that only another pack's adapter answers is left out without
one. A preset that declares `targets` is still exit 2. A key of the local
file's own that nothing reads warns as a config's does.

A config named by `--config` or `CHECKRIDE_CONFIG` may declare local targets,
read at `<cwd>/<root>/checkride.config.json`, and so may a config handed to
`runChecks`: all three compose the same way.
[`targets.contract.test.ts`](../test/contract/targets.contract.test.ts) holds
each of these.

**A config includes the files that declare more targets.** `include` is an
array of directories, each relative to the file that lists it, and
`<dir>/checkride.config.json` then declares targets whose roots are relative
to itself. An included file holds `targets`, `include`, `note` and `$schema`,
and may include others. Under a named suite it is
`<dir>/checkride.<suite>.config.json`. Every file's targets join one flat
set, in file order, the config's own first: a target's name, its
`<target>:<slot>` checks, its summary entry and its `.check/<target>/`
directory are what they would be had the root config declared it with the
joined root, and it is held to every rule above. Each of these exits 2 with
`invalid checkride.config.json: <reason>`, before any check runs:

- A name two files declare:
  `target 'api' is declared twice, in checkride.config.json and in services/checkride.config.json: …`.
- A file that includes one already on the way to it:
  `circular include: checkride.config.json -> services/checkride.config.json -> …`.
  A file two lists reach declares its targets twice, and is refused as the
  first of these.
- A key an included file can't hold, the reason opening with the file:
  `services/checkride.config.json sets checks, which an included file can't hold: …`.
- An included file that is missing, isn't a JSON object, declares no targets
  and includes nothing, or resolves outside the repository, links followed.
  Files that declare no target between them are refused too.
- An `include` that isn't an array of directories, or an entry or a root
  that is absolute or passes through `..`.
- `include` in a config named by `--config` or `CHECKRIDE_CONFIG`, and in a
  preset that `extends` names. A defaults file can't hold the key either.
- A rule above that an included target breaks, with the reason ending in
  `(in services/checkride.config.json)`. A local target at the directory of
  the included file that declares it is one of them.

Once a config includes a file, each entry of `doctor --json`'s `targets`
carries `file`, the config file that declares the target, relative to the
repo root, and the table gains it as a fourth column. A config that includes
nothing reports its targets as before.

**A command typed inside a target runs from the repo's root.** A run, `fix`,
`doctor`, `baseline`, `baseline --versions`, `baseline diff`, `recover`,
`gate`, `triage` and `qa` each look above the directory they are typed in for
the config that claims it, and `triage` and `qa` look above the path they are
given. A config claims every directory inside one of its local targets, and
the directory of each file it includes. The search covers the
directories above, up to the git top level and no further, and the highest
config that claims the directory wins. It never crosses a config that isn't
part of the one it finds: a config file between the two that is neither a
local target's file nor an included file keeps its directories. With no git
work tree there is no search, and none when `--config` or `CHECKRIDE_CONFIG`
names the config; a named suite is searched for by its own file name. A
directory nothing claims, one inside a target declared whole among them, is
read as it always was.

The command then runs with the found config's directory as the repo root,
so its artifacts, its baseline and every path it reports are the root's, and
writes one line to stderr:

```text
checkride: found ../checkride.config.json, which claims this directory: running as --only web, from /work/shop
```

The path is the config's, relative to the directory the search began from, and
the last is the root. A path a flag names, `--out` or `--defaults`, is still
read against the directory the command was typed in.

- A run is narrowed to the targets the directory holds: every target rooted
  at the directory or below it, else the local target the directory is
  inside; beside an included file, every target that file and the files it
  includes declare. It runs as `--only <those targets>` does from the root,
  and writes the same entries. A run's own `--only` is read inside them: a
  target of the directory and a `<target>:<check>` of one stand, a slot or a
  custom check's name becomes that check in each of the directory's targets
  that has it, and a token that selects nothing there exits 2. The line
  reads `running as --only <tokens>`.
- Every other command named above acts on the whole repo, and the line reads
  `running doctor for the whole repo`, with `fix`, `baseline`,
  `baseline diff`, `recover`, `triage`, `qa` or `the gate` in `doctor`'s
  place. `gate --if-dirty` runs when an edit is marked at the root or in the
  directory it was typed in, where hooks installed there mark theirs.
- `agent-setup`, and `init` in a directory that holds a config, make the same
  search, and still write their files in the directory they're typed in. The
  checks they read are the ones a run there runs, from the config found: the
  stanza lists them, `init` probes no other, and `init --baseline` captures
  them as `baseline --only <the directory's targets>` does from the root. The
  line reads `reading the checks of <targets>`. Where there's no config,
  `init` searches for none and sets up a project of its own.
- `hooks` makes the search too, and prints no line. It writes where it's
  typed. The hooks it writes, and the stanza and hooks `agent-setup` and
  `init` write, run checkride by the repo's
  [entry command](./packs.md#the-entry-command), read up to the root.
- A config above that declares a local target or includes a file, and can't
  be loaded, exits 2 with its own error, ending
  `(in <path>, the config above this directory)`, before anything is written.
  For `gate` that error is a "could not run" verdict in the harness's protocol
  instead, as it is for a config of its own that it can't read. `hooks remove`
  goes by the directory alone, since nothing should keep a hook in place. Any
  other config above that can't be loaded is passed over.

A top-level key the config schema doesn't declare is no error, since nothing
reads it, but a run, `fix` and `doctor` each print a warning on stderr naming
the file that holds it, the repo's config, a preset it extends, or a
`--config` file, so a misspelled key such as `check` doesn't sit there
unnoticed while the run ignores it. Nor is it an error when a check under a
name that is no slot's gives no `command`, as one that misspells it does.
That check never runs, and the same three commands warn about it by name,
one in a `--defaults` file included.

Eight packs ship, `ts`, `repo`, `bash`, `go`, `rust`, `python`,
`terraform` and `odin`, which [Packs and pins](./packs.md) covers. A run checks each
declared target as the [summary section](#checksummaryjson) describes, and
reports the code no target checks through `unclaimed`. A `schemas` key with a
rule in it switches the `schema` slot on, which validates the files each rule
names as [the `schema` paragraphs above](#cli) describe. `requirePins` fails a check whose tool
resolves from `PATH` with no pin, apart from a toolchain's own executable,
such as `go`, `cargo`, `terraform` or `tofu`, whose version the project's own
files bound. A ts root without targets resolves every tool through its
package manager, so none of its checks reaches `PATH`. A config without
`targets` reads `packs` for the pack its root marks alone, below its top-level
`checks`, so a 0.14 config, which has no `packs`, resolves exactly as before.
[`config.test.ts`](../src/__tests__/config.test.ts) holds
each rule, its message and its exit code.

**Stream discipline:** stdout carries machine output only (the summary JSON
under `--json`; otherwise nothing). Human-readable progress and warnings go to
stderr. `checkride --json | jq .` is safe.

**`--progress <auto|log>` and `CHECKRIDE_PROGRESS` pick how a run shows its
checks' progress on stderr.** The flag, else the variable, as `--annotate`
takes them: an empty variable counts as unset, the flag wins, and any value
but `auto` or `log` is exit 2 (`invalid --progress 'board' (expected auto |
log)`). `fix` and `doctor` refuse the flag with exit 2 (`fix doesn't take
--progress: only a run draws its checks' progress`). A `--json` run prints
neither the board nor the log.

`log` prints a `▸` line as each check starts, then its status line with the
time in milliseconds and what it found as it settles. The log uses no
styling. `auto` prints the same log on a pipe, a file or a terminal without
enough rows to redraw. It also logs when `CI` is set to anything but empty
or `TERM` is `dumb`.

On an interactive terminal of known height with room to redraw, `auto`
draws a live timing chart. Each selected check has a row in check order.
A spinner marks a running check, with its elapsed time in seconds to one
decimal place (`3.0s`). When it finishes, the time shows two places
(`3.02s`). The board updates as checks start and finish and every 100 ms.
Setting `NO_COLOR` to anything but empty turns off color and faint text.

The bars share a scale. The right edge starts at two seconds unless the
previous `summary.json` in the same output directory has usable timings.
Among the checks selected to run now, checkride takes the longest positive
duration of a check that ran last time and adds 25%. It matches by full
check name, including the target. Once a check reaches the right edge,
the scale grows with the longest time seen so far. Every bar uses the new
scale, including those for checks that finished earlier or start later.

Below the chart, a strip shows one mark per check, with spaces between
waves. The marks mean waiting (`·`), running (`◉`), passed (`●`) or
failed (`×`). A hollow circle (`○`) covers both skips and checks the run
never reached. A `--bail` run has no wave gaps.
The count next to the strip includes skips and excludes checks the run
never reached. It ends with the run's elapsed time. When space allows, a
line below it previews the first failing check in chart order.

In a short window, running checks take priority and an `… N more` line
counts hidden rows when it fits. A narrow window can drop the bars and
show the count without the strip. The smallest windows keep the check
mark and as much of the name as fits.

The final chart stays in the terminal and lists every selected check.
A check that skipped says `skip`. One the run never reached says `not run`.
Below the chart, checkride prints the full status lines for checks that
failed, skipped or never ran, checks whose names the chart cut short
and checks with tags or details. These keep the `[detected: …]` and
`[defaults]` tags, skip reasons, baselined counts and
[failure excerpts](#reading-a-red-run). Where a short command can select
the failed checks, the board suggests a retry with `--only`. The usual
report follows.

**The channel.** checkride ships as the npm package and as a
[standalone binary](./distribution.md#the-standalone-binary), and the CLI is
the same in both: every command, flag, exit code and artifact on this page.
`checkride --version` prints the same version string in each, the one
`package.json` holds. `doctor` names the channel it runs from: its table
carries a `channel: npm` or `channel: binary (embedded Node <version>)` line
under the package manager's, and `doctor --json` carries `channel`, `"npm"`
or `"binary"`, and for the binary alone `embeddedNode`, the version of the
Node it carries. These differ in the binary, and nothing else:

- An `extends` entry that names a package, anything but a path that starts
  with `./` or `../` or is absolute, is exit 2 with `invalid
  checkride.config.json: package presets need the npm distribution; use a
  file path: extends "<entry>" (in <file>)`. It opens with the file a config
  error names for a suite, `--config` or `--defaults`, and closes with the
  entry and the file that holds it, which may be a preset down a chain. File
  paths resolve as they do from npm.
- The Node the binary embeds runs checkride and is never the repo's Node.
  Where the npm CLI reads the Node it runs on, the binary reads the `node`
  on `PATH`: the gate leaves a `PATH` whose `node` satisfies the repo's
  `.nvmrc` or `.node-version` alone, and aligns one that doesn't, naming
  that `node` as the one the hook started on. With no `node` on `PATH`, a
  repo that pins one is searched for the pinned install, and the line reads
  `this hook’s PATH holds no node`. A repo with no pin is untouched.
- `doctor`'s `node` row isn't required when `PATH` holds no `node`: its
  status is `n/a` and its `found` reads `not on PATH (checkride embeds Node
  <version>)`. A `node` on `PATH` is held to `engines.node` as before, and
  the `node pin` row's hint names that `node`, or none.
- Where the [entry command](./packs.md#the-entry-command) is the `checkride`
  on `PATH`, `gate` and `triage` run the binary itself, whatever `PATH`
  holds under that name. The command they print, and the one the hooks and
  the AGENTS.md stanza hold, is still `checkride`. A `mise` entry and a
  package manager's `check` script run as they do from npm.
- `triage` asks the `doctor` of the checkride its gate ran: the copy
  installed in the repo, on the `node` on `PATH`, where the gate went
  through the `check` script, as the npm CLI does, the binary's own where
  the gate ran the binary, and mise's pinned copy for a `mise` entry.
- The pin `doctor`'s `harness` row, a gate refusal and the generated gate
  hook recommend is `mise use github:robmclarty/checkride@<version>`, which
  installs a binary, where the npm CLI's is the `npm:checkride` one.

The [programmatic surface](#programmatic-surface) and `checkride/findings`
belong to the npm package alone.
[`binary-channel.test.ts`](../src/__tests__/binary-channel.test.ts) and
[`gate-binary.test.ts`](../src/__tests__/gate-binary.test.ts) hold these, and
[`binary.e2e.test.ts`](../test/e2e/binary.e2e.test.ts) runs a built binary
against the npm CLI.

## Check ordering and concurrency

Every check has an effective `order` that fixes when it runs relative to the
others, resolved as the config entry's `order`, then the adapter default, then
the slot default, then `'any'`. The vocabulary and what each value promises:

| `order` | The promise |
| ------- | ----------- |
| a number | A **wave**. Distinct wave numbers run in ascending order with a barrier between them; checks that share a number are one group with no ordering promise among themselves. Integers are the conventional waves; a decimal sequences a step within a wave (`1` before `1.1` before `1.2`). |
| `'first'` | Before every other check. |
| `'last'` | After every other check, singles included. |
| `'single'` | Exclusive — runs with nothing else in flight, after the numeric line and before `'last'`, one single at a time. |
| `'middle'` | After every `'first'` and before every `'last'` — nothing more. |
| `'any'` | No ordering promise at all. The default when `order` is omitted. |

`order` is honored on every object-form config entry — a slot's `{ use, order }`
and a custom check alike. `'first'` and `'last'` keep exactly their historical
meaning (before / after every other check) and are pinned by a backward-compat
contract test.

Only the relationships above are promised. `'any'` and `'middle'` in particular
say nothing about *which* concurrent group they join; a release may schedule them
differently as long as the stated relationships hold.

For a worked before/after showing what this surface buys on a real repo, see
[Ordering waves in practice](./ordering-in-practice.md).

**Concurrency.** Checks that share a wave run concurrently through a bounded
pool. `--concurrency <n>` sets the pool size — `1` is fully sequential, and the
default is a conservative cap derived from the CPU count. `--bail` overrides it:
the run goes fully sequential and stops at the first failure, and a one-line
stderr note reports that `--concurrency` was ignored (the combination is safe,
just slower — not a usage error). Concurrency never weakens the
[timeout and interrupt](#timeouts-and-interrupts) promises: every
concurrently running check keeps its own timeout and has its whole process group
reaped independently.

**Locks.** An adapter row may name a `lock` key (the exported `Adapter`
type's `lock`; a config entry has none). Two checks whose keys are equal never
run at the same time, even in one wave. `{root}` in a key expands to the
check's target root, `.` for the repo root, so `cargo:{root}` keeps one
target's cargo checks apart while another target's run beside them, and a key
without `{root}` holds across every target. A check held back by its key isn't
started: the pool runs what it can meanwhile, and the check's timeout and
`duration_ms` begin only once it starts. A lock holds a check back only while
another check holding its key runs, so under `--concurrency 1` or `--bail` it
changes nothing.

## Programmatic surface

Everything exported from the package root (`import ... from 'checkride'`) is
public and semver-bound: `runChecks` and `runDoctor`, and the types
`RunOptions`, `RunResult`, `Summary`, `SummaryCheck` and `DoctorCheck`. The
root carries the names its consumers import and the docs' examples show, and
nothing else; each is bound for the whole major.
[`exports.contract.test.ts`](../test/contract/exports.contract.test.ts) locks
both lists exactly. The registries, config loading, `init`, `fix`, check
selection and the suite helper are the CLI's, not the package's: run them
through `checkride` itself.

`runChecks(options)` resolves to a `RunResult`: `ok`, `exitCode`, the exit
code the CLI would return, `summary`, the same `Summary` written to
`.check/summary.json`, and `runs`. `runDoctor(options)` resolves to `ok`,
`exitCode` and `report`, the report `checkride doctor --json` prints, its
`checks` each a `DoctorCheck`. The report carries `channel`, `'npm'` for
anything that imports the package, and `embeddedNode` only in the
[standalone binary](#cli), which exports nothing to import.

`runChecks` and `runDoctor` take a `suite` option, the `name`, `configFile`,
`baselineFile` and `out` a [named suite](#cli)'s name fixes, each path
relative to the repo root, and with `config` omitted they load the suite's own
config file, as they load `checkride.config.json` without one. A `config`
handed in is the file as written, after its `extends`: a
[local target](#cli)'s entry holds `root` and `local` alone, and the run reads
the file at its root itself, as it does for a config it loads.

`runChecks` takes `annotate: 'github'` as the CLI takes
[`--annotate github`](#cli), and writes the same lines to its `stderr`. It
reads no variable: `CHECKRIDE_ANNOTATE` is the CLI's. It takes
`stepSummary: { format: 'github', file }` as the CLI takes `--summary
github`, `file` the path to append to or `null`, and reads neither
`CHECKRIDE_SUMMARY` nor `GITHUB_STEP_SUMMARY` itself.

**`checkride/findings` reads a run's findings without reimplementing its
parsers.** The subpath is public and semver-bound as well, and exports
`parseFindings`, `findingsFor` and `isParseable`, with the types `Finding`,
`ParseOptions` and `FindingsCheck`:

- `parseFindings(adapter, raw, options?)` parses one adapter's raw output.
  `options` names the check's `slot`, its `root` (the summary's `cwd`, `''`
  for the repo root), the absolute `repoRoot`, and the `argv` that ran.
- `findingsFor(check, runDir, { repoRoot })` takes a `summary.json` check
  entry and the output directory its run wrote, and opens that check's own
  artifact: the `output_file` the entry names, else the `<slot>.stdout.txt` or
  `<slot>.stderr.txt` its parser reads, under `<target>/` for a target's
  check. The entry's `cwd`, `argv` and slot decide the rest.
- `isParseable(adapter)` says whether an adapter has a parser: `oxlint`,
  `eslint`, `biome`, `ast-grep`, `cspell`, `vale`, `fallow`,
  `golangci-lint`, `staticcheck`, `clippy`, `cargo-check`, `shellcheck`,
  `markdownlint-cli2`, `rumdl`, `typos`, `tsc`, `go-build`, `ruff`, `mypy`,
  `basedpyright`, `tflint`, `terraform-validate`, `trivy-config`,
  `odin-check`, `odin-vet`, `odin-unused`, `schema`, the built-in's own
  report, and `pnpm-audit`, today. The set only grows. A custom check whose `name` is one of these is read by
  that adapter's parser.

Each `Finding` carries `adapter`; `slot`, the check's, or for `fallow` the one
its report names (`dead`, `dupes` or `health`); `file`, named from the repo
root with forward slashes; `line` and `column`, 1-based, when the tool reports
them; `rule`, `''` when the tool names none, and for fallow the report's
category on 3 (`unused_exports`) and the name its config takes on 4
(`unused-export`); `message`; `severity`, the tool's
own level string, verbatim, and for eslint, whose report gives a number, the
word its formatters print for it, `error` or `warning`; and `gates`, whether the finding can fail the
check under the argv that ran, or under the adapter's registry args when no
argv is known, absent when that can't be told, as for a basedpyright warning
without `--warnings`, which fails the run only where its config sets
`failOnWarnings`, or a trivy finding whose argv runs trivy through a wrapper.
An oxlint warning gates by oxlint's config too, which is read where
`repoRoot` is given.
A trivy finding gates only under a nonzero `--exit-code`, and then when
`--severity` lists its level or is absent. A pnpm audit advisory is one
finding with no file: its `rule` is the advisory's GHSA id, its `message` the
package, the installed versions the advisory covers, its title and the range
that fixes it, or that no release does, and it gates at or above the argv's
`--audit-level`, as the `security` slot's verdict does. A path a tool printed relative
to a target's root joins that root, and an absolute path inside `repoRoot` is
made relative to it; one outside stays absolute. A nested module's path that
tflint names through a symlinked working directory, climbing to `/` and back
down its real path, names its file from `repoRoot` when the file lies inside
it. A terraform validate diagnostic about the whole configuration, such as a
provider `init` never installed, names no file.

`null` means the adapter has no parser, the check was skipped, its artifact
can't be read, or its output can't be trusted (vale's runtime-error report, a
fallow report checkride can't read, a golangci-lint or shellcheck report with
no findings list, an oxlint report with no `diagnostics` list, an ast-grep,
rumdl or ruff report that isn't an array, an eslint report that isn't an array
of results or holds a message it can't read, a biome report with no
`diagnostics` list, one holding a diagnostic it can't read, or one whose errors
and warnings aren't the counts its `summary` gives, a basedpyright
report with no `generalDiagnostics` list, a tflint report with no `issues`
list or with an entry in `errors`, a terraform validate report with no
`diagnostics` list, trivy output that isn't its report object, pnpm audit
output with no `advisories` map, as when the registry never answered, markdownlint-cli2
stderr that holds text but no finding, a cargo build that never printed
`build-finished`). An empty array means the parser read no finding, which is a
clean run where the tool prints one report, but not always where it prints a line a
finding (tsc, cspell, typos, staticcheck): a crash prints none either, so read
it beside the entry's `ok`. A run that stopped short of some errors, as tsc's
and clippy's can, which the baseline neither masks nor prunes with, still
parses into every finding it printed.
The API is best-effort: it never writes under the output directory and never
decides a verdict, so the raw artifact stays authoritative and the check's
`ok` is still the verdict.

<!-- snippet: check -->
```ts
import { readFile } from 'node:fs/promises';
import type { Summary } from 'checkride';
import { findingsFor, type Finding } from 'checkride/findings';

const runDir = '.check';
const summary = JSON.parse(await readFile(`${runDir}/summary.json`, 'utf8')) as Summary;
const gating: Finding[] = summary.checks
  .flatMap((check) => findingsFor(check, runDir, { repoRoot: process.cwd() }) ?? [])
  .filter((finding) => finding.gates === true);
```

Everything not exported from the package root or `checkride/findings` —
internal modules, file layouts, private helpers — is not public API, even if
technically importable.

## Timeouts and interrupts

- Every check runs under a timeout by **default**: the check's own `timeout`,
  else the config-level `timeout`, else the built-in default of 600 seconds. `0`
  at any level disables the cap. A definition-of-done gate must not be able
  to hang forever. One catalogue slot exercises the check-level clause:
  `mutation`, whose stryker and cargo-mutants adapters ship `timeout: 0`, so
  mutation runs uncapped out of the box. It is opt-in and never in the gate
  the cap protects, and only a per-check `timeout` caps it.
- A timed-out check is killed (SIGTERM, then SIGKILL after a short grace) and
  recorded as **failed** with a `timed out after <n>s` note — red, never
  vacuous, never hung. A `timeout` larger than a timer holds, about 24 days,
  is no cap.
- A check that writes more than 128 MB, both streams together, is killed the
  same way and recorded as failed with an `output exceeded 128 MB` note.
- A check is done when its own process exits. Output still arriving is read
  for two seconds more, and a process the check left behind that holds its
  streams open neither delays the run past that nor changes the check's
  verdict.
- SIGINT, SIGTERM, SIGHUP and SIGQUIT each reap every check in flight, and the
  run a `gate` or `triage` started, before the process dies by that signal
  (128 + n to a shell). A reader that closes stdout or stderr early, as
  `checkride | head` does, doesn't end the run: it finishes, writes its
  artifacts and exits by its verdict.
- An interrupted run (SIGKILL, power loss) never tears an artifact (see
  crash-consistency above) and never prunes the baseline — the ratchet only
  runs on a fully observed run. Within one, a check that failed, on a finding,
  a refusal or a timeout alike, prunes none of its keys, and neither does a
  check that ran another copy of its tool than its keys were captured with
  ([`checkride.baseline.json`](#checkridebaselinejson)). A baseline file that
  changed while the run was going, by a pull, a capture or another run, is
  left as it is: the run says it didn't ratchet, and the next full run prunes.

These promises live with their machinery rather than in `test/contract/`: the
timeout kill and grandchild reaping in
[`src/orchestrator/__tests__/orchestrator.test.ts`](../src/orchestrator/__tests__/orchestrator.test.ts),
the output cap and the wait on a check's streams in
[`src/orchestrator/__tests__/spawn-limits.test.ts`](../src/orchestrator/__tests__/spawn-limits.test.ts),
the signals and the closed pipe in
[`test/e2e/interrupt.e2e.test.ts`](../test/e2e/interrupt.e2e.test.ts),
crash consistency in
[`src/__tests__/atomic.test.ts`](../src/__tests__/atomic.test.ts), and the
ratchet's preserve-the-unobserved rule in
[`src/__tests__/baseline.test.ts`](../src/__tests__/baseline.test.ts). The
same discipline applies: a change that breaks one of those tests is a contract
change, never a quiet test edit.

## Versioning and pin policy

checkride follows semver, and where a repo pins it decides how.

- **In a `package.json`, pin a caret range from 1.0.0 on**
  (`"checkride": "^1.0.0"`). The lockfile holds the exact copy that runs, so
  nothing moves until the repo updates it, and a minor it moves to keeps the
  promise below. It's what a plain `pnpm add -D checkride` writes, and what
  `init` writes in a new TypeScript project.
- **In a `mise.toml`, pin an exact version** (`"1.0.0"`). mise keeps no
  lockfile beside it by default, so the version in the file is the copy that
  runs, and upgrading is editing it. The entry is
  `github:robmclarty/checkride`, the release's standalone binary, or
  `npm:checkride`, the npm package. `init --lang go|rust` writes the first,
  at the exact version that ran it, on a platform a release carries a binary
  for (macOS and glibc Linux, on arm64 and x64), and the second, with a
  `node` beside it, anywhere else.
- **Below 1.0.0, pin exactly in both** (`"checkride": "0.23.0"`, no caret). A
  0.x minor could break, by the semver 0.x rule, so a repo still on one
  upgrades deliberately, and an `init` from a 0.x release writes the exact
  version in both files.

### What a minor may do

A 1.x minor adds: a field, a flag, an adapter or a pack. It never turns a
green repo red with the same tools and config, which is what makes the caret
range safe to hold. A change that could, or one that removes or renames
anything this document promises, waits for a major.

Raising the Node floor, `engines.node`, is a minor change too, on two
conditions: a minor announces it one minor ahead, in its changelog, and the
floor never passes a Node line that still gets security fixes. Only the npm
channel is affected, since the standalone binary carries its own Node.

[SECURITY.md](../SECURITY.md) says how to report a security problem and which
versions get fixes.

Any change touching a surface in this document must name itself in
`CHANGELOG.md` under a **Contract** heading in that release's notes — a reader
scanning release notes must be able to find every contract-relevant change
without reading diffs.
