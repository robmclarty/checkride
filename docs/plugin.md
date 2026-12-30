# The Claude Code plugin

checkride ships a [Claude Code](https://claude.com/claude-code) plugin from the
package root: two skills — `/checkride:check` and `/checkride:qa` — and the two
readers behind them. It is **bundled**, not published separately: same npm
package, same version number, one install. The readers parse
`.check/summary.json` against the contract of the release they ship in, and shipping them beside the
engine is what keeps a reader and the format it reads from drifting apart.

The plugin **runs nothing new**. No extra CLI command, no new flag, no config
file, no hook. Both skills read what a checkride run already wrote; the check
skill additionally runs the repo's *existing* `check` script so there is
something current to read. Anything the plugin looks like it needs from
checkride is a checkride feature request, not a plugin feature.

## Why not just read `.check/summary.json`?

Reading the summary by hand is the procedure `checkride init` writes into
AGENTS.md, and it works. It is also wrong in two directions at once.

**It is unbounded.** In checkride's own repo, `mutation.json` is over 12 MB
and `test.json` nearly 3 MB. Opening one spends the context you need for the fix.

**It is credulous.** Every run overwrites `summary.json`, so an `ok: true` on
disk may describe three of twenty-two slots from fourteen minutes ago, and the
other artifacts beside it may belong to some other run entirely. Nothing in the
schema says so — the summary is an *index*, not evidence.

So each skill pairs a **deterministic reader** with **model judgment**. The
reader measures artifacts instead of opening them, pins `schema_version`, dates
every file against the run that claims it, and resolves a failing slot's raw
output by the documented convention when the summary names no file (true for
roughly half of checkride's own slots, `test` among them). The skill then
does the part no script can: rank simultaneous failures into one root cause,
or decide which surviving mutant is worth a test.

## Install

```text
/plugin marketplace add robmclarty/checkride
/plugin install checkride@checkride
```

checkride's repository is its own marketplace: `.claude-plugin/marketplace.json`
lists one plugin, `checkride`, and points it at the **published npm package**,
the same tarball you install as a dev dependency, whose `dist/` holds the
prebuilt readers a git checkout lacks. Claude Code fetches that package and
reads `.claude-plugin/plugin.json` from its root. Nothing else is involved: no
other marketplace, no build, no token. In a repo where you would rather not
install a plugin at all, use the direct form below.

**No build step.** The readers ship prebuilt in the package's `dist/`,
so the install is a download: nothing to compile, no dependencies to fetch. They
import `node:` builtins only.

Nothing about the plugin is required. checkride's CLI, exit codes and `.check/`
contract are unchanged whether it is installed or not, and the AGENTS.md stanza
`init` writes keeps working standalone — it names `/checkride:check` as the
fuller path in one added line, and that line is the only difference.

### Without the plugin

Both readers are first-class CLI commands, so any agent — or you — can run them
directly:

```bash
pnpm exec checkride triage   # what /checkride:check runs
pnpm exec checkride qa       # what /checkride:qa runs
```

Each takes one optional argument, a repo path that defaults to the current
directory, and `--out <dir>` (or `CHECKRIDE_OUT`) for a run that wrote its
artifacts somewhere other than `.check/`; `triage` hands that directory to the
run it starts. [Inside a local
target](./targets.md#running-from-inside-a-target), each reports on the whole
repo the target belongs to. Each writes Markdown to stdout and exits 0 whenever
a report was produced. In a repo with no `package.json`, run them as
`mise exec -- checkride triage` where a `mise.toml` pins checkride, or through
the `checkride` on `PATH`, as the skills do. What you lose is the skill — the
procedure and the judgment that turn a report into a diagnosis.

The same readers also ship as plain Node entry points, which is how the plugin
invokes them in a repo that does not depend on checkride:

```bash
node "${CLAUDE_PLUGIN_ROOT}/dist/triage/cli.js"
node node_modules/checkride/dist/qa/cli.js
```

## Cursor

The plugin is Claude Code only. Cursor has had a plugin system since 2.5
(February 2026) and checkride deliberately does not ship one: a Cursor plugin
cannot name a script it shipped itself — there is no `${CURSOR_PLUGIN_ROOT}`
equivalent and manifest paths may not be absolute or use `..` — it installs per
user rather than per repo, and it distributes from git rather than npm, which
gives up the one-version-one-install property this page exists to explain.

So Cursor gets the same two skills a different way: `checkride agent-setup`
writes them into the repo at `.cursor/skills/checkride-check/` and
`.cursor/skills/checkride-qa/`, from the same source files the plugin ships.

Three differences follow from that:

- **The names are prefixed.** `/checkride-check` and `/checkride-qa`, because a
  repo-local skill named `check` would take the bare `/check` command in every
  repo it lands in. The plugin gets that namespacing for free.
- **They live in the repo**, so they are committed, reviewed and versioned with
  it — and refreshed by the next `agent-setup` rather than by a plugin update.
- **They invoke `checkride triage` / `checkride qa`**, not `${CLAUDE_PLUGIN_ROOT}`,
  which is exactly why those commands exist.

Cursor also reads `.claude/skills/` — but only with **Settings → Rules, Skills,
Subagents → "Include third-party Plugins, Skills, and other configs"** enabled
(it ships on by default), so a skill already installed there works without being
copied *if* that setting is still on. checkride writes to `.cursor/skills/`
regardless: that is the directory
Cursor owns, it needs no setting, and a repo with no Claude Code setup should not
be growing a `.claude/` tree.

That setting has a second effect worth knowing about — it makes Cursor run your
`.claude/settings.json` **hooks** too. See [Cursor](./cursor.md) for what
checkride does about it, along with the rest of the Cursor-specific behavior:
the stop gate, the two guards, and the assumptions that are not yet verified
against a live Cursor.

## `/checkride:check` — triage a red gate

Use it whenever `pnpm check` fails, CI is red on the gate, or you need to know
what to fix first. It produces **one named root cause** plus an explicit list of
what it is deliberately not reading yet.

The reader runs the check the way the repo does — its own `check` script, which
is the definition of done and may carry deliberate `--only` / `--skip` /
`--changed` that a direct `checkride` invocation would bypass, or, in a repo with
no `package.json`, `mise exec -- checkride` where a `mise.toml` pins it — then
branches on the promised 0/1/2 exit split before reading anything. A green 18-check run renders in about 2 KB.

It covers the contract corners a plain summary read gets wrong:

| corner | what the report does |
| --- | --- |
| exit 2 vs exit 1 | exit 2 is "the harness broke", so no check result is evidence; it folds in `checkride doctor --json` so the branch arrives with its diagnosis attached |
| an off-contract exit | not 0, 1 or 2 means something died around checkride — it renders the gate's own output tail |
| red with no failing slot | a compound `check` script (`tsc --build && node dist/cli.js`) that short-circuits writes no summary, so the table on disk is an earlier run's; one that fails after checkride leaves a summary with no failure in it. The report says which, and renders the captured streams, the only evidence there is |
| a gate that could not start | a package manager that refused to run the script exits 1 as a red does, and nothing ran; the verdict names the cause and folds in doctor |
| exit 0 over a failure | a `check` script that loses checkride's exit code (a pipe into `tee`, a `\|\| true`) can't go red; the verdict says so and lists the failing slots |
| vacuous green | `ok: true` with `checks_run: 0` verified nothing |
| narrow green | a run the summary's `run` calls partial — the header states covered slots and the run's age before any finding |
| `baselined: N` | that many findings are grandfathered, so the pass is not clean |
| `skipped` + `reason` | that slot verified nothing this run |
| a refusal | a check that failed before it spawned (a tool the project never installed, a `terraform init` not yet run) carries a `reason`, which the failing list prints beside it |
| `exit_code: -1` | a spawn failure, a timeout, a built-in that ran without reaching a verdict (`security` with the advisory endpoint down), or fallow reporting it couldn't run (a `fallow.toml` it can't read) — a harness problem wearing a failure's clothes, not a finding |
| a bumped `schema_version` | the reader is pinned to 1 and stops loudly rather than guessing |
| a stale artifact | anything older than the run's start is labelled with its age, never silently dropped |

Then the judgment: failing slots arrive in pipeline order, which is *not*
importance order, and the skill re-ranks them. When `types`, `build` and `test`
all fail, the type error is the cause and the other two are its shadows — saying
which one you picked, and why the rest are downstream, is the product. If every
failing slot is auto-fixable it proposes `checkride fix` before any hand edit.
Finally it opens **exactly one** artifact: the one belonging to the chosen root
cause, with its size checked first.

## `/checkride:qa` — read the quality signal

Use it when the question is not "is it done" but "is the suite actually testing
anything, and where is the risk". It reads the four quality artifacts checkride
already writes — `mutation.json`, `dead.json`, `dupes.json`, `health.json` —
and runs **nothing at all**: not stryker, not fallow, not the gate.

More than 12 MB of `mutation.json` folds to a ranked page; the whole report stays
under 8 KB, the same ceiling `--digest` uses. That bound is the only reason a
mutation finding is affordable in a conversation.

It opens with a ledger rather than a finding, because three of the four
artifacts come from **opt-in** slots and checkride's own gate never runs
`mutation`:

| state | what it licenses a report to say |
| --- | --- |
| `read` | evidence, present tense |
| `STALE` | a fact about the past, with the age always attached |
| `not opted in` | nothing about that dimension — the reader prints the command or config entry that would produce it |
| `absent` | nothing; the slot is on but has not run |
| `too-large` / `unreadable` / `unrecognized` | nothing, and which of the three, because each has a different cause |

In a fresh consumer repo that ledger plus two commands is very nearly the whole
honest report — a gap is a finding here, not an edge case. Where there *is*
evidence, the skill reads it strongest-first: surviving mutants (stryker changed
the code and the suite still passed — a demonstrated hole, not an opinion), then
dead code, then structure, then its own reading of the source, and it stops
where the evidence stops. A short report is a strong one; there is no fixed-size
finding list, and zero findings is a legitimate answer.

`dead.json`, `dupes.json` and `health.json` are fallow's reports, the only
format `qa` folds. A `dead` check another tool fills, deadcode or cargo-machete
in a Go or Rust repo, or knip, writes none, so its ledger row says so and points
at the check's raw output in the output directory instead, and one that sat out
names its pack's own tool.

`mutation.json` is stryker's own file, written wherever the repo's stryker
config's `jsonReporter.fileName` puts it, not an artifact checkride captures. So
`qa` reports mutation only when that path lands in the output directory it
reads: `.check/` by default, the directory under `qa --out`, and in a target,
the target's own directory, relative to the target's root. checkride routes no
stryker output; point `jsonReporter.fileName` there to have `qa` read it.

## Targets

In a repo with `targets`, a target's checks write under `<out>/<target>/`, and
the readers follow them. `triage` names each check `<target>:<slot>` and finds
its raw output in its target's directory, a `.jsonl` artifact among the
candidates. The digest heads each failing check's section with that name and
points at the same file. `qa` reads each target's `dead.json`, `dupes.json`,
`health.json` and `mutation.json` from its directory and gives each its own
ledger row and section, named for the check, while a slot no target ran keeps
its one row at the root.

## How the readers decide an artifact is stale

`.check/` is a flat directory of last-write-wins files, and a run only writes
the slots it selected. An unselected slot's artifact lingers with nothing in
`summary.json` to contradict it — in checkride's own `.check/`, `mutation.json`
and `security.json` routinely sit days older than everything else. Reading one
as current is exactly the confidently wrong answer these readers exist to
prevent.

So both readers judge every file against a window, and the window opens at the
run's **start**: `timestamp - total_duration_ms`.

Not at `timestamp`. That field is stamped when the summary is *built*, after
every check has finished, so every artifact the run just wrote is necessarily
older than it — comparing against `timestamp` alone would label a whole healthy
run stale. Both fields are promised surfaces under `schema_version` 1, which is
what makes the derivation contract-legal rather than a guess about internals.
(It also means `total_duration_ms` must stay wall-clock; under a sum-of-checks
reading the window would open far too early and stale files would read as
fresh. See [the contract](./contract.md#checksummaryjson).)

Anything outside the window is labelled with its age, never silently dropped —
"this file is 3 days old" is information, and hiding it would be the same
mistake as trusting it.

## What the plugin deliberately does not do

- **No wrapper skills.** Nothing wraps `init`, `doctor`, `fix`, `baseline` or
  `agent-setup`. A skill that runs one command is strictly worse than the
  command, and costs a name and description resident in every session's context.
  `doctor` and `fix` fold into the triage flow at the moment each is the right
  answer; the command surface itself is the [cheat sheet](./cheatsheet.md).
- **No normalizing.** The raw file is the truth and the summary is only an index
  — that is checkride's thesis. Reformatting a tool's own bytes into something
  prettier is how a triage loses the detail that mattered. Both readers
  truncate; neither rewrites.
- **No gating.** The skills report; the gate gates. `/checkride:qa` in
  particular invents no threshold — turning a measurement into a target is how
  it stops being a measurement.
- **No fixing, and no baseline.** Proposing `checkride fix` or a specific hand
  edit is the deliverable; applying it is the next request. `checkride baseline`
  hides findings permanently and stays the human's call — as does
  `checkride recover`, which `/checkride:check` names (instead of `baseline`)
  when the run's own warnings say the baseline was clobbered by a merge.

## See also

- [The contract](./contract.md) — the surfaces both readers consume, and the
  pin policy.
- [Cheat sheet](./cheatsheet.md) — the command and flag surface the skills
  refer to.
- [Tools and installation](./tools.md) — what produces each artifact the qa
  skill reads.
