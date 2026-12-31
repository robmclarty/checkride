#!/usr/bin/env node
/**
 * CLI entry — arg parsing and command dispatch (the package `bin`).
 *
 * Commands: default `run`, plus `init`, `doctor`, `fix`, `baseline`, `recover`,
 * `target`, `agent-setup`, `hooks`, `gate`, `protect`, `triage` and `qa`. The
 * command is the first word when that isn't a flag; everything after it is
 * parsed against that command's options. The module is import-safe: it only
 * executes when invoked directly, so tests can import {@link runCli} without
 * triggering a process exit.
 *
 * Exit codes: 0 pass, 1 check/verification failure, 2 orchestrator/usage error.
 * `gate` and `protect` are the documented exceptions — each speaks a harness's
 * hook protocol rather than checkride's own split (see `./gate.ts` and
 * `./protect.ts`).
 */

import { existsSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';

import { HOOK_NAMES, type HooksOptions, runHooks } from './agent-setup/index.js';
import { namedOut } from './artifacts/index.js';
import { runBaseline, runBaselineDiff, runBaselineVersions } from './baseline-command.js';
import { runtime } from './channel.js';
import { ADAPTERS, SLOTS } from './adapters.js';
import type { CheckrideConfig, Claim } from './config.js';
import { claimingConfig, CONFIG_ENV, DEFAULTS_ENV, loadConfig, loadConfigFile, loadDefaultsFile, resolveChecks } from './config.js';
import { hasMarker, locatedSync, underRoot, workTree } from './contain.js';
import { runDoctor } from './doctor.js';
import { errorMessage } from './errors.js';
import { HARNESS_NAMES, type HarnessName, runGate } from './gate.js';
import { PROTECT_HARNESSES, runProtect } from './protect.js';
import type { NamedBase } from './git.js';
import { BASE_ENV, realGit, repoTopLevel } from './git.js';
import type { AgentSetupOptions, InitOptions, Lang, Shape } from './init.js';
import { LANG_SHAPES, runAgentSetup, runInit } from './init.js';
import type { AnnotateFormat, Out, ProgressMode, RunFlags, StepSummaryOption } from './orchestrator/index.js';
import { loadPinsFile, PINS_ENV } from './launch/index.js';
import { ANNOTATE_ENV, annotateFormat, killLiveChecks, PROGRESS_ENV, progressIn, progressMode, runChecks, runFix, STEP_SUMMARY_FILE_ENV, stepSummaryFormat, SUMMARY_ENV } from './orchestrator/index.js';
import { qaExtract, renderQa } from './qa/index.js';
import { dieCleanOnSignals, exitWhenFlushed, survivePipeClose } from './proc.js';
import { runRecover } from './recover.js';
import { packageVersion } from './resources.js';
import type { Suite } from './suite.js';
import { DEFAULT_SUITE, flagOrVariable, namedSuite, SUITE_ENV, suiteNamed } from './suite.js';
import { runTargetAdd } from './target-command.js';
import { checkName, declaredNote, discoverRun } from './targets/index.js';
import { realEnv, renderTriage, suiteRunConflicts, triage } from './triage/index.js';

/**
 * Injected process surface, so {@link runCli} is testable. `env` defaults to
 * `process.env`; a test passes its own so a variable exported in the shell
 * that started the suite can't reach the run.
 */
export type CliDeps = { cwd: string; stdout: Out; stderr: Out; env?: Record<string, string | undefined>; stdin?: () => Promise<string> };

const RUN_OPTIONS = {
  bail: { type: 'boolean', default: false },
  json: { type: 'boolean', default: false },
  only: { type: 'string' },
  skip: { type: 'string' },
  include: { type: 'string' },
  all: { type: 'boolean', default: false },
  changed: { type: 'boolean', default: false },
  discover: { type: 'boolean', default: false },
  'static-only': { type: 'boolean', default: false },
  digest: { type: 'boolean', default: false },
  strict: { type: 'boolean', default: false },
  concurrency: { type: 'string' },
  config: { type: 'string' },
  base: { type: 'string' },
  out: { type: 'string' },
  defaults: { type: 'string' },
  pins: { type: 'string' },
  suite: { type: 'string' },
  annotate: { type: 'string' },
  summary: { type: 'string' },
  progress: { type: 'string' },
} as const;

/** `baseline` takes only `--versions`, `--only`, `--skip`, `--config`, `--out` and `--suite`; anything else is a usage error. */
const BASELINE_OPTIONS = {
  versions: { type: 'boolean', default: false },
  only: { type: 'string' },
  skip: { type: 'string' },
  config: { type: 'string' },
  out: { type: 'string' },
  suite: { type: 'string' },
} as const;

/** `triage` and `qa` take an optional repo path, `--out` and `--suite`. */
const READER_OPTIONS = {
  out: { type: 'string' },
  suite: { type: 'string' },
} as const;

/** `baseline diff` takes an optional ref, `--json`, `--fail-on-added`, `--suite` and `--config`; anything else is a usage error. */
const BASELINE_DIFF_OPTIONS = {
  json: { type: 'boolean', default: false },
  'fail-on-added': { type: 'boolean', default: false },
  suite: { type: 'string' },
  config: { type: 'string' },
} as const;

const AGENT_SETUP_OPTIONS = {
  'dry-run': { type: 'boolean', default: false },
  hook: { type: 'string' },
  'no-hook': { type: 'boolean', default: false },
  'remove-hook': { type: 'string' },
  harness: { type: 'string' },
  force: { type: 'boolean', default: false },
} as const;

/** `agent-setup`'s flags, and the ones that say what to scaffold. */
const INIT_OPTIONS = {
  ...AGENT_SETUP_OPTIONS,
  lang: { type: 'string' },
  shape: { type: 'string' },
  module: { type: 'string' },
  name: { type: 'string' },
  scope: { type: 'string' },
  license: { type: 'string' },
  author: { type: 'string' },
  add: { type: 'string' },
  baseline: { type: 'boolean', default: false },
} as const;

const HOOKS_OPTIONS = {
  'dry-run': { type: 'boolean', default: false },
  harness: { type: 'string' },
} as const;

const GATE_OPTIONS = {
  'if-dirty': { type: 'boolean', default: false },
  harness: { type: 'string' },
  suite: { type: 'string' },
} as const;

const PROTECT_OPTIONS = {
  harness: { type: 'string' },
} as const;

/** `target add <name>` takes these; anything else is a usage error. */
const TARGET_ADD_OPTIONS = {
  lang: { type: 'string' },
  root: { type: 'string' },
  add: { type: 'string' },
  'root-name': { type: 'string' },
  'dry-run': { type: 'boolean', default: false },
} as const;

const RECOVER_OPTIONS = {
  pick: { type: 'string' },
  exact: { type: 'boolean', default: false },
  'dry-run': { type: 'boolean', default: false },
  depth: { type: 'string' },
  json: { type: 'boolean', default: false },
  suite: { type: 'string' },
  config: { type: 'string' },
} as const;

const HELP_TEXT = `checkride — an agent harness for code repositories

Usage: checkride [command] [options]

Commands:
  (default)        Run the checks. Exit 0 pass / 1 fail / 2 error.
  init             Set up a project (new or existing — auto-detected). Writes the
                   agent hooks (--hook gate,dirty,protect for the stop gate;
                   --no-hook to skip). New mode refuses to overwrite existing
                   files (--force to override). Existing mode: --baseline
                   grandfathers current debt.
  doctor           Verify the environment and every slot's status (read-only).
  fix              Run every active adapter's fix command. Takes --only, --skip,
                   --include, --all, --concurrency, --config and --suite; refuses
                   --static-only, --discover, --base, --out, --defaults,
                   --pins, --annotate, --summary and --progress (exit 2).
  baseline         Record current diagnostics as a committed baseline.
                   --only/--skip <a,b> capture just the checks they select and
                   keep every other check's entry. \`baseline --versions\`
                   re-records the copy each check's tool ran, adding no key.
                   \`baseline diff [<ref>]\` lists the keys added and removed
                   since <ref> (default HEAD); --fail-on-added exits 1 on
                   a key added or a count grown.
  recover          Rebuild checkride.baseline.json candidates from git history
                   and restore one (a merge that dropped entries fails closed).
  target           Declare a target: \`target add <name> --lang <pack> --root
                   <dir>\` (a repo with none yet becomes multi-target).
  agent-setup      Add the AGENTS.md stanza + agent hooks to an existing repo
                   (--hook <a,b> to select; --no-hook to skip them all;
                   --remove-hook <a,b> to tear installed ones back out;
                   --harness <a,b> to pick the harnesses; --force to refresh a
                   stanza carrying local edits).
  hooks            Install or remove agent hooks on their own, without touching
                   AGENTS.md: \`hooks add [a,b]\`, \`hooks remove <a,b>\`. A
                   bare \`hooks add\` installs every hook, the stop gate too.
  gate             Run the check script as a stop gate and answer in a harness's
                   hook protocol. Invoked by the generated hook scripts.
  protect          Decide whether an agent's edit touches the baseline or .check/
                   and answer in a harness's hook protocol. Invoked by the
                   generated Cursor hook in a repo that runs checkride from mise
                   or PATH; not run by hand.
  triage           Triage a red gate: run it, then read .check/ as a bounded
                   report. Takes an optional repo path, --out and --suite.
  qa               Read the quality artifacts (mutation, dead, dupes, health)
                   a previous run left. Takes an optional repo path, --out and
                   --suite.

Run options:
  --only <a,b>     Run only these checks, each named by a slot, a custom check,
                   a target, or <target>:<slot>; an unknown name is exit 2
  --skip <a,b>     Skip these checks, named the same way
  --include <a,b>  Add opt-in slots (format, dupes, health, prose, mutation,
                   security, build, publint, attw, pack, smoke, snippets) to
                   the run
  --all            Include every opt-in slot
  --changed        Affected-only mode (incremental)
  --static-only    Keep only checks that read the repo as data, skipping any
                   that would run its code or need its install (also on
                   doctor). A selector for a run before the install, not a
                   sandbox; never ratchets.
  --discover       Check the targets the repo's files propose, as if the
                   config declared them (where it declares some, those run,
                   with a note; also on doctor). Writes nothing and never
                   ratchets the baseline.
  --base <ref>     The ref --changed measures from (or set CHECKRIDE_BASE, or
                   changedBase in the config; default origin/main, else HEAD).
                   A named ref that doesn't resolve is exit 2.
  --bail           Stop at the first failure (sequential; overrides --concurrency)
  --concurrency <n>  Max checks running at once within a wave (default auto; 1 = sequential)
  --json           Emit the summary as JSON on stdout
  --digest         Write a capped failure excerpt to digest.md beside the
                   summary, which carries it as digest, and print it below
                   the report (not under --json)
  --strict         Zero checks actually running is an error (exit 2), not a pass
  --annotate github  Write each finding of a red check to stderr as a GitHub
                   Actions annotation (::error file=…,line=…,title=…::…), below
                   the report and above the digest: at most 10, then a notice
                   counting the rest (or set CHECKRIDE_ANNOTATE). Never on by
                   itself in CI; github is the only value, and any other is
                   exit 2. Run only.
  --summary github  Append the run's verdict as a Markdown table to the file
                   GITHUB_STEP_SUMMARY names, for the run's page: each check,
                   its status and time, its new findings, and the baseline
                   keys added and removed against the --changed base (or set
                   CHECKRIDE_SUMMARY). GITHUB_STEP_SUMMARY unset warns and
                   writes nothing; neither changes the exit code. github is
                   the only value, and any other is exit 2. Run only.
  --progress log   Print each check's progress as a line per event even on a
                   terminal, where a run otherwise shows live timing bars
                   for the checks (or set CHECKRIDE_PROGRESS). auto,
                   the default, logs wherever stderr is not a terminal; any
                   other value is exit 2. Run only.
  --config <path>  Read this config file instead of ./checkride.config.json
                   (also on doctor, fix, baseline and recover; or set
                   CHECKRIDE_CONFIG).
                   A file outside the repo never ratchets the baseline.
  --out <dir>      Write the summary, raw output and digest to <dir> instead of
                   ./.check (or set CHECKRIDE_OUT; also on baseline, triage and
                   qa, and doctor probes it). A directory outside the repo never
                   ratchets the baseline.
  --defaults <path>  Fill the slots the repo's config and detection leave empty
                   from this config file (or set CHECKRIDE_DEFAULTS; also on
                   doctor). A run with it never ratchets the baseline.
  --pins <mise.toml>  Run each tool this file's [tools] pins as that version,
                   through mise, ahead of the repo's own pins (or set
                   CHECKRIDE_PINS; also on doctor). Never installs; never
                   ratchets the baseline.
  --suite <name>   Run the named suite instead of the default one (or set
                   CHECKRIDE_SUITE): the config checkride.<name>.config.json,
                   the baseline checkride.<name>.baseline.json, and the output
                   directory .check/suites/<name>/, which --out overrides. A
                   suite runs exactly the checks its config declares. Also on
                   fix, doctor, baseline, recover, gate, triage and qa; exit 2
                   with --config, --defaults or --discover, or when the suite
                   has no config.
  -h, --help       Show this help
  -V, --version    Show the version

Every run writes a report to .check/summary.json, or to <dir> under --out; a
named suite's goes to .check/suites/<name>/summary.json.
Docs: https://github.com/robmclarty/checkride#readme
`;

const INIT_HELP_TEXT = `checkride init — set up a project (new or existing, auto-detected)

Usage: checkride init [options]

New project: scaffolds a full project. Refuses to overwrite existing files
unless --force.
Existing project, whose root holds a package.json, tsconfig.json, go.mod,
go.work, Cargo.toml, pyproject.toml, setup.cfg, setup.py, .terraform.lock.hcl,
*.tf or *.odin file, or whose projects sit below its root: adopts detectable
slots through the root's pack, and proposes the targets its files suggest;
--baseline grandfathers current debt.
Either mode refuses (exit 2) rather than overwrite an AGENTS.md stanza that has
been edited since checkride wrote it.

Options:
  --lang <l>       Language: ts | go | rust (new mode; default ts)
  --shape <s>      Project shape (new mode): flat | monorepo | hybrid for ts
                   (default flat), module | workspace for go (default module),
                   crate | workspace for rust (default crate)
  --module <path>  Go module path (new mode, --lang go; default example.com/<name>)
  --name <n>       Package name (new mode; default: directory name). @acme/app
                   names it app in the scope @acme
  --scope <@s>     npm scope, e.g. @acme (new mode)
  --license <id>   SPDX license id (new mode; default MIT)
  --author <a>     Package author (new mode)
  --add <a,b>      Scaffold blessed configs for empty slots (existing mode). A
                   slot a tool of the repo's fills already is left alone
  --baseline       Grandfather currently-failing slots into a baseline (existing mode)
  --force          Overwrite instead of refusing: existing files (new mode), or
                   an AGENTS.md stanza carrying local edits (existing mode)
  --hook <a,b>     Write only these hooks (${HOOK_NAMES.join(' | ')}; default
                   protect, plus any already installed — the stop gate is opt-in)
  --no-hook        Skip writing the agent hooks entirely
  --remove-hook <a,b>  Remove these already-installed hooks (config entry +
                   generated script). Combine with --no-hook to remove without
                   refreshing the others. Cannot name a hook --hook also names.
  --harness <a,b>  Write hooks for these harnesses (${HARNESS_NAMES.join(' | ')};
                   default: claude, plus cursor when .cursor/ exists)
  --dry-run        Plan only; write nothing. In an existing project the checks
                   it adopts still run once, and a tool may write its own output
  -h, --help       Show this help

Docs: https://github.com/robmclarty/checkride#readme
`;

const GATE_HELP_TEXT = `checkride gate — run the check script as an agent stop gate

Usage: checkride gate [options]

Runs the repo's check with --strict --digest and reports the verdict in the
calling harness's stop-hook protocol. It runs the check the way the repo does:
\`<pm> run check\` from a package.json, \`mise exec -- checkride\` where
mise.toml pins checkride and package.json holds no check script, or
\`checkride\` from PATH where neither applies. The generated hook scripts
invoke this; you rarely run it by hand.

Options:
  --harness <h>    Protocol to answer in (${HARNESS_NAMES.join(' | ')}; default claude)
  --if-dirty       Skip the run when .check/.dirty is absent (no edits this turn)
  --suite <name>   Gate the named suite: run its check with --suite <name>, and
                   read its config's \`gate\` profile and its output directory.
                   The generated hooks never pass it, and a green leaves the
                   edit marker for the default suite's gate to clear. A name
                   that is no suite's blocks with the reason, in the
                   harness's protocol, rather than exiting as a usage error.
  -h, --help       Show this help

Config:
  A \`gate\` key in checkride.config.json narrows what the stop hook runs
  (\`only\`, \`skip\`, \`changed\`) when the full check is too slow to pay for on
  every turn. Every verdict then says so — a narrowed green is never reported
  as a full one.

Environment:
  CHECKRIDE_NODE_BIN   A bin directory to put in front of the check run's PATH,
                       or \`off\` to disable checkride's Node-pin alignment.
  CHECKRIDE_CONFIG     Ignored: the gate strips it from the check it runs, which
                       always reads the repo's own checkride.config.json.
  CHECKRIDE_BASE       Ignored the same way, so a profile's \`changed\` measures
                       from the repo's own base.
  CHECKRIDE_OUT        Ignored the same way: the gate's run always writes
                       .check/, where the gate reads its verdict.
  CHECKRIDE_DEFAULTS   Ignored the same way: the gate's run fills no slot from
                       a consumer's defaults file.
  CHECKRIDE_PINS       Ignored the same way: the gate's run uses the repo's own
                       pins.
  CHECKRIDE_SUITE      Ignored the same way: a bare gate always gates the default
                       suite, and only --suite names another.
  CHECKRIDE_ANNOTATE   Ignored the same way: annotations are for a CI log, and
                       would be noise in what a hook hands back to an agent.
  CHECKRIDE_SUMMARY    Ignored the same way: a step summary is for a CI run's
                       page, and a gate's run would append a stray table to it.

Three verdicts: green, red, and "could not run" — the last for a package manager
that refused to start the check script (an engines.node pin the hook's Node does
not satisfy, most often). Nothing ran and no artifact describes the turn, so it
names the cause instead of naming a file. It blocks like a red when the repo can
fix it (no check script); when only the environment can, it says so and lets the
turn end rather than re-asking an agent that has no lever to pull.

Exit codes differ by harness, because the harnesses differ: claude blocks on
exit 2 and reads stderr; cursor reads {"followup_message": …} on stdout and
treats any non-zero exit as a broken hook, so it always exits 0.

Docs: https://github.com/robmclarty/checkride#readme
`;

const HOOKS_HELP_TEXT = `checkride hooks — install or remove agent hooks, and nothing else

Usage: checkride hooks add [a,b] [options]
       checkride hooks remove <a,b> [options]

Writes or tears out the harness config entries and the generated scripts for the
named hooks (${HOOK_NAMES.join(' | ')}). It never reads or writes AGENTS.md, so no
state of that file can block it and no run of it can change that file — which is
what separates it from \`agent-setup\`, where the hooks ride along with the stanza,
the check alias, and the Cursor skills.

\`add\` defaults to every hook, the stop gate included — it is how a repo opts
in, since \`init\` and \`agent-setup\` leave the gate out unless asked.
\`remove\` requires an explicit list, so a bare command cannot silently tear
out the gate.

Options:
  --harness <a,b>  Act on these harnesses (${HARNESS_NAMES.join(' | ')};
                   default: claude, plus cursor when .cursor/ exists)
  --dry-run        Report what would change without writing
  -h, --help       Show this help

Docs: https://github.com/robmclarty/checkride#readme
`;

const RECOVER_HELP_TEXT = `checkride recover — restore checkride.baseline.json from git history

Usage: checkride recover [--pick <n|sha|union>] [options]

Reconstructs recent committed states of checkride.baseline.json (a merge can
silently drop entries — missing entries fail closed, so grandfathered findings
go red) and lets you restore one. Without --pick, lists a small candidate set
with deltas. With --pick, writes the file directly — never \`git checkout\` —
so the restore lands as an ordinary working-tree edit you review and commit.

The default write is the UNION of the candidate and the current file: nothing
is removed, and a stale resurrected key is pruned by the ratchet on the next
full green run. This is also why \`checkride baseline\` is the wrong remedy for
a clobbered file: a re-capture would grandfather genuinely-new findings too.

Where a local target keeps its keys in a file at its own root, the baseline
is every such file with the root one. They are recovered together: a commit
to any of them is a candidate, and --pick writes each restored key to the
file that owns its check, and only the files that change. The files come
from the config; when it can't be read, stderr says so and the root file is
recovered alone.

Options:
  --pick <p>       Apply a candidate: its listing number, its commit sha (the
                   stable handle — prefer it in scripts), or \`union\` (every
                   walked state folded together)
  --exact          Write the picked snapshot verbatim instead of the union.
                   Refused while checkride.baseline.json has uncommitted
                   changes (commit or stash them first — exact discards them)
  --dry-run        Show what --pick would change, per slot; write nothing
  --depth <n>      Commits of file history to walk (default 25)
  --json           Emit the listing / apply result as JSON on stdout
  --suite <name>   Recover the named suite's checkride.<name>.baseline.json,
                   from that file's own history (or set CHECKRIDE_SUITE)
  --config <path>  Read this config file for the targets whose files the
                   baseline is spread over (or set CHECKRIDE_CONFIG). Exit 2
                   with --suite.
  -h, --help       Show this help

Exit codes: 0 listed or applied; 2 usage or environment error (git missing,
not a git repository, unknown --pick). \`recover\` never exits 1.

Docs: https://github.com/robmclarty/checkride/blob/main/docs/baseline.md
`;

const BASELINE_HELP_TEXT = `checkride baseline — grandfather today's findings, or diff them against git

Usage: checkride baseline [--versions] [--only <a,b>] [--skip <a,b>]
                          [--config <path>] [--out <dir>] [--suite <name>]
       checkride baseline diff [<ref>] [--json] [--fail-on-added]
                               [--suite <name>] [--config <path>]

\`baseline\` runs the checks and writes their current findings, per check, to
checkride.baseline.json at the repo root. Commit the file: a later run fails
only on findings it doesn't list, and a full run prunes the ones fixed since.
It runs only the checks whose findings the file can key, and skips the rest.
With --only or --skip it runs just the checks they select and rewrites only
their entries: every other check keeps its entry as the file holds it.

\`baseline --versions\` runs the checks and adds no key. A tool upgrade holds a
check back from the ratchet when it ran another copy than the file records.
Once the repo pins that copy, this records it, for each check that ran to a
verdict, reported no key the file lacks or past its count, and ran a copy the
repo's pins chose, the toolchain it ran on included, and prunes the keys that
check no longer reports. Every other check is left as it was, and named with why. Since it
never adds a key, an agent may run it; a check with new keys still needs a
human's \`checkride baseline\`.

\`baseline diff\` writes nothing. It reads <ref>'s committed copy of the file
through git (default HEAD), compares it with the working-tree file, and prints
the keys added and removed per check. A file missing on either side reads as
empty, so a ref from before the baseline existed lists every key as added.
With --fail-on-added it exits 1 when the working tree grandfathers more than
<ref>: a key <ref>'s copy lacks, or a key counted more often. In CI, diff
against the merge base, so a key main pruned since the branch left it doesn't
read as added: \`checkride baseline diff "$(git merge-base origin/main HEAD)"
--fail-on-added\`. Where a local target keeps its keys in a file at its own
root, every such file is read on both sides, so a key that moved between
files is no change. A config that can't be read is a warning, and the root
file is compared alone.

Options:
  --versions       Re-record the copy of each check's tool, adding no key
  --only <a,b>     Capture only these checks, each named by a slot, a custom
                   check, a target, or <target>:<slot>; an unknown name is
                   exit 2 (baseline only; with --versions, re-record only them)
  --skip <a,b>     Capture every check but these, named the same way
  --config <path>  Read this config file instead of ./checkride.config.json
                   (or set CHECKRIDE_CONFIG). With --versions it must sit
                   inside the repo. For baseline diff it says which files
                   the baseline is spread over, on both sides.
  --out <dir>      Write the capture run's artifacts to <dir> instead of
                   ./.check (baseline only; or set CHECKRIDE_OUT). The baseline
                   itself is still written at the repo root.
  --json           Print the diff as JSON: ref, sha, added, removed,
                   recounted, added_count, removed_count, recounted_count
                   (baseline diff only)
  --fail-on-added  Exit 1 on a key added or a count grown since <ref>
                   (baseline diff only); removals alone still exit 0
  --suite <name>   Capture, re-record or diff the named suite's baseline,
                   checkride.<name>.baseline.json, with the checks its config
                   declares (or set CHECKRIDE_SUITE). Exit 2 with --config.
  -h, --help       Show this help

Exit codes: \`baseline\` exits 0 once the file is written, or found nothing
to write, and with --versions whenever it ran, a check left or not; 2 for an
unknown or empty --only or --skip, with --only or --skip when the file can't
be parsed, and with --versions when there's no file, it can't be parsed, or
--config names a file outside the repo. \`baseline diff\` exits 0 whenever
it ran, keys added or not, and with --fail-on-added 1 when a key was added or
a count grew; 2 when the ref names no commit, git is missing, or either copy
can't be parsed.

Docs: https://github.com/robmclarty/checkride/blob/main/docs/baseline.md
`;

const TARGET_HELP_TEXT = `checkride target — declare the targets a repo is checked as

Usage: checkride target add <name> --lang <pack> --root <dir>
                           [--add <a,b>] [--root-name <n>] [--dry-run]

Adds a target to checkride.config.json, creating the file when there's none.
The target adopts the tools its root already configures, naming each in its
checks. In a repo that declares no targets yet, the repo's implicit target
becomes an explicit one of its pack named --root-name (default app), rooted
at .: the top-level checks entries for target-scope slots move into its
checks, and checkride.baseline.json's entries move from lint to app:lint. A
target of that pack rooted at . takes the implicit one over instead. A root
that marks no pack and configures no tool becomes no target, and the new one
is declared alone. Each change is printed.

Options:
  --lang <pack>       The target's pack: ts, bash, go, rust, python,
                      terraform or odin
  --root <dir>        Its directory, relative to the repo root (. for the root)
  --add <a,b>         Name the blessed tool for these slots, and for a ts,
                      python or terraform target scaffold its config under the
                      root, unless the root configures the tool already
  --root-name <n>     The name a converted repo's implicit target takes
  --dry-run           Print the changes; write nothing
  -h, --help          Show this help

Exit codes: 0 once the target is declared (or the dry run printed); 2 on a
usage error or a config the change would break, having written nothing.

Docs: https://github.com/robmclarty/checkride#readme
`;

const PROTECT_HELP_TEXT = `checkride protect — the edit guard, as an agent hook

Usage: checkride protect --harness cursor < payload.json

Reads a hook payload as JSON on stdin and denies the call when it writes to
checkride.baseline.json, a named suite's checkride.<name>.baseline.json, or
.check/ and anything under it. Reads are never denied. It decides as the
generated .cursor/hooks/checkride-protect.cjs does, which a repo that runs
checkride through a package manager keeps; \`agent-setup\` writes a hook
that calls this command where the entry command is \`mise exec -- checkride\`
or \`checkride\` from PATH, so the guard needs no Node. A hook invokes this;
you don't run it by hand.

Options:
  --harness <h>    Protocol to answer in (${PROTECT_HARNESSES.join(' | ')}; default cursor). Claude
                   Code guards the same paths with permissions.deny rules and
                   has no use for a hook; any other value is exit 2.

Exit codes: 0 for an allowed edit (no output) and for a denied one (a
{"permission":"deny",…} body on stdout), since Cursor reads a non-zero hook as
a broken one and lets the edit through. A payload that is empty, not JSON or
of an unknown shape is allowed. 1, with a line on stderr, when the guard
itself failed and checked nothing. 2 for a usage error.

Docs: https://github.com/robmclarty/checkride#readme
`;

/** Per-command `--help` text, falling back to the global help. */
const COMMAND_HELP: Record<string, string> = {
  target: TARGET_HELP_TEXT,
  init: INIT_HELP_TEXT,
  gate: GATE_HELP_TEXT,
  protect: PROTECT_HELP_TEXT,
  hooks: HOOKS_HELP_TEXT,
  baseline: BASELINE_HELP_TEXT,
  recover: RECOVER_HELP_TEXT,
};

function commandHelp(command: string): string {
  return (Object.hasOwn(COMMAND_HELP, command) ? COMMAND_HELP[command] : undefined) ?? HELP_TEXT;
}

/** The `code` property of an Error-like value (for example Node's `ERR_PARSE_ARGS_*`). */
function errorCode(err: unknown): string | undefined {
  if (err instanceof Error && 'code' in err && typeof err.code === 'string') {
    return err.code;
  }
  return undefined;
}

/** parseArgs appends a long "To specify a positional…" hint; keep the first sentence. */
function firstSentence(message: string): string {
  const head = message.split('. ')[0] ?? message;
  return head.endsWith('.') ? head : `${head}.`;
}

/**
 * Parse a comma-separated list flag. Absent (`undefined`) is `null`, so the
 * caller applies its own default.
 *
 * A flag that was *passed* but names nothing after trimming is a usage error,
 * never an empty list. `--only ,` used to parse to `[]`, which is truthy, so
 * `selectChecks` filtered every check out and `validateSelection` found no
 * unknown name to complain about: the run exited 0 having verified nothing —
 * exactly the vacuous green that validation exists to prevent. The two empty
 * spellings also disagreed (`--only ''` ran *everything*, `--only ,` ran
 * nothing); both are now exit 2.
 */
function parseList(value: string | undefined, flag: string): string[] | null {
  if (value === undefined) return null;
  const names = value.split(',').map((s) => s.trim()).filter(Boolean);
  if (names.length === 0) {
    throw new Error(`--${flag} was passed with no names (got ${JSON.stringify(value)})`);
  }
  return names;
}

/**
 * Parse a flag's positive-integer value, or `undefined` when the flag is absent
 * (the caller then applies its own default). A non-integer or `< 1` value is a
 * usage error (surfaced as exit 2), never a silent clamp: a gate that quietly
 * ran everything at once when you asked for `1` would be the kind of surprise
 * this tool exists to prevent.
 */
function parsePositiveInt(value: string | undefined, invalid: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`${invalid} '${value}' (expected a positive integer)`);
  }
  return n;
}

/** `--concurrency <n>`; absent → the orchestrator picks its auto default. */
function parseConcurrency(value: string | undefined): number | undefined {
  return parsePositiveInt(value, 'invalid --concurrency');
}

/**
 * The command is the first word, when that isn't a flag, and `run` when it is;
 * the rest are its arguments. A bare `--` is neither. No command takes a word that looks like a flag, and pnpm
 * passes on the `--` that npm needs ahead of a script's flags, so read as the
 * end of them it would leave `pnpm check -- --suite evals` running the
 * default suite.
 */
function detectCommand(argv: string[]): { command: string; rest: string[] } {
  const args = argv.filter((arg) => arg !== '--');
  const first = args[0];
  if (first !== undefined && !first.startsWith('-')) {
    return { command: first, rest: args.slice(1) };
  }
  return { command: 'run', rest: args };
}

/** Refuse the first word that belongs to no flag, naming `why` its command takes none: dropped, it would leave the command doing something else than it was asked. */
function refuseWords(words: readonly string[], why: string): void {
  if (words[0] !== undefined) throw new Error(`unexpected argument '${words[0]}': ${why}`);
}

/**
 * Parse argv into a command name, the run flags, and the raw `--config`,
 * `--base`, `--out`, `--defaults`, `--pins`, `--suite`, `--annotate`, `--summary` and `--progress` values (each absent when not
 * passed; {@link namedConfig}, {@link namedBase}, `namedOut`,
 * {@link namedDefaults} and {@link namedPins} resolve them against their
 * variables).
 */
export function parseCliArgs(argv: string[]): {
  command: string;
  flags: RunFlags;
  config?: string;
  base?: string;
  out?: string;
  defaults?: string;
  pins?: string;
  suite?: string;
  annotate?: string;
  summary?: string;
  progress?: string;
} {
  const { command, rest } = detectCommand(argv);
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: RUN_OPTIONS });
  refuseWords(positionals, 'a list of checks takes commas and no spaces, as in --only lint,types, and a file name narrows nothing');
  const concurrency = parseConcurrency(values.concurrency);
  const flags: RunFlags = {
    bail: values.bail,
    json: values.json,
    all: values.all,
    changed: values.changed,
    discover: values.discover,
    staticOnly: values['static-only'],
    digest: values.digest,
    strict: values.strict,
    only: parseList(values.only, 'only'),
    skip: parseList(values.skip, 'skip'),
    include: parseList(values.include, 'include'),
    // Omitted when absent, so the orchestrator's auto default applies (exact
    // optional types: an explicit `undefined` is not the same as absent).
    ...(concurrency !== undefined ? { concurrency } : {}),
  };
  return {
    command,
    flags,
    ...(values.config !== undefined ? { config: values.config } : {}),
    ...(values.base !== undefined ? { base: values.base } : {}),
    ...(values.out !== undefined ? { out: values.out } : {}),
    ...(values.defaults !== undefined ? { defaults: values.defaults } : {}),
    ...(values.pins !== undefined ? { pins: values.pins } : {}),
    ...(values.suite !== undefined ? { suite: values.suite } : {}),
    ...(values.annotate !== undefined ? { annotate: values.annotate } : {}),
    ...(values.summary !== undefined ? { summary: values.summary } : {}),
    ...(values.progress !== undefined ? { progress: values.progress } : {}),
  };
}

/** A config file named on the command line or in the environment, read and resolved. */
type NamedConfig = { path: string; config: CheckrideConfig };

/**
 * The config a command reads in place of `<cwd>/checkride.config.json`:
 * `--config`, else `CHECKRIDE_CONFIG` (an empty variable counts as unset),
 * resolved against `cwd`. `null` when neither names one, so the command reads
 * the repo's own file. A named file that is missing is a usage error (exit 2):
 * falling back to the repo's config would check against rules nobody asked for.
 */
function namedConfig(flag: string | undefined, deps: CliDeps): NamedConfig | null {
  const path = namedFile('--config', flag, CONFIG_ENV, deps);
  return path === null ? null : { path, config: loadConfigFile(path, deps.cwd, warnOn(deps)) };
}

/** Where a config read reports a key nothing reads, or a check with nothing to run: the command's stderr, a line each. */
function warnOn(deps: CliDeps): (message: string) => void {
  return (message) => deps.stderr.write(`${message}\n`);
}

/**
 * The file a flag or, in its absence, its variable names (an empty variable
 * counts as unset), resolved against `cwd`, or `null` when neither names one.
 * A flag with no path and a named file that is missing are usage errors.
 */
function namedFile(flag: string, value: string | undefined, variable: string, deps: CliDeps): string | null {
  if (value === '') throw new Error(`${flag} was passed with no path`);
  const named = flagOrVariable(flag, value, variable, deps.env ?? process.env);
  if (named === null) return null;
  const path = resolve(deps.cwd, named.value);
  const tree = workTree(deps.cwd);
  const found = underRoot(tree, path) ? locatedSync(tree, path) : null;
  if (found === 'outside') throw new Error(`${named.from} names a file that resolves outside the repository: ${path}`);
  if (found === 'missing' || (found === null && !existsSync(path))) throw new Error(`${named.from} names a missing file: ${path}`);
  return path;
}

/**
 * What a command runs, as the options it takes: its suite, the config a flag,
 * a variable or the suite named, and the path of a config `--config` or
 * `CHECKRIDE_CONFIG` named, which a run records. With no config here, the
 * command reads the repo's own.
 */
type Picked = { suite: Suite; config?: CheckrideConfig; configPath?: string };

/**
 * The suite a command was pointed at (`--suite`, else `CHECKRIDE_SUITE`) with
 * its config loaded, else the default suite and the config `--config` or
 * `CHECKRIDE_CONFIG` named. A suite beside a named config is a usage error,
 * and so is one beside `--discover`, or beside a defaults layer for a command
 * that reads one (`readsDefaults`).
 */
function pickConfig(
  flags: { suite?: string | undefined; config?: string | undefined; defaults?: string | undefined; discover?: boolean },
  deps: CliDeps,
  readsDefaults = false,
): Picked {
  const env = deps.env ?? process.env;
  const conflicts = [
    flagOrVariable('--config', flags.config, CONFIG_ENV, env)?.from,
    readsDefaults ? flagOrVariable('--defaults', flags.defaults, DEFAULTS_ENV, env)?.from : undefined,
    flags.discover === true ? '--discover' : undefined,
  ].filter((source) => source !== undefined);
  const suite = namedSuite(deps.cwd, flags.suite, { env, conflicts });
  if (suite.name === undefined) {
    const named = namedConfig(flags.config, deps);
    return named === null ? { suite } : { suite, config: named.config, configPath: named.path };
  }
  // `namedSuite` has confirmed the file exists; errors about it name the short file, as the repo's own config's do.
  return { suite, config: loadConfig(deps.cwd, warnOn(deps), suite.configFile) ?? {} };
}

/** The suite a command that reads no config was pointed at; `cwd` is the repo it reads, and `conflicts` what it can't run beside. */
function suiteOf(flag: string | undefined, deps: CliDeps, cwd: string = deps.cwd, conflicts: readonly string[] = []): Suite {
  return namedSuite(cwd, flag, { env: deps.env ?? process.env, conflicts });
}

/**
 * The defaults layer a run reads (R13.1): `--defaults`, else
 * `CHECKRIDE_DEFAULTS`, read and validated, or `null` when neither names a
 * file. A missing file is a usage error, as it is for `--config`. The path
 * is read against the directory the command was typed in, and held to the
 * rules of `repo`, the repo it runs over.
 */
function namedDefaults(flag: string | undefined, deps: CliDeps, repo: string = deps.cwd): NamedConfig | null {
  const path = namedFile('--defaults', flag, DEFAULTS_ENV, deps);
  return path === null ? null : { path, config: loadDefaultsFile(path, repo, warnOn(deps)) };
}

/**
 * The override pins a run reads (R13.3): the `mise.toml` `--pins` names, else
 * `CHECKRIDE_PINS`, with each `[tools]` entry's version, or `null` when
 * neither names a file. A missing file, or an entry with no version, is a
 * usage error.
 */
function namedPins(flag: string | undefined, deps: CliDeps): { path: string; tools: ReadonlyMap<string, string> } | null {
  const path = namedFile('--pins', flag, PINS_ENV, deps);
  return path === null ? null : { path, tools: loadPinsFile(path) };
}

/**
 * The base a `--changed` run measures from, when one is named: `--base`, else
 * `CHECKRIDE_BASE` (an empty variable counts as unset). `null` when neither
 * names one, so the run falls back to the config's `changedBase`, then
 * `origin/main`, then `HEAD`. Whether the ref resolves is the run's to check.
 */
function namedBase(flag: string | undefined, deps: CliDeps): NamedBase | null {
  if (flag === '') throw new Error('--base was passed with no ref');
  if (flag !== undefined) return { ref: flag, from: '--base' };
  const variable = (deps.env ?? process.env)[BASE_ENV];
  return variable === undefined || variable === '' ? null : { ref: variable, from: BASE_ENV };
}

function asShape(value: string | undefined): Shape | undefined {
  if (value === undefined) return undefined;
  const shapes = [...new Set(Object.values(LANG_SHAPES).flat())];
  const hit = shapes.find((s) => s === value);
  if (hit === undefined) throw new Error(`invalid --shape '${value}' (expected ${shapes.join(' | ')})`);
  return hit;
}

function asLang(value: string | undefined): Lang | undefined {
  if (value === undefined) return undefined;
  if (value === 'ts' || value === 'go' || value === 'rust') return value;
  throw new Error(`invalid --lang '${value}' (expected ts | go | rust)`);
}

/**
 * Parse `--<flag> <a,b>` against the names `known`, such as the hooks or the
 * harnesses; an unknown one is a usage error naming the valid set, and the
 * flag the user actually typed.
 */
function asNames<T extends string>(value: string | undefined, flag: string, known: readonly T[]): T[] | undefined {
  return parseList(value, flag)?.map((name) => {
    const hit = known.find((k) => k === name);
    if (hit === undefined) throw new Error(`invalid --${flag} '${name}' (expected ${known.join(' | ')})`);
    return hit;
  });
}

/** Parse the single-valued `--harness <h>` on `gate`. */
function asHarness(value: string | undefined): HarnessName | undefined {
  const names = asNames(value, 'harness', HARNESS_NAMES);
  if (!names) return undefined;
  if (names.length !== 1) {
    throw new Error(`invalid --harness '${value}' (gate answers one harness at a time)`);
  }
  return names[0];
}

/** The new-project half of `init`'s flags: what to scaffold, and the names it carries. */
function newProjectArgs(values: { lang?: string; shape?: string; module?: string; name?: string; scope?: string; license?: string; author?: string }): Partial<InitOptions> {
  const lang = asLang(values.lang);
  const shape = asShape(values.shape);
  return {
    ...(lang ? { lang } : {}),
    ...(shape ? { shape } : {}),
    ...(values.module ? { module: values.module } : {}),
    ...(values.name ? { name: values.name } : {}),
    ...(values.scope ? { scope: values.scope } : {}),
    ...(values.license ? { license: values.license } : {}),
    ...(values.author ? { author: values.author } : {}),
  };
}

/** Which hooks to write and which to tear out, as `--hook`, `--no-hook` and `--remove-hook` say. */
function hookArgs(values: { hook?: string; 'no-hook': boolean; 'remove-hook'?: string }): Pick<AgentSetupOptions, 'hook' | 'hooks' | 'removeHooks'> {
  const hooks = asNames(values.hook, 'hook', HOOK_NAMES);
  const removeHooks = asNames(values['remove-hook'], 'remove-hook', HOOK_NAMES);
  // Writing and not writing the same hook has no coherent reading, and silently
  // picking one would leave the user's repo in the state they did not ask for.
  if (hooks && values['no-hook']) throw new Error("--hook and --no-hook can't go together: one names the hooks to write, the other writes none");
  const both = removeHooks?.filter((h) => hooks?.includes(h)) ?? [];
  if (both.length > 0) throw new Error(`'${both.join(', ')}' named by both --hook and --remove-hook`);
  return {
    ...(values['no-hook'] ? { hook: false } : {}),
    ...(hooks ? { hooks } : {}),
    ...(removeHooks ? { removeHooks } : {}),
  };
}

/** The flags `init` and `agent-setup` share, as options: the hooks, the harnesses they're for, and how the write goes. */
function setupArgs(values: Parameters<typeof hookArgs>[0] & { 'dry-run': boolean; harness?: string; force: boolean }): Omit<AgentSetupOptions, 'cwd' | 'stdout'> {
  const harnesses = asNames(values.harness, 'harness', HARNESS_NAMES);
  return {
    ...hookArgs(values),
    ...(values['dry-run'] ? { dryRun: true } : {}),
    ...(harnesses ? { harnesses } : {}),
    ...(values.force ? { force: true } : {}),
  };
}

/** Why `init` and `agent-setup` take no word: a path there reads as the project to write into. */
const WRITES_HERE = "this command writes into the current directory, so run it from the project it's for";

/** Parse `init` arguments into init options. */
export function parseInitArgs(argv: string[]): Partial<InitOptions> {
  const { rest } = detectCommand(argv);
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: INIT_OPTIONS });
  refuseWords(positionals, WRITES_HERE);
  const add = parseList(values.add, 'add');
  return {
    ...newProjectArgs(values),
    ...setupArgs(values),
    ...(values.baseline ? { baseline: true } : {}),
    ...(add ? { add } : {}),
  };
}

/** The output directory `--out` or `CHECKRIDE_OUT` named, as the option a command takes, or nothing. */
function outOption(flag: string | undefined, deps: CliDeps): { out?: string } {
  const out = namedOut(deps.cwd, flag, deps.env ?? process.env);
  return out === null ? {} : { out };
}

/**
 * The annotations a run writes, as the option it takes: `--annotate`, else
 * `CHECKRIDE_ANNOTATE` (an empty variable counts as unset), or nothing when
 * neither asks. A value it doesn't accept is a usage error. Nothing about the
 * environment switches it on, `GITHUB_ACTIONS` included.
 */
function annotateOption(flag: string | undefined, deps: CliDeps): { annotate?: AnnotateFormat } {
  const annotate = annotateFormat(flagOrVariable('--annotate', flag, ANNOTATE_ENV, deps.env ?? process.env));
  return annotate === null ? {} : { annotate };
}

/**
 * How a run shows its progress, as the option it takes: `--progress`, else
 * `CHECKRIDE_PROGRESS` (an empty variable counts as unset), and `log` where
 * the environment says the terminal can't redraw ({@link progressIn}). A
 * value it doesn't accept is a usage error.
 */
function progressOption(flag: string | undefined, deps: CliDeps): { progress: ProgressMode; faint: boolean } {
  const env = deps.env ?? process.env;
  // https://no-color.org: a NO_COLOR set to anything but empty asks for no styling.
  return { progress: progressIn(progressMode(flagOrVariable('--progress', flag, PROGRESS_ENV, env)), env), faint: (env['NO_COLOR'] ?? '') === '' };
}

/**
 * The step summary a run appends, as the option it takes: `--summary`, else
 * `CHECKRIDE_SUMMARY` (an empty variable counts as unset), with the file
 * `GITHUB_STEP_SUMMARY` names, or nothing when neither asks. A value it
 * doesn't accept is a usage error; an unset file is the run's to warn about.
 */
function stepSummaryOption(flag: string | undefined, deps: CliDeps): { stepSummary?: StepSummaryOption } {
  const env = deps.env ?? process.env;
  const format = stepSummaryFormat(flagOrVariable('--summary', flag, SUMMARY_ENV, env));
  if (format === null) return {};
  const file = env[STEP_SUMMARY_FILE_ENV];
  return { stepSummary: { format, file: file === undefined || file === '' ? null : file } };
}

/**
 * The name the config a command reads goes by, for the search above the
 * directory it was typed in: a named suite's, else the default; `null` when
 * `--config` or `CHECKRIDE_CONFIG` names the config, which no search finds,
 * or the suite's name is one the command will refuse.
 */
function configFileName(flags: { suite?: string | undefined; config?: string | undefined }, env: Readonly<Record<string, string | undefined>>): string | null {
  if (flagOrVariable('--config', flags.config, CONFIG_ENV, env) !== null) return null;
  const asked = flagOrVariable('--suite', flags.suite, SUITE_ENV, env);
  try {
    return asked === null ? DEFAULT_SUITE.configFile : suiteNamed(asked.value).configFile;
  } catch {
    return null;
  }
}

/** True when a directory above `cwd` holds a file named `fileName`: without one, nothing above could claim it, and git isn't asked. */
function configAbove(cwd: string, fileName: string): boolean {
  const top = workTree(cwd).given;
  for (let dir = resolve(cwd); dir !== top;) {
    dir = dirname(dir);
    if (hasMarker(join(dir, fileName))) return true;
  }
  return false;
}

/** Where a command runs: `deps` with the repo's root as its `cwd`, and the config that claimed the directory it was typed in, or `null` when it runs there. */
type Home = { deps: CliDeps; claim: Claim | null };

/**
 * Where a command typed in `deps.cwd` runs. Inside a local target, or beside
 * an included file, the directory isn't a repo of its own: the config that
 * claims it sits above, and the command runs from that config's directory,
 * so a developer in `web/` gets the repo's verdict and never a second one
 * keyed from the wrong root. The search stops at the git top level, and
 * with no git work tree there is none: the command reads the directory it
 * was typed in, as it always has. `env` is where the suite's variable is
 * read, which the gate leaves out.
 */
async function homeOf(deps: CliDeps, flags: { suite?: string | undefined; config?: string | undefined }, env: Readonly<Record<string, string | undefined>> = deps.env ?? process.env): Promise<Home> {
  const fileName = configFileName(flags, env);
  if (fileName === null || !configAbove(deps.cwd, fileName)) return { deps, claim: null };
  const top = await repoTopLevel(realGit(deps.cwd));
  const claim = top === null ? null : claimingConfig(deps.cwd, top, fileName);
  return claim === null ? { deps, claim } : { deps: { ...deps, cwd: claim.root }, claim };
}

/** Say on stderr which config a command typed in `typedIn` found above it, and `how` it runs because of it. */
function announceHome(home: Home, typedIn: string, how: string): void {
  if (home.claim === null) return;
  home.deps.stderr.write(`checkride: found ${relative(typedIn, home.claim.file)}, which claims this directory: ${how}, from ${home.claim.root}\n`);
}

/**
 * Where a command that acts on the whole repo runs, announced: `command`
 * typed inside a local target or beside an included file runs from the
 * repo's root, over everything, and says so.
 */
async function repoHome(command: string, deps: CliDeps, flags: { suite?: string | undefined; config?: string | undefined }, env?: Readonly<Record<string, string | undefined>>): Promise<Home> {
  const home = await homeOf(deps, flags, env);
  announceHome(home, deps.cwd, `running ${command} for the whole repo`);
  return home;
}

/**
 * The `--only` list of a run typed inside `claim`'s directory: the targets
 * the directory covers, or, when the run names its own, each of its tokens
 * read inside them. A target of the directory and a `<target>:<check>` of
 * one stand; a bare slot or custom check becomes that check in each of the
 * directory's targets that has it, named from `checks`, the repo's resolved
 * check names; and a token that selects nothing there is a usage error,
 * since the rest of the repo is run from its root.
 */
function narrowedOnly(only: readonly string[] | null | undefined, claim: Claim, checks: () => ReadonlySet<string>): string[] {
  if (only === null || only === undefined) return [...claim.targets];
  const inside = (token: string): string[] => {
    if (claim.targets.includes(token) || claim.targets.some((target) => token.startsWith(`${target}:`))) return [token];
    const names = checks();
    return claim.targets.map((target) => `${target}:${token}`).filter((name) => names.has(name));
  };
  return only.flatMap((token) => {
    const kept = inside(token);
    if (kept.length > 0) return kept;
    throw new Error(`--only ${token} selects nothing in ${claim.targets.join(', ')}, the targets this directory holds: run it from ${claim.root} for the rest of the repo`);
  });
}

async function dispatchRun(argv: string[], deps: CliDeps): Promise<number> {
  const { flags, config, base, out, defaults, pins, suite, annotate, summary, progress } = parseCliArgs(argv);
  const home = await homeOf(deps, { suite, config });
  const picked = pickConfig({ suite, config, defaults, discover: flags.discover === true }, home.deps, true);
  const changedBase = namedBase(base, deps);
  const layer = namedDefaults(defaults, deps, home.deps.cwd);
  const overrides = namedPins(pins, deps);
  // Inside a target, the run is the repo's own, narrowed to the targets the directory holds.
  const narrowed = home.claim === null ? {} : { only: narrowedOnly(flags.only, home.claim, () => repoCheckNames(home.deps.cwd, picked, layer)) };
  if (narrowed.only !== undefined) announceHome(home, deps.cwd, `running as --only ${narrowed.only.join(',')}`);
  const result = await runChecks({
    ...flags,
    ...narrowed,
    // A suite's name fixes its config, so only a named config carries a path to record.
    ...picked,
    ...(changedBase ? { base: changedBase } : {}),
    ...(layer ? { defaults: layer } : {}),
    ...(overrides ? { pins: overrides } : {}),
    ...outOption(out, deps),
    ...annotateOption(annotate, deps),
    ...stepSummaryOption(summary, deps),
    ...progressOption(progress, deps),
    cwd: home.deps.cwd,
    stdout: deps.stdout,
    stderr: deps.stderr,
  });
  return result.exitCode;
}

/** The name of every check the repo at `cwd` resolves, under the config and defaults a run there reads. */
function repoCheckNames(cwd: string, picked: Picked, layer: NamedConfig | null): ReadonlySet<string> {
  const config = picked.config ?? loadConfig(cwd, undefined, picked.suite.configFile);
  const checks = resolveChecks({ slots: SLOTS, adapters: ADAPTERS, config, cwd, suite: picked.suite, ...(layer ? { defaults: layer.config } : {}) });
  return new Set(checks.map(checkName));
}

/**
 * The config above that claims the directory `init` or `agent-setup` was typed
 * in, announced. Both write their files there all the same, and the checks
 * they name and run are the ones a run typed there runs.
 */
async function claimHere(deps: CliDeps): Promise<Claim | null> {
  // Neither reads a suite, or a variable that names a config, so neither does the search.
  const home = await homeOf(deps, {}, {});
  if (home.claim !== null) announceHome(home, deps.cwd, `reading the checks of ${home.claim.targets.join(', ')}`);
  return home.claim;
}

async function dispatchInit(argv: string[], deps: CliDeps): Promise<number> {
  const options = parseInitArgs(argv);
  // Where there's no config `init` writes one, which makes the directory a project of its own, so nothing above claims it.
  const claim = hasMarker(join(deps.cwd, DEFAULT_SUITE.configFile)) ? await claimHere(deps) : null;
  const result = await runInit({ ...options, cwd: deps.cwd, claim, stdout: deps.stdout, stderr: deps.stderr });
  return result.exitCode;
}

/**
 * The config `doctor` reads: the named one, else the repo's, with the targets
 * `--discover` proposes declared in memory (R13.2), or nothing to inject when
 * neither applies, so `doctor` reads the repo's own. A config that declares
 * its own targets keeps them, and stderr names them once as the reason (D73).
 */
async function doctorConfig(discover: boolean, named: CheckrideConfig | undefined, deps: CliDeps): Promise<{ config?: CheckrideConfig | null }> {
  if (!discover) return named ? { config: named } : {};
  const found = await discoverRun(deps.cwd, named ?? loadConfig(deps.cwd, warnOn(deps)), null);
  if (found.declared.length > 0) deps.stderr.write(`${declaredNote(found.declared)}\n`);
  return { config: found.config };
}

async function dispatchDoctor(argv: string[], deps: CliDeps): Promise<number> {
  const parsed = parseCliArgs(argv);
  const runOnly = runOnlyRefusal('doctor', parsed);
  if (runOnly !== null) throw new Error(runOnly);
  const { flags, config, out, defaults, pins, suite } = parsed;
  const home = await repoHome('doctor', deps, { suite, config });
  const picked = pickConfig({ suite, config, defaults, discover: flags.discover === true }, home.deps, true);
  const layer = namedDefaults(defaults, deps, home.deps.cwd);
  const overrides = namedPins(pins, deps);
  const result = await runDoctor({
    json: flags.json ?? false,
    suite: picked.suite,
    ...(await doctorConfig(flags.discover === true, picked.config, home.deps)),
    ...(layer ? { defaults: layer.config } : {}),
    ...(overrides ? { pins: overrides } : {}),
    ...(flags.staticOnly === true ? { staticOnly: true } : {}),
    ...outOption(out, deps),
    cwd: home.deps.cwd,
    stdout: deps.stdout,
    stderr: deps.stderr,
  });
  return result.exitCode;
}

/**
 * The flags only a run takes, though `fix` and `doctor` parse a run's flags:
 * each with the value it parsed to and why no other command takes it. The
 * variable behind each (`CHECKRIDE_ANNOTATE`, `CHECKRIDE_SUMMARY`, `CHECKRIDE_PROGRESS`) is the run's alone too: no other
 * command reads it, so one a CI job sets for every step is ignored there
 * without a word.
 */
const RUN_ONLY: readonly (readonly [flag: string, given: (parsed: ReturnType<typeof parseCliArgs>) => boolean, why: string])[] = [
  ['--annotate', (parsed) => parsed.annotate !== undefined, 'only a run has findings to annotate'],
  ['--summary', (parsed) => parsed.summary !== undefined, 'only a run has a verdict to summarize'],
  ['--progress', (parsed) => parsed.progress !== undefined, "only a run draws its checks' progress"],
];

/** Why `command` refuses the run-only flag `parsed` carries, or `null` when it carries none. */
function runOnlyRefusal(command: string, parsed: ReturnType<typeof parseCliArgs>): string | null {
  const refused = RUN_ONLY.find(([, given]) => given(parsed));
  return refused === undefined ? null : `${command} doesn't take ${refused[0]}: ${refused[2]}`;
}

/**
 * Why `fix` refuses the consumer flag `parsed` carries, or `null` when it
 * carries none. Each would change which files the fixers rewrite or with
 * which tool, and a fixer writes into the repo, so each is a usage error
 * rather than a flag `fix` takes and ignores, as it does the run flags 0.14
 * accepted. The variables behind them (`CHECKRIDE_PINS`, `CHECKRIDE_DEFAULTS`,
 * `CHECKRIDE_OUT`, `CHECKRIDE_BASE`, `CHECKRIDE_ANNOTATE`, `CHECKRIDE_SUMMARY`) aren't read here at all.
 */
function fixRefusal(parsed: ReturnType<typeof parseCliArgs>): string | null {
  const given: readonly (readonly [boolean, string, string])[] = [
    [parsed.flags.staticOnly === true, '--static-only', "fixers rewrite files and can load the repo's code"],
    [parsed.flags.discover === true, '--discover', 'fixers run over the targets the config declares'],
    [parsed.base !== undefined, '--base', 'fixers rewrite the repo as it stands'],
    [parsed.out !== undefined, '--out', 'fix writes no artifacts'],
    [parsed.defaults !== undefined, '--defaults', "fixers are the ones the repo's own config picks"],
    [parsed.pins !== undefined, '--pins', 'fixers run each tool the repo pins'],
  ];
  const refused = given.find(([on]) => on);
  return refused === undefined ? null : `fix doesn't take ${refused[1]}: ${refused[2]}`;
}

async function dispatchFix(argv: string[], deps: CliDeps): Promise<number> {
  const parsed = parseCliArgs(argv);
  const refusal = runOnlyRefusal('fix', parsed) ?? fixRefusal(parsed);
  if (refusal !== null) throw new Error(refusal);
  const { flags } = parsed;
  const home = await repoHome('fix', deps, parsed);
  const result = await runFix({ ...flags, ...pickConfig(parsed, home.deps), cwd: home.deps.cwd, stderr: deps.stderr });
  return result.exitCode;
}

async function dispatchBaseline(argv: string[], deps: CliDeps): Promise<number> {
  const { rest } = detectCommand(argv);
  if (rest[0] === 'diff') return dispatchBaselineDiff(rest.slice(1), deps);
  // `baseline` takes only `--versions`, `--only`, `--skip`, `--config` and
  // `--out` and no positionals, so a stray flag (for example a typo) or a
  // `diff` that isn't first throws ERR_PARSE_ARGS_* → runCli's catch maps it
  // to exit 2, rather than rewriting the file. It is the repo's explicit
  // write, so it writes the baseline at the repo root wherever the config
  // lives and wherever the artifacts go.
  const { values } = parseArgs({ args: rest, options: BASELINE_OPTIONS });
  const only = parseList(values.only, 'only');
  const skip = parseList(values.skip, 'skip');
  const home = await repoHome('baseline', deps, values);
  const options = {
    ...pickConfig(values, home.deps),
    ...outOption(values.out, deps),
    ...(only !== null ? { only } : {}),
    ...(skip !== null ? { skip } : {}),
    cwd: home.deps.cwd,
    stdout: deps.stdout,
    stderr: deps.stderr,
  };
  const result = values.versions ? await runBaselineVersions(options) : await runBaseline(options);
  return result.exitCode;
}

/**
 * What says which files a baseline is spread over, for a command that reads
 * no check: its suite, and the config file `--config` or `CHECKRIDE_CONFIG`
 * named, by its path. The file is left unread here, since the command falls
 * back to the root baseline file on a config it can't read, where a named
 * file that is missing is still a usage error, and so is one beside a suite.
 */
function baselineFilesOf(flags: { suite?: string | undefined; config?: string | undefined }, deps: CliDeps): { suite: Suite; configPath?: string } {
  const named = flagOrVariable('--config', flags.config, CONFIG_ENV, deps.env ?? process.env);
  const suite = suiteOf(flags.suite, deps, deps.cwd, named === null ? [] : [named.from]);
  const path = namedFile('--config', flags.config, CONFIG_ENV, deps);
  return path === null ? { suite } : { suite, configPath: path };
}

/** `baseline diff [<ref>] [--json] [--fail-on-added]`: at most one positional, the ref. */
async function dispatchBaselineDiff(args: string[], deps: CliDeps): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: BASELINE_DIFF_OPTIONS });
  if (positionals.length > 1) throw new Error(`baseline diff takes one ref, got ${positionals.length}: ${positionals.join(' ')}`);
  const [ref] = positionals;
  const home = await repoHome('baseline diff', deps, values);
  const result = await runBaselineDiff({
    cwd: home.deps.cwd,
    stdout: deps.stdout,
    stderr: deps.stderr,
    json: values.json,
    failOnAdded: values['fail-on-added'],
    ...baselineFilesOf(values, home.deps),
    ...(ref !== undefined ? { ref } : {}),
  });
  return result.exitCode;
}

/** `--depth <n>`; absent → the history walk uses its default. */
export function parseDepth(value: string | undefined): number | undefined {
  return parsePositiveInt(value, 'recover: invalid --depth');
}

async function dispatchRecover(argv: string[], deps: CliDeps): Promise<number> {
  const { rest } = detectCommand(argv);
  // No positionals: a stray token throws ERR_PARSE_ARGS_* → exit 2.
  const { values } = parseArgs({ args: rest, options: RECOVER_OPTIONS });
  const depth = parseDepth(values.depth);
  const home = await repoHome('recover', deps, values);
  const result = await runRecover({
    cwd: home.deps.cwd,
    stdout: deps.stdout,
    stderr: deps.stderr,
    ...(values.pick !== undefined ? { pick: values.pick } : {}),
    ...(values.exact ? { exact: true } : {}),
    ...(values['dry-run'] ? { dryRun: true } : {}),
    ...(depth !== undefined ? { depth } : {}),
    ...(values.json ? { json: true } : {}),
    ...baselineFilesOf(values, home.deps),
  });
  return result.exitCode;
}

/**
 * Refuse a `target add` typed inside a local target. That target's file can't
 * hold targets, so the next run would refuse what this wrote, and a config
 * written further down would make its directory a project of its own. An
 * included file does hold targets, so beside one the new target goes there.
 */
async function refuseInsideLocal(deps: CliDeps): Promise<void> {
  // `target add` reads no suite and no variable that names a config, so neither does the search.
  const { claim } = await homeOf(deps, {}, {});
  if (typeof claim?.local !== 'string') return;
  throw new Error(`target add: this directory is inside the local target ${claim.local}, whose file can't declare targets: run it from ${claim.root}, with --root relative to it`);
}

/** `target add <name> --lang <pack> --root <dir> …`: the one subcommand, the name its one positional. */
async function dispatchTarget(argv: string[], deps: CliDeps): Promise<number> {
  const { rest } = detectCommand(argv);
  if (rest[0] !== 'add') throw new Error(`target takes one subcommand, add (got ${rest[0] === undefined ? 'none' : JSON.stringify(rest[0])})`);
  const { values, positionals } = parseArgs({ args: rest.slice(1), allowPositionals: true, options: TARGET_ADD_OPTIONS });
  const [name, ...extra] = positionals;
  if (name === undefined || extra.length > 0) throw new Error(`target add takes one target name, got ${positionals.length}`);
  if (values.lang === undefined || values.root === undefined) throw new Error('target add needs --lang <pack> and --root <dir>');
  const add = parseList(values.add, 'add');
  await refuseInsideLocal(deps);
  const result = await runTargetAdd({
    cwd: deps.cwd,
    stdout: deps.stdout,
    name,
    lang: values.lang,
    root: values.root,
    ...(add !== null ? { add } : {}),
    ...(values['root-name'] !== undefined ? { rootName: values['root-name'] } : {}),
    dryRun: values['dry-run'],
  });
  return result.exitCode;
}

async function dispatchAgentSetup(argv: string[], deps: CliDeps): Promise<number> {
  const { rest } = detectCommand(argv);
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: AGENT_SETUP_OPTIONS });
  refuseWords(positionals, WRITES_HERE);
  const result = await runAgentSetup({ ...setupArgs(values), cwd: deps.cwd, claim: await claimHere(deps), stdout: deps.stdout });
  return result.exitCode;
}

/**
 * Parse `hooks <add|remove> [a,b]` into options.
 *
 * The hook names are a positional rather than a flag: the command exists to do
 * one thing to a named set, and `checkride hooks remove protect` reads the way
 * the user thinks about it. An unknown action or name is a usage error naming
 * the valid set, the same rule `--hook` follows.
 */
export function parseHooksArgs(argv: string[]): HooksOptions {
  const { rest } = detectCommand(argv);
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: HOOKS_OPTIONS });
  const [action, ...names] = positionals;
  if (action !== 'add' && action !== 'remove') {
    throw new Error(`hooks: expected 'add' or 'remove'${action === undefined ? '' : `, got '${action}'`}`);
  }
  // Only parse a list that is actually there: an empty one is not a malformed
  // `--hook`, it is "no names given", which `runHooks` answers per action.
  const hooks = names.length > 0 ? asNames(names.join(','), 'hook', HOOK_NAMES) : undefined;
  const harnesses = asNames(values.harness, 'harness', HARNESS_NAMES);
  return {
    action,
    ...(hooks ? { hooks } : {}),
    ...(harnesses ? { harnesses } : {}),
    ...(values['dry-run'] ? { dryRun: true } : {}),
  };
}

/**
 * The root of the repo the directory `hooks` was typed in is part of, whose
 * package manager and pins a hook runs checkride through. A config above that
 * can't be read stops `add`, as it stops `agent-setup`, and never `remove`,
 * which then goes by the directory alone: nothing should hold a hook in place.
 */
async function hooksTop(action: HooksOptions['action'], deps: CliDeps): Promise<string> {
  try {
    return (await homeOf(deps, {}, {})).deps.cwd;
  } catch (error) {
    if (action === 'remove') return deps.cwd;
    throw error;
  }
}

async function dispatchHooks(argv: string[], deps: CliDeps): Promise<number> {
  const options = parseHooksArgs(argv);
  const result = await runHooks({ ...options, cwd: deps.cwd, top: await hooksTop(options.action, deps), stdout: deps.stdout });
  return result.exitCode;
}

/**
 * Where the gate runs, or why the config above, which would say, can't be
 * read. That is a verdict in the hook's protocol, as it is for a config beside
 * the hook, and never a usage error, which Cursor reads as a broken hook. The
 * suite is the flag's alone, as it is for the verdict: `CHECKRIDE_SUITE`
 * doesn't reach it.
 */
async function gateHome(deps: CliDeps, flags: { suite?: string | undefined }): Promise<{ cwd: string; problem?: string }> {
  try {
    const home = await repoHome('the gate', deps, flags, {});
    return { cwd: home.deps.cwd };
  } catch (error) {
    return { cwd: deps.cwd, problem: errorMessage(error) };
  }
}

async function dispatchGate(argv: string[], deps: CliDeps): Promise<number> {
  const { rest } = detectCommand(argv);
  const { values } = parseArgs({ args: rest, allowPositionals: true, options: GATE_OPTIONS });
  const harness = asHarness(values.harness);
  const result = await runGate({
    ...(await gateHome(deps, values)),
    hookCwd: deps.cwd,
    ifDirty: values['if-dirty'],
    stdout: deps.stdout,
    stderr: deps.stderr,
    ...(harness ? { harness } : {}),
    // The flag alone, as given: the gate's verdict is the default suite's whatever
    // CHECKRIDE_SUITE holds, and a name it can't gate is a verdict in the hook's
    // protocol, which `runGate` gives, not a usage error.
    ...(values.suite !== undefined ? { suite: values.suite } : {}),
  });
  return result.exitCode;
}

async function dispatchProtect(argv: string[], deps: CliDeps): Promise<number> {
  const { rest } = detectCommand(argv);
  const { values } = parseArgs({ args: rest, allowPositionals: true, options: PROTECT_OPTIONS });
  const result = await runProtect({
    cwd: deps.cwd,
    stdout: deps.stdout,
    stderr: deps.stderr,
    ...(values.harness !== undefined ? { harness: values.harness } : {}),
    ...(deps.env ? { env: deps.env } : {}),
    ...(deps.stdin ? { stdin: deps.stdin } : {}),
  });
  return result.exitCode;
}

/**
 * The reader commands' arguments: the repo to read, which is the optional
 * path or the directory `command` was typed in, or the root of the repo that
 * directory belongs to ({@link repoHome}); the output directory `--out` or
 * `CHECKRIDE_OUT` named, resolved against the working directory (`null` for
 * the repo's own `.check/`); and the suite `--suite` or `CHECKRIDE_SUITE`
 * named, of the repo being read (`null` for the default one, which is the
 * default suite). `triage` runs the repo's check, so a variable or a `check`
 * script flag a suite can't run beside is a usage error here, before anything
 * starts.
 */
async function readerArgs(command: 'triage' | 'qa', argv: string[], deps: CliDeps): Promise<{ cwd: string; out: string | null; suite: Suite }> {
  const { rest } = detectCommand(argv);
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: READER_OPTIONS });
  refuseWords(positionals.slice(1), 'it reads one repo, named by its path, and the whole of it');
  const named = positionals[0] ?? deps.cwd;
  const home = await repoHome(command, { ...deps, cwd: resolve(deps.cwd, named) }, values);
  const cwd = home.claim?.root ?? named;
  const repo = resolve(deps.cwd, cwd);
  const env = deps.env ?? process.env;
  // A reader that starts a run refuses, itself, what would make that run a usage error beside a suite.
  // Asked only once a suite is named, since only then is there anything to refuse.
  const asked = flagOrVariable('--suite', values.suite, SUITE_ENV, env) !== null;
  const conflicts = command === 'triage' && asked ? suiteRunConflicts(repo, env) : [];
  return { cwd, out: namedOut(deps.cwd, values.out, env), suite: suiteOf(values.suite, deps, repo, conflicts) };
}

async function dispatchTriage(argv: string[], deps: CliDeps): Promise<number> {
  const { cwd, out, suite } = await readerArgs('triage', argv, deps);
  const report = await triage(cwd, realEnv, out, suite);
  deps.stdout.write(`${renderTriage(report)}\n`);
  return 0;
}

async function dispatchQa(argv: string[], deps: CliDeps): Promise<number> {
  const { cwd, out, suite } = await readerArgs('qa', argv, deps);
  const report = await qaExtract(cwd, Date.now, out, suite);
  deps.stdout.write(`${renderQa(report)}\n`);
  return 0;
}

const DISPATCH: Record<string, (a: string[], d: CliDeps) => Promise<number>> = {
  run: dispatchRun,
  init: dispatchInit,
  doctor: dispatchDoctor,
  fix: dispatchFix,
  baseline: dispatchBaseline,
  recover: dispatchRecover,
  target: dispatchTarget,
  'agent-setup': dispatchAgentSetup,
  hooks: dispatchHooks,
  gate: dispatchGate,
  protect: dispatchProtect,
  triage: dispatchTriage,
  qa: dispatchQa,
};

/** Every command name in the dispatch table — the truth the site currency tests assert against. */
export const CLI_COMMANDS: readonly string[] = Object.keys(DISPATCH);

/** Dispatch a CLI invocation; returns the process exit code. */
export async function runCli(argv: string[], deps: CliDeps): Promise<number> {
  const { command } = detectCommand(argv);
  if (argv.includes('--help') || argv.includes('-h')) {
    deps.stdout.write(commandHelp(command));
    return 0;
  }
  if (argv.includes('--version') || argv.includes('-V')) {
    deps.stdout.write(`${packageVersion()}\n`);
    return 0;
  }

  // Its own names only: every object inherits a `constructor`, which is no command.
  const handler = Object.hasOwn(DISPATCH, command) ? DISPATCH[command] : undefined;
  if (!handler) {
    deps.stderr.write(`checkride: unknown command '${command}'.\nRun \`checkride --help\` for usage.\n`);
    return 2;
  }
  try {
    return await handler(argv, deps);
  } catch (err) {
    if (errorCode(err)?.startsWith('ERR_PARSE_ARGS')) {
      deps.stderr.write(`checkride: ${firstSentence(errorMessage(err))}\nRun \`checkride --help\` for usage.\n`);
    } else {
      deps.stderr.write(`checkride: ${errorMessage(err)}\n`);
    }
    return 2;
  }
}

/**
 * True when this module is the process entry point — invoked as a command, not
 * imported. Package managers expose the bin as a symlink
 * (`node_modules/.bin/checkride` → `../checkride/dist/cli.js`), so
 * `process.argv[1]` is the symlink path while `import.meta.url` resolves to the
 * real target. The comparison must therefore be on real, symlink-resolved
 * paths: a naive URL equality check is false through the symlink, which would
 * silently no-op `pnpm exec checkride`, `npx checkride`, and the generated
 * `pnpm check` alias — the way every consumer actually runs it.
 */
function isEntryPoint(): boolean {
  // The binary is one bundle with this module as its main: there is no other entry point to be.
  if (runtime().main) return true;
  const invokedPath = process.argv[1];
  if (invokedPath === undefined) return false;
  try {
    return realpathSync(invokedPath) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  // Reap through `killLiveChecks`, which also latches the run so no new check starts while it dies.
  dieCleanOnSignals(killLiveChecks);
  survivePipeClose([process.stdout, process.stderr]);
  const code = await runCli(process.argv.slice(2), {
    cwd: process.cwd(),
    stdout: process.stdout,
    stderr: process.stderr,
    env: process.env,
  });
  await exitWhenFlushed(code, [process.stdout, process.stderr]);
}
