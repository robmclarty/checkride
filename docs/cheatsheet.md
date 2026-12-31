# Cheat sheet

One-screen reference. New here, or need the full walk-through? See
[Getting started](./getting-started.md).

## Commands

```text
checkride              Run the default checks. Exit 0 pass / 1 fail / 2 error.
checkride init         Set up a project (new or existing — auto-detected).
checkride doctor       Verify environment + every slot's status (read-only).
checkride fix          Run every active adapter's fix command (oxlint --fix, …).
checkride baseline     Record current diagnostics as a committed baseline.
checkride baseline diff [<ref>]  Keys the working tree's baseline adds, drops or recounts against <ref>'s (default HEAD); --json for JSON.
checkride baseline diff <ref> --fail-on-added  Exit 1 when the baseline adds a key or grows a count since <ref>; the CI guard.
checkride target add   Declare a target (<name> --lang <pack> --root <dir>); a repo without targets converts.
checkride recover      Restore checkride.baseline.json from git history (--pick applies).
checkride agent-setup  Add the "check" alias, AGENTS.md stanza + agent hooks to a repo.
checkride hooks        Install/remove agent hooks only — never touches AGENTS.md.
checkride gate         The stop gate as a hook command: runs the check, answers the harness; not run by hand.
checkride protect      The edit guard as a hook command (Cursor, in a repo with no package manager); not run by hand.
checkride triage       Triage a red gate into one root cause (what /checkride:check runs).
checkride qa           Read the quality artifacts a previous run left.
```

Invoke as `pnpm check` (the alias `init` or `agent-setup` writes), or directly with
`pnpm exec checkride <command>` / `pnpm dlx checkride <command>`. In a repo
without Node whose `mise.toml` pins checkride, run `mise exec -- checkride
<command>`.

## Run flags

| Flag | Effect |
| ---- | ------ |
| `--bail` | Stop at the first failing check (runs sequentially; overrides `--concurrency`). |
| `--concurrency <n>` | Max checks running at once within a wave (`1` = sequential; default is a conservative cap from the CPU count). |
| `--only <a,b>` | Run only the named checks, each a token: a slot, a custom check, a target, or `<target>:<slot>`. An unknown token exits 2. |
| `--skip <a,b>` | Run everything except the named checks, named the same way. It narrows `--only` too. |
| `--include <a,b>` | Add opt-in slots (`format`, `dupes`, `health`, `prose`, `mutation`, `security`, `publint`, `attw`, `build`, `pack`, `smoke`, `snippets`) to the default run. |
| `--all` | Run every slot, including opt-in ones. |
| `--changed` | Affected-only mode (incremental types, changed-file tests). With `targets`, skips each target nothing changed under, and a Go workspace's build and tests narrow to the modules a change touched and the ones that depend on them. |
| `--base <ref>` | The ref `--changed` measures from (or set `CHECKRIDE_BASE`, or `changedBase` in the config; the flag wins). Default `origin/main`, else `HEAD` with a warning. A named ref that doesn't resolve exits 2. |
| `--config <path>` | Read this config file instead of `./checkride.config.json` (or set `CHECKRIDE_CONFIG`; the flag wins). Also on `doctor`, `fix`, `baseline` (its `diff` included) and `recover`. A file outside the repo never ratchets the baseline. |
| `--out <dir>` | Write the summary, raw output and digest to `<dir>` instead of `./.check` (or set `CHECKRIDE_OUT`; the flag wins). Also on `baseline`, `triage` and `qa`; `doctor` probes it. A directory outside the repo never ratchets the baseline. |
| `--suite <name>` | Run the named suite instead of the default one (or set `CHECKRIDE_SUITE`; the flag wins): `checkride.<name>.config.json`, `checkride.<name>.baseline.json` and `.check/suites/<name>/`. It runs exactly the checks its config declares. Also on `fix`, `doctor`, `baseline`, `recover`, `gate`, `triage` and `qa`. Exits 2 with `--config`, `--defaults` or `--discover`, or when the suite has no config. See [Suites](./suites.md). |
| `--pins <mise.toml>` | Run each tool this file's `[tools]` pins as that version, `mise exec <id>@<version>`, ahead of the repo's pins (or set `CHECKRIDE_PINS`; the flag wins). Never installs: a version mise lacks fails the check. Also on `doctor`, which reports the version mise has for each. Never ratchets the baseline. |
| `--static-only` | Keep only the checks that read the repo as data, skipping each that would run its code or need its install with a `static-only:` reason. A selector for a pass before the install, not a sandbox. Also on `doctor`. Never ratchets the baseline. |
| `--discover` | Check the targets the repo's files propose, as `init` would declare them, without writing anything. Where the config declares `targets`, those run instead, with a note on stderr. Also on `doctor`. Never ratchets the baseline. |
| `--defaults <path>` | Fill the slots the repo's config and detection leave empty from this config file, marked `[defaults]` (or set `CHECKRIDE_DEFAULTS`; the flag wins). It never beats a detected tool, and can't declare `targets`. Also on `doctor`. A run with it never ratchets the baseline. |
| `--json` | Write machine-readable output to stdout. |
| `--digest` | Write a token-bounded excerpt of the failing slots to `digest.md` beside the summary, which carries it as `digest`, and print it on stderr below the report; a green run removes any stale one. |
| `--strict` | Zero checks actually running is an error (exit 2), not a vacuous pass. Use it wherever checkride gates (CI, hooks). |
| `--annotate github` | Write each finding of a red check to stderr as a GitHub Actions annotation, `::error file=…,line=…,col=…,title=…::…`, below the report and above the digest (or set `CHECKRIDE_ANNOTATE`; the flag wins). At most ten, then one `::notice` counting the rest. Never on by default; `github` is the only value, and any other exits 2. Run only. See [CI](./ci.md#annotations-on-the-pull-request). |
| `--summary github` | Append the run's verdict as a Markdown table to the file `GITHUB_STEP_SUMMARY` names: each check, its status and time, its new findings, and the baseline keys added and removed against the `--changed` base (or set `CHECKRIDE_SUMMARY`; the flag wins). With `GITHUB_STEP_SUMMARY` unset it warns and writes nothing; the exit code never moves. Run only. See [CI](./ci.md#the-verdict-on-the-runs-page). |
| `--progress <auto\|log>` | Choose how a run shows progress on stderr. The flag overrides `CHECKRIDE_PROGRESS`. On a terminal `auto` (the default) draws a row per check with elapsed time bars and a strip of marks grouped by wave. Set `NO_COLOR` to turn off styling. Use `log` for a line per event, as a pipe, CI or `TERM=dumb` always gets. Run only. |

Output streams: human-readable progress goes to **stderr**; **stdout** carries
machine output only (the `--json` summary, mirroring `.check/summary.json`). In
the default mode stdout is empty — clean and pipe-friendly by design.

## init flags

| Flag | Effect |
| ---- | ------ |
| `--lang ts\|go\|rust` | Language of a new repo (default `ts`). Go and Rust write no `package.json`. |
| `--shape <s>` | Project layout for a new repo: `flat\|monorepo\|hybrid` for ts, `module\|workspace` for go, `crate\|workspace` for rust. |
| `--module <path>` | (go) The module path (default `example.com/<name>`). |
| `--name <n>` | Package name (default: the directory's). `@acme/app` names it `app` in the scope `@acme`. |
| `--scope <@s>` | npm scope. |
| `--license <id>` | License identifier (default `MIT`). |
| `--author <a>` | Package author. |
| `--add <a,b>` | (existing repo) Scaffold config for the named empty slots. A slot one of the repo's tools fills already is left alone. |
| `--baseline` | (existing repo) Grandfather current debt instead of disabling failing slots. |
| `--force` | Overwrite existing files (new repo), or refresh an AGENTS.md stanza carrying local edits (existing repo), instead of refusing. |
| `--hook <a,b>` | Write only these hooks: `gate`, `dirty`, `protect` (also on `agent-setup`). Default: `protect`, plus any hook already installed. The stop gate is opt-in. |
| `--no-hook` | Skip writing the agent hooks (also honored by `agent-setup`). A usage error beside `--hook`. |
| `--remove-hook <a,b>` | Remove installed hooks — entry + generated script. With `--no-hook`, remove only. |
| `--harness <a,b>` | Write hooks for these harnesses: `claude`, `cursor`. Default: `claude`, plus `cursor` when `.cursor/` exists. |
| `--dry-run` | Print what would be written; write nothing. An existing repo's checks still run once, and a tool may write its own output. |

## `checkride target add`

`checkride target add <name> --lang <pack> --root <dir>` declares a target in
`checkride.config.json`, naming each tool its root already configures. In a
repo with no targets yet, the implicit project becomes a target of its pack
named `app` at `.`, its top-level entries and baseline keys moving with it.

| Flag | Effect |
| ---- | ------ |
| `--lang <pack>` | The target's pack: `ts`, `bash`, `go`, `rust`, `python`, `terraform` or `odin`. |
| `--root <dir>` | Its directory, relative to the repo root (`.` for the root). |
| `--add <a,b>` | Name the blessed tool for these slots; a ts, python or terraform target also gets its config scaffolded under the root. |
| `--root-name <n>` | The name a converted repo's implicit target takes (default `app`). |
| `--dry-run` | Print the changes; write nothing. |

## `checkride hooks`

Hook management on its own. Unlike `agent-setup`, it never reads or writes
AGENTS.md — so an edited stanza cannot block it, and removing a hook cannot
rewrite your contract file.

| Command | Does |
| --- | --- |
| `checkride hooks add [a,b]` | Install the named hooks (default: all, the stop gate included). |
| `checkride hooks remove <a,b>` | Tear out the named hooks — entry + generated script. An explicit list is required. |

Both take `--harness <a,b>` and `--dry-run`, and both are idempotent.

## `checkride agent-setup`

Adds the `check` alias, the AGENTS.md stanza, the `@AGENTS.md` import in
CLAUDE.md and the agent hooks to a repo already set up. It takes `init`'s
`--hook`, `--no-hook`, `--remove-hook`, `--harness` and `--dry-run`, and
`--force` to refresh a stanza that has local edits, which it refuses otherwise.
The flags that say what to scaffold are `init`'s alone.

## `checkride baseline`

Record today's findings as the committed baseline, or diff it against git. See
[The baseline](./baseline.md) for what the file is and when to re-record it.

| Command or flag | Effect |
| ---- | ------ |
| `checkride baseline` | Capture every check the baseline keys and write `checkride.baseline.json`, each local target's shard beside its config. |
| `--only <a,b>` / `--skip <a,b>` | Capture just these checks, or every check but these; every other check keeps its entry. |
| `--versions` | Re-record the copy of each check's tool that ran, adding no key; a check with new keys is left for `checkride baseline`. |
| `checkride baseline diff [<ref>]` | List the keys the working tree adds, drops or recounts against `<ref>`'s copy (default `HEAD`); `--json` for JSON. |
| `--fail-on-added` | With `diff`: exit 1 on a key added or a count grown, the CI guard. |
| `--config <path>` | Read this config in place of `./checkride.config.json`, on a capture and on `diff`. Exit 2 beside `--suite`. |
| `--out <dir>` | Write the capture run's artifacts to `<dir>` in place of `./.check`. The baseline still lands at the repo root. |
| `--suite <name>` | Capture, re-record or diff the named suite's `checkride.<name>.baseline.json`. |

## `checkride gate`, `protect`, `triage` and `qa`

| Command | Does |
| --- | --- |
| `checkride gate` | Runs the check script as a stop gate, answering a harness's hook protocol (`--harness claude\|cursor`, default `claude`). `--if-dirty` skips the run when no edit happened this turn, and `--suite <name>` gates a named suite. The generated hook scripts invoke it. |
| `checkride protect` | Decides whether an agent's edit touches a baseline or `.check/`, answering a harness's hook protocol (`--harness cursor`). Cursor's hook invokes it in a repo with no package manager; you don't run it by hand. |
| `checkride triage [<repo>]` | Runs the gate, then reads `.check/` as a bounded report naming one root cause (`--out <dir>` for another output directory). |
| `checkride qa [<repo>]` | Reads the quality artifacts a previous run left (`--out <dir>`). |

## `checkride recover`

Restore `checkride.baseline.json` from git history after a merge dropped or
mangled entries (missing entries fail closed — that's the wall of red). Bare
`recover` lists up to five distinct committed states of the branch you're on,
up to five more from a side a merge left out, and their union, with
`+restored/−absent` deltas against the current file; picking one writes an
ordinary working-tree edit to review and commit — never a `git checkout`.

| Flag | Effect |
| ---- | ------ |
| `--pick <n\|sha\|union>` | Apply a listed candidate — the additive union with the current file (the sha is the stable handle for scripts). |
| `--exact` | Write the picked snapshot verbatim instead of the union. Refused while the file has uncommitted changes. |
| `--dry-run` | Preview the per-slot delta; write nothing. |
| `--depth <n>` | Commits of file history to walk (default 25). |
| `--suite <name>` | Recover the named suite's `checkride.<name>.baseline.json`, from that file's own history. |
| `--config <path>` | Read this config for the targets whose files the baseline is spread over. Exit 2 beside `--suite`. |
| `--json` | Machine listing / apply result on stdout. |

## npm-script aliases

A new project's `package.json` carries these. In an existing repo, `init` and
`agent-setup` add `check` alone, and a repo without a `package.json` runs
`mise exec -- checkride <args>` instead:

| Script | Runs |
| ------ | ---- |
| `pnpm check` | `checkride` |
| `pnpm check:all` | `checkride --all` |
| `pnpm check:json` | `checkride --json` |
| `pnpm check:bail` | `checkride --bail` |
| `pnpm check:changed` | `checkride --changed` |
| `pnpm check:fix` | `checkride fix` |
| `pnpm doctor` | `checkride doctor` |

## The pipeline

Checks run in **waves**. Every slot carries an effective `order`: a number names
a wave — waves run in ascending order, and checks sharing a wave run
concurrently — or one of the words `first`, `last`, `middle`, `single`, `any`.
An omitted `order` is `any`: no ordering promise, run alongside the main group.
`--bail` runs everything sequentially and stops at the first failure (for the
default slots, still cheapest-first); the checks it never reached are in
`summary.json` as skipped. The default run is everything except the opt-in slots.

![checkride's own pipeline as five numbered waves and one single check. The checks in a wave run together, each wave starts when the one before it has finished, the single check runs alone, and the run ends in one exit code.](./diagrams/run-waves.svg)

Numbering your own waves? Use gaps — `10`, `20`, `30` — leaving room to drop a
check between two later without shifting the others.

| Slot | Role | Default tool | Default run? |
| ---- | ---- | ------------ | ------------ |
| `types` | Type checking | `tsc --build` | yes |
| `format` | Formatting | `prettier` | opt-in |
| `lint` | Linting | `oxlint` | yes |
| `struct` | Structural rules | `ast-grep` | yes |
| `dead` | Dead code, deps, cycles, boundaries | `fallow` | yes |
| `dupes` | Code duplication | `fallow` | opt-in |
| `health` | Complexity / maintainability | `fallow` | opt-in |
| `test` | Tests + coverage | `vitest` | yes |
| `docs` | Markdown lint | `markdownlint-cli2` | yes |
| `links` | Relative markdown links resolve | built-in | yes |
| `spell` | Spelling | `cspell` | yes |
| `prose` | Writing style | `vale` | opt-in |
| `mutation` | Mutation testing | `stryker` | opt-in |
| `security` | Dependency audit | `pnpm audit` | opt-in |
| `publint` | Package publishing lint | `publint` | opt-in |
| `attw` | Type resolution across module systems | `attw --pack` | opt-in |
| `build` | Runs the consumer's build script | `<pm> run build` | opt-in |
| `pack` | Tarball ships the right files | built-in | opt-in |
| `smoke` | Built package imports cleanly | built-in | opt-in |
| `snippets` | Tagged doc fences type-check | built-in (`tsc`) | opt-in |
| `unclaimed` | Every toolchain marker sits in a target | built-in | with `targets` |
| `schema` | Data files satisfy their JSON Schemas | built-in | with `schemas` |

`build`, `publint`, `attw`, `pack`, `smoke` and `snippets` are the
**publish-ready bundle** — opt-in library slots that check the shipped artifact
(see [Tools](./tools.md#the-publish-ready-bundle)). `build` is wave 10 so it
runs before `pack`, `smoke`, `publint` and `attw` in wave 20; `snippets` checks
your source in any wave, and `snippets-dist`, which checks the built `.d.ts`,
joins wave 20. The other packs fill these slots with their own tools: see
[Packs and pins](./packs.md).

A slot only runs when `checkride.config.json` names its tool, detection finds
one (its config file, a dependency, or for another pack a pin or the root's own
marker, such as `go.mod`), or its tool is built-in. See
[Tools and installation](./tools.md) for the detect file and install command
per slot.

## The `.check/` output

Every run writes here. Treat it as a stable API for agents.

| File | Contents |
| ---- | -------- |
| `summary.json` | Aggregate report: the flags the run was given and the commit it read (`run`, `git`), and per check `ok`, `exit_code`, `duration_ms`, why it runs, the argv and pin it ran with, and the `reason` it was refused or skipped. |
| `<slot>.json` / `<slot>.jsonl` | Raw tool JSON, or JSON lines, when the check declares that file and its stdout takes that form. |
| `<slot>.stdout.txt` / `<slot>.stderr.txt` | Raw streams otherwise. A check refused before it ran prints why under its ✘ and keeps the full text in its `.stderr.txt`. |
| `<target>/` | With `targets`, each target's checks write the same files under their target's directory, as `web/lint.json`. |
| `suites/<name>/` | With `--suite <name>`, that suite's run writes the same files here, and leaves the default suite's alone. |
| `digest.md` | `--digest` only: capped Markdown excerpt of the failing slots, each linking its raw file, and the text of the summary's `digest`. Absent on a green run. |

To debug: start beneath each red ✘. A check says why it failed when it says,
then lists the findings a baseline didn't grandfather, or a `go test` run's
failing tests and what they printed, or a vitest run's failing tests, each
with its error, or else up to five of its findings
(`src/a.ts:3:7  Variable 'x' is declared but never used.  [no-unused-vars]`,
then `… and N more`) for a check whose tool checkride parses, and the last
eight lines it printed for any other, a custom `command` among them, from
both streams under `stderr:` and `stdout:` when both hold any. A
`full output:` line then names the file that holds the rest, as
`.check/lint.json`, or both files where it showed both streams. Then read `summary.json` for the failing
slot, and that slot's raw output for structured diagnostics. On a big repo,
`--digest` prints a capped excerpt below the report, and keeps it in
`digest.md`, to start from.

## When something is off

| Symptom | Do this |
| ------- | ------- |
| Not sure the environment is ready | `pnpm exec checkride doctor` |
| `doctor` says a tool is not installed | `pnpm install`, or `pnpm add -D <pkg>`; `mise install` for a tool `mise.toml` pins; otherwise the command its hint names, such as `uv sync` |
| A check runs that your config never named | Its status line's tag names why, as `[detected: <file>]`; set `"<slot>": false` to stop it |
| Checks fail naming `mise trust` | mise won't read a `mise.toml` it hasn't trusted: review the file, then `mise trust` |
| `schema` fails | Read `.check/schema.json`: each error names its file, the JSON pointer and the keyword. A rule that matches no file fails too. `needs ajv`, `yaml` or `jsonc-parser` means the repo hasn't installed it: run the `add -D` command in the reason |
| `unclaimed` fails | A toolchain marker sits outside every target: `checkride target add <name> --lang <pack> --root <dir>`, or add a glob for its path to `unclaimed.ignore` |
| Fixable lint/format/markdown errors | `pnpm exec checkride fix` |
| A check is irrelevant to this repo | set `"<slot>": false` in `checkride.config.json` |
| Share one config across repos | set `"extends": "<path-or-pkg>"` in `checkride.config.json` (local keys win) |
| Want a hard gate for a coding agent | `checkride hooks add` writes the stop gate, its edit marker and the baseline guard for Claude Code and Cursor (`init` and `agent-setup` write only the guard) |
| A check is red and you want to know why | Read the lines beneath its ✘: an excerpt of what it found, then `full output:` naming the file with the rest |
| Slow inner loop | `pnpm check --bail --only types,lint` or `--changed` |
| Red gate, want one root cause instead of the whole `.check/` | `checkride triage`, or `/checkride:check` — the [bundled plugin](./plugin.md) |
| Wall of "new, not in baseline" right after a merge (or a `hint:` line names a commit) | `checkride recover` lists restorable baseline states; `--pick <sha>` restores additively — not `checkride baseline`, which would grandfather new debt too |
| Gate says "could not run", not red | Nothing ran; it is the environment, not the code. Usually the hook's Node: harnesses run hooks in a non-login shell. See [Node pins and hook context](./tools.md#node-pins-and-hook-context) |
| The hook's Node is not the one your shell has | Add a `.nvmrc` and checkride aligns the gate to it, or set `CHECKRIDE_NODE_BIN=<bin dir>` (`off` disables) |
| Claude Code skips the gate or edits the baseline, though `.claude/settings.json` has the hooks | The session may have started in a subfolder, where it reads none of them. [Start it where `.claude/` is](./agents.md#where-to-start-claude-code) |
| "Do the tests actually test anything?" | `checkride qa`, or `/checkride:qa` — same reader, reads the quality artifacts |
| Using Cursor rather than Claude Code | same `agent-setup`; see [Cursor](./cursor.md) |
