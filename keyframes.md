# checkride

## Intent

checkride is a portable definition of done. It runs every check a repo has as one command, and
exit 0 means the work is complete. An agent keeps going until it's green, and a reviewer starts
from green. It's for people who merge code an agent wrote, in one repo or across many, and who
want the same command, flags, output files and failure rules in each.

Good looks like a green that can be trusted and a red that says what to fix. A run never passes
because nothing ran, a failing check names its findings in a form a program can read, and a repo
with old debt can adopt the gate today and watch the debt shrink.

It isn't a linter, a test runner or a CI system. It owns none of the tools it runs: each keeps its
own config and works without checkride. It doesn't judge code, review a diff or decide what a
team's standards are. It runs what the repo declares and reports what happened.

## Principles

- **P1 (one-command-one-exit-code)**: Whatever a repo holds, done is one command and one exit
  code. Anything that needs a second command to be sure isn't part of done.
  - because: an agent stops when it's told it's finished, and a definition with footnotes gets
    skipped.
- **P2 (no-vacuous-green)**: When checkride can't tell whether a check passed, the run isn't
  green. It says what stopped short and exits non-zero.
  - because: a pass that checked nothing is worse than a failure, since nobody looks at it.
- **P3 (the-tools-own-their-work)**: checkride orchestrates and reports. The tool's own output
  stays the authority, and checkride's reading of it is a convenience.
  - because: a repo must be able to drop checkride and keep every tool working.
- **P4 (surfaces-move-loudly)**: What consumers rely on changes only on purpose, with the contract
  doc, a contract test and the changelog all saying so.
  - because: agents and CI read these surfaces with code, and code doesn't notice a quiet change.
- **P5 (dogfood)**: This repo runs every convention it ships, through the same command.
  - because: a rule the maintainer doesn't live under stops matching how anyone works.

## Map

- **M1 (cli)**: The ways in: argument parsing and dispatch, the package's programmatic surface,
  and which distribution channel the process runs from.
  - paths: src/cli.ts, src/index.ts, src/channel.ts, src/resources.ts
- **M2 (config)**: What a repo declares and how it resolves: the config file, named suites,
  targets, and the slot catalogue drawn from the language packs.
  - paths: src/config.ts, src/suite.ts, src/targets/, src/adapters.ts, src/packs/
- **M3 (engine)**: One run: which checks are selected, how each is launched, timed out and
  reaped, and the built-in checks that need no tool.
  - paths: src/orchestrator/, src/launch/, src/proc.ts, src/links.ts, src/pack.ts, src/smoke.ts,
    src/snippets.ts, src/security.ts, src/schema/
- **M4 (artifacts)**: What a run leaves behind: the output directory, the summary, each tool's
  raw output, the parsed findings and the bounded digest.
  - paths: src/artifacts/, src/findings/, src/digest/, src/atomic.ts, src/tool-json.ts
- **M5 (baseline)**: Grandfathered findings: fingerprints, the committed store, the ratchet that
  only shrinks it, and rebuilding it from history.
  - paths: src/baseline/, src/baseline-command.ts, src/recover.ts, src/target-files.ts
- **M6 (adoption)**: Getting a repo onto the gate and reading its state: scaffolds, adopting an
  existing repo, adding a target, and the doctor.
  - paths: src/init.ts, src/target-command.ts, src/doctor.ts, src/node-pin.ts, templates/
- **M7 (agents)**: What an agent harness is handed: the instructions stanza, the stop gate, the
  edit guard, and the bundled plugin's readers.
  - paths: src/agent-setup/, src/gate.ts, src/protect.ts, src/claude-md.ts, src/triage/, src/qa/,
    skills/
- **M8 (promises)**: What consumers may rely on, and the tests that lock it.
  - paths: docs/contract.md, test/contract/, schema/

## Constraints

- **C1 (exit-codes)**: Exit 0 means every executed check passed, 1 means a check failed, and 2
  means checkride itself couldn't run what was asked. A run that selected nothing is never 0
  under `--strict`, per [P2 (no-vacuous-green)].
  - because: every hook, CI step and agent loop branches on these three numbers.
  - held-by: file:test/contract/exit-codes.contract.test.ts#"0: all executed checks pass",
    file:test/contract/exit-codes.contract.test.ts#"2: --strict with zero checks run refuses the vacuous green"
- **C2 (no-runtime-dependencies)**: The npm package installs nothing with it. What ships imports
  only Node's own modules, and the three schema libraries are optional peers a repo installs.
  - because: a gate in every repo's lockfile shouldn't bring a tree of its own to audit.
  - held-by: file:test/integration/zero-runtime-deps.test.ts#"package.json declares none an install would fetch",
    file:test/integration/schema-libraries-stay-out.test.ts#"no shipped source file imports one"
- **C3 (artifacts-never-torn)**: A reader of the output directory sees a whole file from this run
  or the last one, never half of one, even when the run is killed.
  - because: an agent reads `summary.json` the moment the process exits, however it exited.
  - held-by: file:test/e2e/interrupt.e2e.test.ts#"kill mid-run: summary.json stays previous-run-consistent, baseline untouched",
    file:test/e2e/interrupt.e2e.test.ts#"kill on a first run: summary.json is absent, not torn"
- **C4 (baseline-only-shrinks)**: A run never adds a key to a baseline. Only `checkride baseline`,
  run by a person on purpose, grows one, and a narrowed or defaulted run never prunes one.
  - because: a gate that could quietly widen its own exemptions isn't a gate.
  - held-by: file:test/contract/baseline.contract.test.ts#"baseline --versions moves a record to the copy that ran and prunes, and never adds a key",
    file:test/e2e/out.e2e.test.ts#"a full run writing outside the repo masks with the baseline but never prunes it"
- **C5 (reads-stay-in-the-repo)**: A path a config names is read only where it really is inside
  the repo. One that leads out, by `..` or a symlink, is refused and never read.
  - because: a config is data from whoever wrote the pull request.
  - held-by: file:test/contract/targets.contract.test.ts#"a local file that links out of the repo is exit 2, and never read"
- **C6 (stdout-is-for-machines)**: A default run writes nothing to stdout. The report a person
  reads goes to stderr, and stdout carries only what a flag asked for.
  - because: a consumer pipes stdout into a parser.
  - held-by: file:test/contract/streams.contract.test.ts#"a default run writes nothing to stdout; the human report goes to stderr"
- **C7 (frozen-surfaces)**: Every surface in `docs/contract.md` stays as documented within a
  major. A change that breaks a contract test is a breaking change, made in the doc and the
  changelog together and never by editing the test alone, per [P4 (surfaces-move-loudly)].
  - because: five projects and a work monorepo read these surfaces with code.
  - held-by: file:test/contract/exports.contract.test.ts#"the package root exports exactly the promised names",
    file:test/contract/summary.contract.test.ts#"docs/contract.md lists every summary field", review
- **C8 (imports-point-down)**: A module imports its own layer and the ones beneath it, never one
  above, and reaches a folder module only through its index.
  - because: a utility that imports the engine can't be tested or reused without it.
  - held-by: file:fallow.toml#"[[boundaries.rules]]", file:rules/no-deep-sibling-import.yml#"id: no-deep-sibling-import"

## Scenarios

- **S1 (agent-loop)**: An agent edits, runs the check, reads the summary and the failing check's
  findings, fixes the cause and runs again, and the stop gate holds its turn open while the run
  is red.
  - held-by: file:test/contract/gate-verdict.contract.test.ts#"an ordinary failure is still a red, and names the artifact this run wrote"
- **S2 (adopt-with-debt)**: A repo with failing checks adopts the gate in one step with
  `init --baseline`, goes green that day, and each fix shrinks the baseline for good.
  - held-by: file:test/e2e/existing.e2e.test.ts#"go-existing-baseline: init --baseline grandfathers the lint debt, a new finding fails, and a fix ratchets"
- **S3 (upgrade-in-place)**: A repo that is green on one release is green on the next minor with
  the same tools and config, unless its green was false: the older release passed a check it
  shouldn't have, per [P2 (no-vacuous-green)], and the changelog names the fix.
  - held-by: file:test/contract/invariance.contract.test.ts#"every subject still exists, and the golden records exactly those subjects"

## Decisions

- **D1 (one-orchestrator)**: One checkride process runs a repo's checks. A hierarchy of configs is
  resolved into that one run, and checkride never spawns another checkride as a feature.
  - because: two orchestrators give two verdicts and two sets of artifacts to reconcile.
- **D2 (no-merge-machinery)**: A baseline a merge clobbered is rebuilt from git history with
  `checkride recover`. There's no merge driver, no `merge=union` and no line-oriented format.
  - because: merge configuration lives outside the repo's files, so it fails on the machine that
    didn't set it up.
- **D3 (platforms-as-claimed)**: macOS and glibc Linux, on arm64 and x64, are supported. Windows
  isn't, and Alpine uses the npm package.
  - because: a platform is claimed only when CI runs on it.
- **D4 (security-is-opt-in)**: The dependency audit runs only when asked for.
  - because: it answers to the day's advisory feed, not to the change, so it turned unrelated
    work red.
- **D5 (slow-suites-stay-out)**: The end-to-end suite and the mutation run aren't part of
  `pnpm check`. They gate a release.
  - because: a gate an agent runs every turn has to finish in about a minute.
- **D6 (caret-from-one)**: From 1.0.0, a `package.json` pins a caret range and a `mise.toml` pins
  an exact version.
  - because: a lockfile holds the exact copy for the first, and nothing does for the second.

## Taste

- **T1 (plain-sentences)**: Docs, messages and comments say what a thing does in plain
  sentences, with the reason beside it. A comment explains a choice, not a line.
- **T2 (a-message-names-its-fix)**: An error names the file, what's wrong and the command that
  fixes it, as in "unsupported fallow schema_version 6; checkride reads schema_version 7 and
  later. Upgrade fallow: `pnpm up fallow`."
- **T3 (functions-in-named-files)**: No classes, no default exports, and a module is one named
  file until it has internals worth hiding.

## Questions

- **Q1 (homebrew-tap)**: Is a Homebrew tap worth maintaining, given it can only ever be a
  convenience and never a pin?

## Ideas

- **I1 (unread-changed-files)**: Report which files in a diff no check read, so a reviewer knows
  where to look first. This may be atis's job.
- **I2 (line-oriented-baseline)**: A second baseline schema, one key per line.
- **I3 (per-module-config)**: Config for a module inside one package, if local targets turn out
  to be too little.
