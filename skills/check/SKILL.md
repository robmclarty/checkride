---
name: check
description: Triage a red checkride gate and name one root cause. Use whenever `pnpm check` (or `npm/yarn/bun run check`) fails, a checkride gate is red, CI is failing on the gate, or you need to know what to fix first. Runs the gate itself, reads a bounded report instead of megabytes of `.check/` artifacts, and covers the contract corners a plain summary read gets wrong — exit 2 vs exit 1, vacuous green, narrow green, baselined findings, skipped slots, spawn failures and stale artifacts.
argument-hint: "[repo-path]"
allowed-tools: Read, Grep, Glob, Bash(node *), Bash(pnpm *), Bash(npm run *), Bash(yarn *), Bash(bun run *), Bash(bunx checkride*), Bash(npx checkride*), Bash(mise exec -- checkride*), Bash(checkride *), Bash(wc *)
---

# checkride: triage a red gate

checkride's gate is the definition of done: exit 0 means the work is complete,
anything else means it is not. This skill is the procedure for the "anything
else" — it turns a red gate into **one named root cause** plus an explicit list
of what it is deliberately not reading yet.

It replaces reading `.check/summary.json` by hand. That habit is wrong in two
directions at once: it is unbounded (`mutation.json` runs past 12 MB in
checkride's own repo, `test.json` to nearly 3 MB, and opening one spends the context
you need for the fix), and it is credulous (every run overwrites `summary.json`,
so an `ok: true` on disk may describe three of twenty-two slots from fourteen
minutes ago).

## 1. Run the reader

```bash
pnpm exec checkride triage
```

Run checkride the way the repo's AGENTS.md stanza does. In a repo with a
`package.json`, substitute its package manager (`npx checkride`, `yarn
checkride`, `bunx checkride`). A repo with no `package.json` runs `mise exec --
checkride triage` where its `mise.toml` pins checkride, and `checkride triage`
otherwise. Pass a repo path as the one optional argument to triage somewhere
other than the current directory.

If checkride is not a dependency of the target repo, run the copy the plugin
ships instead: `node "${CLAUDE_PLUGIN_ROOT}/dist/triage/cli.js"`. Both entry
points render the identical report.

What it does, in order: runs the repo's **own** `check` script (that script is
the definition of done and may carry deliberate `--only` / `--skip` / `--changed`
that a direct `checkride` invocation would bypass), or in a repo with no
`package.json` the checkride its entry command names, branches on the promised
0/1/2 exit split, then reads what the run wrote. When the harness is what broke
(exit 2, an exit outside the split, or a script that never started) it also
folds in `checkride doctor --json`, so that branch arrives with its diagnosis
attached.

Every artifact is measured, never opened. A green 17-slot run renders in about
2 KB. It exits 0 whenever it produced a report — the gate's verdict is in the
Markdown, not in the process status, so a red repo never looks like a broken
reader.

**Do not open any `.check/` file before this report tells you which one.** That
is the whole point: the report is the index, and you open exactly one thing from
it.

## 2. Read the header before you read any finding

The report opens with four lines. They are not preamble — three of the five ways
to be confidently wrong about a checkride run are visible only here.

```text
- gate: `pnpm run check` → exit 0 (20.5s)
- script: `tsc --build && node dist/cli.js`
- summary: `.check/summary.json` — `schema_version` 1, written by this run, 19.8s
- covered: 17 slot(s) ran, 0 skipped
```

- **`script`** — the repo's literal `check` script. If it contains `--only`,
  `--skip` or `--changed`, this gate narrows the run on purpose and a green is
  green *for those slots only*. The report says so under `coverage`, and goes by
  the summary's own `run`, so it also catches a flag a nested script passes.
- **`summary`** — provenance. `written by this run` is the good case. **`left by
  an EARLIER run`** means the table below describes something else entirely and
  every row in it is suspect. `schema_version` anything but 1 means **stop**: the
  reader is pinned to schema 1, additive-only guarantees hold within a version
  and promise nothing across one, so guessing is how you invent a finding. **`NOT
  written by checkride`** (no `schema_version` at all) means this repo's gate is
  a different tool — see below.
- **`covered`** — how much was verified. Compare it against the `coverage`
  section, which names the slots `checkride.config.json` configures but this run
  never touched. **`unknown`** is not `0`: it means no summary could be parsed,
  so nothing about coverage was measured either way.

**Always open your report with the covered-slot count and the run's age.** A
finding without its coverage is an assertion about the whole repo built from a
fraction of it.

## 3. Branch on the verdict

| verdict | what it means | what to do |
| --- | --- | --- |
| **harness broken** | exit 2 — checkride reserves it for "the harness broke or was misused" | Read the `doctor` section and the `gate output` tail. **No check result from this run is evidence of anything.** Report *what doctor found* — the named requirement, what was found, what was expected — never just "the harness is broken". |
| **off-contract exit** | not 0, 1 or 2 (a 127, a signal death, a wrapper that died before checkride ran) | Same posture as exit 2. Read the `gate output` tail: something in the `check` script failed around checkride, not inside it. |
| **the gate could not start** | exit 1, but the package manager refused to run the script at all | Nothing ran, so nothing in `.check/` is about this run, and no edit clears it. Report the cause the verdict names and what the `doctor` section found. |
| **stopped by this reader** | still running after 20 minutes, the reader's own limit | Says nothing about the code. Run the `check` script yourself, without a limit, and triage what it leaves. |
| **red** | exit 1 — at least one check failed | Go to step 4. This is the normal path. |
| **red, but no slot explains it** | exit 1 with an empty `failing slots` section | The failure happened *outside* checkride. Read the `gate output` tail, which the report includes on this branch. See below — do not triage the table. |
| **red, and the summary cannot be read** | exit 1, and `.check/summary.json` exists but this reader cannot parse it | There is **no table at all**, and its absence is not evidence. Read the `gate output` tail and the `.check/ contents` listing; report *only* what those show. See below. |
| **green, with no index** | exit 0, same unparseable summary | The repo's own gate passed — report that, and nothing more. Attaching a slot count or a "clean" claim to it is inventing coverage. |
| **green, but N of M executed check(s) failed** | exit 0 over a summary with failures | The `check` script loses checkride's exit code (a pipe into `tee`, a `\|\| true`), so the gate can't go red. Treat it as red: go to step 4, and name the script as a finding of its own. |
| **vacuous green** | exit 0 with `checks_run: 0` | A failure wearing a pass: nothing was verified. Find out why no check was selected (a typo'd `--only`, an empty config) before believing anything. Treat it as red. |
| **green, but narrow** | exit 0 over a subset | Say which slots were covered and which were not. Do not report the work as done on this evidence. |
| **green** | exit 0, full coverage | Still check the caveats for `baselined` and `skipped` before saying clean — see step 7. |
| **gate not run** | no `check` script in this repo | Nothing here defines done. `checkride init` adds it. Anything in `.check/` is from whatever last wrote it. |

### Red with an empty `failing slots` section

The verdict reads **`red, but no slot explains it`**: the gate exited 1 and
the failure is outside checkride. `check` scripts are compound, and the verdict
says which side of checkride it was on:

- **Before.** `tsc --build && node dist/cli.js` is the standard shape `checkride
  init` writes, and when the command *before* checkride dies, the `&&`
  short-circuits and no summary is written. The `summary` header line is the
  second tell: **`left by an EARLIER run`**, or absent. A table below it describes
  something else entirely.
- **After.** `checkride && node contract-test.js` writes a summary with no
  failure in it, and then a later command dies. The table is this run's, and none
  of it is what failed.

**The evidence is already in the report.** On this branch it renders a `gate
output` section — a capped tail of both captured streams — because that is the
only record of the failure that exists. Triage it there rather than re-running
anything.

Read **both** blocks. Which stream carries the diagnosis is the failing tool's
choice, not a convention you can rely on: `tsc` reports errors on **stdout**
while `stderr` holds nothing but pnpm's `$ tsc --build && node dist/cli.js`
command echo. A near-empty `stderr` block is not "no output".

Only if both blocks are absent, re-run the failing prefix directly (`pnpm exec
tsc --build` for the shape above) and triage what it prints. Either way: do not
report any slot in the table as passing.

### A summary this reader cannot parse

Distinct from the branch above, and the distinction is the whole point. There
the summary is **absent** — checkride never ran, so it wrote nothing. Here a
`.check/summary.json` exists and cannot be parsed, which says *nothing at all*
about what ran. The verdict reads **`red, and the summary cannot be read`** (or
**`green, with no index`**), and the header names which of three it is:

- **`NOT written by checkride`** — no `schema_version`. The repo's gate is a
  homegrown script that writes a checkride-shaped `.check/`. Its artifacts follow
  no contract, so their names and freshness are all you can trust about them.
- **`schema_version` is N, not 1** — checkride wrote it, but a newer one.
- **unreadable** — truncated, or not JSON.

On this branch the report gives you two things and no table: the `gate output`
tail, and a **`.check/ contents`** listing of every file with its size and age.
`fresh` there means written after the gate started; `stale` means a leftover that
describes no part of this run. Triage from those, and open at most one file.

What you must not do is fill the gap. `covered: unknown` is not `covered: 0`;
`baselined` and `skipped` are both **unknown**, and because a baselined slot
*passes* and a skipped one reports nothing, "no caveats raised" and "no caveats
could be raised" look identical. No slot can be reported as passing on this run.

## 4. Order the failures — this is the judgment

The report lists failing slots in **pipeline order** and says explicitly that
this is not importance order. Re-ranking them is the part no script can do.

When several slots fail at once, most of them are usually one cause and its
shadows. The cheap tell: **does the failing slot consume something an earlier
failing slot produces?**

| when this fails | these failures are usually its shadow | because |
| --- | --- | --- |
| `types` | `build`, `typecheck-tests`, `test` | `build` is normally the same `tsc` invocation, and a type error is the same defect surfacing at runtime |
| `types` on a *syntax* error | also `lint`, `struct`, `dead`, `dupes`, `health` | unparseable source breaks every tool that parses it, which a merely semantic type error does not |
| `build` | `publint`, `attw`, `pack`, `smoke`, `snippets` | they all inspect `dist/`, which is now stale or absent |
| `test` | nothing | no slot consumes a test result |

Two rules that outrank the table:

1. **A slot with `exit_code: -1` is not a finding.** It failed to spawn, timed
   out, or ran without reaching a verdict — `security` with the advisory
   endpoint unreachable says so on its `check-security:` line, and fallow on a
   `fallow.toml` it can't read says so on its `check-<slot>:` line. That is a
   harness problem wearing a failure's clothes, and it comes first: fix what
   the line names before anything else.
2. **The prose lane is independent.** `docs`, `spell` and `links` never share a
   cause with the code lane. `types` red *and* `spell` red is two pieces of work,
   not one — say so rather than folding them together.

Worked shape: `types`, `build` and `test` all red, 41 test failures. That is one
root cause — the type error — and two shadows. Naming the 41 test failures is
noise; fixing the type error is the work. Say which one you picked and why the
others are downstream.

## 5. If everything failing is auto-fixable, say so before proposing edits

`checkride fix` runs every active adapter's fix command. The slots it can fix
are `format`, `lint`, `docs` and `dead`, and `spell` where typos fills it
(cspell has no fix). Nothing else — `types`, `test`, `links`, `struct` and the
packaging slots have no fix command.

- **Every failing slot is in that set** → propose `pnpm exec checkride fix`
  followed by a re-run, before writing a single hand edit. Hand-editing what a
  formatter would rewrite is wasted work.
- **Only some are** → the root cause is elsewhere. Name it first; mention `fix`
  as cleanup for the rest.

Two caveats to state when you propose it: `fix` writes to files across the whole
repo, not just the failing slots, so it wants a clean git tree or a reviewed
diff; and `dead`'s fix *deletes* code it believes is unused — read that part of
the diff rather than trusting it.

## 6. Open exactly one file

The report's `failing slots` section names each failure's raw output with its
size. Open the one belonging to your chosen root cause, and nothing else.

- If `.check/digest.md` is listed and **fresh**, read it first — it is
  checkride's own bounded excerpt of this run's failing slots, capped at 8 KB.
  Its existence always means the run that wrote it had failures. If it is
  labelled stale, it belongs to an earlier run; do not read it as this one's.
- **A slot with new findings is about those.** When the report's line for a
  failing slot says `N new, not in the baseline`, those keys are what failed it:
  its raw file holds every grandfathered finding as well, often hundreds of
  them. Fix the named keys, and search the raw file for them rather than
  reading it top to bottom. `summary.json`'s `new` lists the first 50.
- Prefer the file the report chose. When a slot has both a `.json` and a
  `.stdout.txt`, the reader already picked the small one (`test.stdout.txt` is
  21 KB against `test.json`'s nearly 3 MB) and the `(+1)` marks the one it passed over.
- **If the chosen file gives you a count but not a location, open the `(+1)`.**
  The reader prefers stdout because checkride's own stream discipline puts machine
  output there and progress on stderr — but not every tool obeys it.
  markdownlint-cli2 inverts it outright: `docs.stdout.txt` says
  `Summary: 1 issue in 1 file` while `docs.stderr.txt` carries the
  `file:line:rule` you actually need. A summary line is not a finding; go get the
  finding.
- **Check the size before opening.** Anything past ~50 KB gets `Grep`, not
  `Read` — search for the error text rather than loading the file.
- If a failing slot's raw output is `—`, the tool wrote nothing the reader could
  locate. Do not report "no output": re-run that slot alone
  (`pnpm exec checkride --only <slot>`) and read what it prints.

## 7. Report

Lead with provenance, then one cause, then what you left closed:

- **Gate** — the verdict, the covered-slot count, and the run's age.
- **Root cause** — one slot, one sentence, grounded in the file you opened.
- **Downstream, not read** — the failing slots you believe are shadows of it,
  and the one-line reason. Naming these is as much the product as the cause is.
- **Separate work** — failing slots that are genuinely independent (usually the
  prose lane).
- **Masked** — every caveat the report raised, because each one means a green is
  less green than it looks:
  - `baselined: N` — that many current findings are grandfathered by
    `checkride.baseline.json`. **A baselined slot passing is not clean, and you
    must say the count rather than reporting clean.** Never add to a baseline to
    make a check pass.
  - `skipped` plus its reason — that slot verified nothing this run.
  - stale artifacts — leftovers from an earlier run, not this one's output.
  - uncovered slots — configured in `checkride.config.json`, absent from this run.
- **Next** — the fix command, or the specific hand edit.

Do not produce a fixed-size list of findings. One cause is the target; two is
fine when the lanes are genuinely independent; five means you re-ranked nothing.

## What this skill does not do

- **It does not fix.** It runs the gate and reads. Proposing `checkride fix` or a
  hand edit is the deliverable; applying it is the next request.
- **It does not normalize tool output.** The raw file is the truth and the
  summary is only an index — that is checkride's thesis, and reformatting a
  tool's own bytes into something prettier is how a triage loses the detail that
  mattered.
- **It does not read `.check/` contents on spec.** Sizes and locations first,
  then exactly one file. If you find yourself opening a second artifact before
  naming a cause, that is exploration, not triage.
- **It does not touch the baseline.** `checkride baseline` hides findings
  permanently; that is the human's call, never a triage step. One exception in
  what you *propose*: when the run's stderr carries a
  `hint: N of M new finding(s) were grandfathered until <sha>` line — or a
  `baseline: … present but unparseable` warning — the wall of red is a
  clobbered baseline, not new debt. The remedy to name is `checkride recover`
  (restores the dropped entries from git history, additively), never
  `checkride baseline`, whose re-capture would grandfather genuinely-new
  findings along with the lost ones. Proposing it is still the deliverable;
  running it is still the human's call. Likewise a
  `baseline: <check> was captured with <tool> … this run used <tool> …` line,
  or the same note in `digest.md`, means the check ran another copy of its
  tool than the baseline's keys came from, so its new findings may be the
  tool rewording old ones. When it counts new keys, the remedy to name is
  running under the copy the baseline was captured with (the repo's dev
  shell, or the pinned version), or a human's review and re-capture; never a
  re-capture of your own. When it counts none, only keys held back from the
  ratchet, the remedy to name is `checkride baseline --versions`, the one
  baseline write an agent may run itself: it records the copy that ran for
  each check that reported nothing new under a copy the repo pins, prunes the
  keys that copy no longer reports, and adds no key. Its stderr names each
  check it left, and a check it left for new keys is still the human's.
