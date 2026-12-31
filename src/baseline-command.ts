/**
 * The `checkride baseline` command.
 *
 * Runs the normal pipeline, fingerprints every fingerprintable slot's raw output
 * via the per-adapter parsers, and writes the result to
 * `checkride.baseline.json` at repo root — beside `checkride.config.json`,
 * committed, NOT under the gitignored `.check/`. The file grandfathers a
 * repo's existing diagnostics so a baseline-aware run can subtract them and
 * fail only on genuinely new findings. A local target's keys go to the file
 * of that name at its own root, and every write here goes through the map of
 * those files (`./baseline/shards.ts`).
 *
 * Only slots whose adapter has a parser participate: a supported-but-clean
 * slot records an empty array (it opted in and had nothing to grandfather),
 * while a slot with no parser (go build, links, …) simply never appears —
 * exactly the "supported vs. unsupported" distinction the fingerprint
 * contract draws. The capture doesn't run such a slot at all, since its
 * output adds nothing. `--only` and `--skip` narrow it to the checks they
 * select, and every other check keeps the entry the file holds for it.
 * A supported slot whose check never reached a verdict (refused, timed out,
 * crashed), skipped itself or is opt-in, or whose tool stopped short of some
 * errors, keeps the keys the file already held for it, so a re-capture can't
 * empty a slot it never observed whole.
 * The fallow slots (dead/dupes/health) are fingerprintable, so `checkride
 * baseline` grandfathers their findings like any other. Running each check under
 * the resolved package manager and capturing raw
 * output is delegated to {@link runChecks}, so baseline fingerprints precisely
 * the bytes a normal run would.
 *
 * `checkride baseline --versions` runs the same pipeline and adds no key: it
 * moves each check's capture record to the copy its tool ran, and prunes the
 * keys that copy no longer reports, where that can't change a verdict
 * ({@link runBaselineVersions}).
 *
 * `checkride baseline diff [<ref>]` is the read-only side: what the
 * working-tree file grandfathers that `<ref>`'s committed copy didn't, and what
 * it dropped ({@link runBaselineDiff}).
 */

import type { Adapter, Slot } from './adapters.js';
import { isInside } from './artifacts/index.js';
import type { Baseline, BaselineEntry, Captured, Observation, RanWith, Recount, Rerecord, ShardChange, ShardsRead, Tally } from './baseline/index.js';
import {
  BASELINE_SCHEMA_VERSION,
  capturedRecord,
  captureShards,
  copyNamed,
  countGrandfathered,
  diffBaselines,
  EMPTY_BASELINE,
  entryFor,
  findingText,
  isFingerprintable,
  observedTally,
  readShards,
  readShardsAt,
  rehomeShards,
  reportVerdict,
  rerecordCopies,
  rerecordShards,
  shardMap,
  stoppedShortReason,
  treeAt,
  unwritableShard,
  withCaptured,
  withCounts,
  writeShards,
} from './baseline/index.js';
import type { CheckrideConfig } from './config.js';
import { resolveChecks, targetsDeclaredAt, targetsForBaseline } from './config.js';
import type { GitRunner } from './git.js';
import { realGit } from './git.js';
import type { CheckRun, CheckRunner, Out, RunnerOutcome, RunOptions, RunResult, SummaryCheck } from './orchestrator/index.js';
import { narrowedAway, NULL_OUT, resolveCommonOptions, runChecks, skippedItself, visibleKey } from './orchestrator/index.js';
import type { PackageManager } from './launch/index.js';
import { packToolchain } from './launch/index.js';
import type { Suite } from './suite.js';
import { DEFAULT_SUITE, suiteCommand } from './suite.js';
import { checkName } from './targets/index.js';

export type BaselineOptions = {
  cwd?: string;
  slots?: readonly Slot[];
  adapters?: readonly Adapter[];
  config?: CheckrideConfig | null;
  stdout?: Out;
  stderr?: Out;
  runner?: CheckRunner;
  /** Package manager to run under; detected from `cwd` when omitted. */
  pm?: PackageManager;
  /**
   * The output directory the capture run writes its artifacts to (`--out`,
   * `CHECKRIDE_OUT`). The baseline itself still lands at `cwd`'s root.
   */
  out?: string;
  /**
   * `--only` and `--skip`: run only the checks these tokens select, as a
   * run's do, and leave every other check's entry as the file holds it.
   */
  only?: string[] | null;
  skip?: string[] | null;
  /**
   * The named suite to capture (`--suite`, `CHECKRIDE_SUITE`), with `config`
   * holding its config: the capture runs its checks and writes its own
   * baseline file. Omitted, the default suite's.
   */
  suite?: Suite;
};


export type BaselineResult = { ok: boolean; exitCode: number; baseline: Baseline };

/**
 * The keys a capture records, per check. A capture run is never `--changed`,
 * so each check ran its declared args. Keys go under the check's name,
 * `<target>:<slot>` for a target's check, with its paths joined onto the
 * target's root and an absolute path made relative to the repo root, as a run
 * masks with them, read from the stream the adapter's parser declares.
 *
 * Each check it observed is counted: a key found more than once records how
 * many times, so it grandfathers that many findings and no more.
 *
 * A check whose adapter has a parser but whose run wasn't observed (a refusal,
 * timeout or crash — see `observedTally`) keeps the keys `previous` holds for
 * it, and their counts, or none, and stderr names it. Leaving it out instead
 * would write the file without it, which masks exactly what an empty entry
 * does: the capture would throw away debt the run never looked at.
 *
 * A check whose report counts findings its keys don't cover is recorded with
 * the keys it has, and stderr says what they miss, since no baseline masks
 * it: it stays red however many of its keys the file holds.
 */
function capturedSlots(runs: readonly CheckRun[], previous: Baseline | null, cwd: string, stderr: Out): Captures {
  const captures: Captures = { slots: {}, counts: {}, kept: new Set<string>() };
  const byName = new Map(runs.map((run) => [run.name, run]));
  for (const [name, tally] of observedChecks(runs, cwd)) {
    if (tally === null) {
      keepPrevious(name, previous, captures);
      stderr.write(`baseline: ${name} ${unobserved(byName.get(name), cwd)}, so it keeps its ${previous?.slots[name]?.length ?? 0} previous key(s)\n`);
      continue;
    }
    captures.slots[name] = [...tally.keys()].toSorted();
    if (tally.size > 0) captures.counts[name] = Object.fromEntries([...tally].filter(([, n]) => n >= 2));
    const untracked = untrackedBy(byName.get(name));
    if (untracked !== null) stderr.write(`baseline: ${name} has ${untracked}, so the baseline can't mask it and it stays red\n`);
  }
  return captures;
}

/**
 * Keep the previous keys of each check that skipped itself, by its
 * `skipExitCode`: it looked at nothing, as one that never reached a verdict
 * did. One checkride skipped has nothing left to look at, such as a bash
 * target whose last script is gone, so its keys go.
 */
function keepSkipped(checks: readonly SummaryCheck[], previous: Baseline | null, captures: Captures, stderr: Out): void {
  for (const check of checks) {
    if (!skippedItself(check) || !isFingerprintable(check.adapter ?? '')) continue;
    keepPrevious(check.name, previous, captures);
    stderr.write(`baseline: ${check.name} was skipped, so it keeps its ${previous?.slots[check.name]?.length ?? 0} previous key(s): ${check.reason ?? ''}\n`);
  }
}

/**
 * Keep the previous keys of each opt-in check the config still has, which a
 * capture of every check doesn't run: it looked at nothing of one either.
 * `--only` naming one captures it.
 */
function keepOptIn(options: BaselineOptions, cwd: string, suite: Suite, previous: Baseline | null, captures: Captures, stderr: Out): void {
  const { slots, adapters, config } = quietContext(options, cwd, suite);
  for (const check of resolveChecks({ slots, adapters, config, cwd, suite })) {
    const name = checkName(check);
    const keys = previous?.slots[name];
    if (keys === undefined || !check.optIn || Object.hasOwn(captures.slots, name) || !isFingerprintable(check.adapter?.name ?? '')) continue;
    keepPrevious(name, previous, captures);
    stderr.write(`baseline: ${name} is opt-in, so it wasn't run and keeps its ${keys.length} previous key(s); capture it with \`${suiteCommand('checkride baseline', suite)} --only ${name}\`\n`);
  }
}

/**
 * What a run's keys miss of the findings its report counts, in its report
 * verdict's words, or `null`: they cover each one, or its exit code is its
 * verdict, so there is no count to miss.
 */
function untrackedBy(run: CheckRun | undefined): string | null {
  const verdict = run === undefined ? null : reportVerdict(run.adapter.name);
  if (run === undefined || verdict === null) return null;
  return verdict(findingText(run.adapter.name, run.outcome), null, run.root).untracked ?? null;
}

/** Why the tool `run` ran stopped short of some of its errors, in its parser's words, or `null`: it reached them all, or there's no verdict to ask about. */
export function stoppedShort(run: CheckRun | undefined, cwd: string): string | null {
  if (run === undefined || run.outcome.exit_code === -1) return null;
  return stoppedShortReason(run.adapter.name, run.outcome, [run.adapter.command, ...run.adapter.args], run.root, cwd);
}

/**
 * Why a capture observed nothing of a check's run: its tool stopped short of
 * some errors, in its parser's words, or the run never reached a verdict.
 */
function unobserved(run: CheckRun | undefined, cwd: string): string {
  const short = stoppedShort(run, cwd);
  return short === null ? "didn't run to a verdict (refused, timed out or crashed)" : `didn't reach every error (${short})`;
}

/** What a capture records: each check's keys and their counts, and the checks it kept from the previous file. */
type Captures = { slots: Record<string, string[]>; counts: Record<string, Record<string, number>>; kept: Set<string> };

/** Keep a check the capture didn't observe as `previous` held it: its keys, and their counts if it counted them. */
function keepPrevious(name: string, previous: Baseline | null, captures: Captures): void {
  const keys = previous?.slots[name];
  const counts = previous?.counts?.[name];
  if (keys !== undefined) captures.slots[name] = keys;
  if (counts !== undefined) captures.counts[name] = counts;
  captures.kept.add(name);
}

/**
 * What a capture run observed of each check whose adapter has a parser, by
 * check name: the keys it reported, with how many findings share each, keyed
 * as a run masks with them, or `null` for a check that didn't run to a
 * verdict (see `observedTally`).
 */
export function observedChecks(runs: readonly CheckRun[], cwd: string): Map<string, Tally | null> {
  const observed = new Map<string, Tally | null>();
  for (const { adapter, outcome, name, root } of runs) {
    if (isFingerprintable(adapter.name)) observed.set(name, observedTally(adapter.name, outcome, [adapter.command, ...adapter.args], root, cwd));
  }
  return observed;
}

/**
 * How each check `slots` holds was captured: the pin source and version its
 * summary entry records, for a check this run observed, and the previous
 * record for one it `kept`, whose keys it didn't capture either. A check
 * whose tool resolved through no pin source records nothing.
 */
function capturedWith(
  slots: Readonly<Record<string, string[]>>,
  kept: ReadonlySet<string>,
  checks: readonly SummaryCheck[],
  previous: Baseline | null,
): Record<string, Captured> {
  const byName = new Map(checks.map((c) => [c.name, c]));
  const captured: Record<string, Captured> = {};
  for (const name of Object.keys(slots)) {
    const entry = kept.has(name) ? previous?.captured_with?.[name] : capturedFrom(byName.get(name));
    if (entry !== undefined) captured[name] = entry;
  }
  return captured;
}

/** The capture record a summary entry gives, or none for a check that resolved through no pin source. */
function capturedFrom(check: SummaryCheck | undefined): Captured | undefined {
  return check === undefined ? undefined : capturedRecord(check);
}

/** The baseline a capture writes: its keys, how each check's were captured when any check records it, and their counts. */
function capturedBaseline(captures: Captures, captured: Record<string, Captured>): Baseline {
  return { schema_version: BASELINE_SCHEMA_VERSION, slots: captures.slots, ...withCaptured(captured), ...withCounts(captures.counts) };
}

/** The `--only` and `--skip` a capture selects with, each present only when given. */
function selectionOf(options: BaselineOptions): Pick<RunOptions, 'only' | 'skip'> {
  return { ...(options.only ? { only: options.only } : {}), ...(options.skip ? { skip: options.skip } : {}) };
}

/**
 * The run a capture makes. `json: false` so the run reports progress on
 * stderr and nothing on stdout: the baseline artifact is the file, so stdout
 * stays clean. `baseline: null` so it records the raw current diagnostics,
 * never masked or pruned by an existing baseline the run would otherwise pick
 * up, and prints no drift notice. `fingerprintableOnly` skips each check
 * whose output adds no key, and `--only` and `--skip` select as a run's do.
 */
function captureRun(options: BaselineOptions, cwd: string, stderr: Out): RunOptions {
  return {
    cwd,
    json: false,
    stderr,
    baseline: null,
    fingerprintableOnly: true,
    ...selectionOf(options),
    ...(options.slots !== undefined ? { slots: options.slots } : {}),
    ...(options.adapters !== undefined ? { adapters: options.adapters } : {}),
    ...(options.config !== undefined ? { config: options.config } : {}),
    ...(options.runner !== undefined ? { runner: options.runner } : {}),
    ...(options.pm !== undefined ? { pm: options.pm } : {}),
    ...(options.out !== undefined ? { out: options.out } : {}),
    ...(options.suite !== undefined ? { suite: options.suite } : {}),
    ...(options.stdout !== undefined ? { stdout: options.stdout } : {}),
  };
}

/** The flags that narrow a capture, as its messages name them, or `null` for a capture of every check. */
function narrowingFlags(options: BaselineOptions): string | null {
  const flags = [...(options.only ? ['--only'] : []), ...(options.skip ? ['--skip'] : [])];
  return flags.length === 0 ? null : flags.join(' and ');
}

/** The catalogue and the config the capture's run takes, the config composed as the run composes it, quietly, since the run says what there is to say about it. */
function quietContext(options: BaselineOptions, cwd: string, suite: Suite): ReturnType<typeof resolveCommonOptions> {
  return resolveCommonOptions({
    cwd,
    suite,
    stderr: NULL_OUT,
    ...(options.slots !== undefined ? { slots: options.slots } : {}),
    ...(options.adapters !== undefined ? { adapters: options.adapters } : {}),
    ...(options.config !== undefined ? { config: options.config } : {}),
  });
}

/**
 * The committed baseline's files, as the config the command runs with
 * spreads them: read in the form masking reads, or with each file's keys as
 * written.
 */
function committedShards(options: BaselineOptions, cwd: string, suite: Suite, form: 'current' | 'as-written'): ShardsRead {
  return readShards(cwd, shardMap(suite.baselineFile, quietContext(options, cwd, suite).config?.targets), form);
}

/**
 * Why `command` can't write the baseline `read` is of, or `null`: one of
 * its files, among several, couldn't be read, and no writer goes over a file
 * it couldn't read, since the working tree's copy is what `recover` restores
 * from.
 */
function unwritableProblem(command: string, read: ShardsRead, suite: Suite): string | null {
  const file = unwritableShard(read);
  if (file === undefined) return null;
  if (file.state === 'outside') return `${command}: ${file.file} resolves outside the repository, so it can't be read or written; make it a file of the repository's own`;
  return `${command}: ${file.file} can't be parsed, or comes from a newer checkride, and nothing writes over a baseline file it couldn't read; restore it with \`${suiteCommand('checkride recover', suite)}\`, or remove the file and run this again`;
}

/** Stop `command` before anything runs when it couldn't write one of the baseline's files ({@link unwritableProblem}). */
function refuseUnwritable(command: string, read: ShardsRead, suite: Suite): void {
  const problem = unwritableProblem(command, read, suite);
  if (problem !== null) throw new Error(problem);
}

/**
 * The committed baseline a narrowed capture merges into, each file's keys as
 * it holds them. A root file that can't be parsed stops the capture before
 * anything runs, since the checks the selection leaves out could keep none
 * of their keys, where a capture of every check replaces the file whole.
 */
function baselineToNarrow(options: BaselineOptions, cwd: string, flags: string, suite: Suite): ShardsRead {
  const file = suite.baselineFile;
  const read = committedShards(options, cwd, suite, 'as-written');
  refuseUnwritable(`baseline ${flags}`, read, suite);
  if (read.state === 'unparseable') {
    throw new Error(
      `baseline ${flags}: ${file} can't be parsed, or comes from a newer checkride, so the checks ${flags} leaves out couldn't keep their keys; restore it with \`${suiteCommand('checkride recover', suite)}\`, or capture every check with \`${suiteCommand('checkride baseline', suite)}\``,
    );
  }
  return read;
}

/**
 * `base` with each of `checks` taking the entry `from` holds for it, its keys,
 * counts and capture record, or none of them where `from` holds none, and
 * every other check keeping the entry `base` holds, byte for byte: what a
 * narrowed capture writes, and what `baseline --versions` writes once it has
 * re-recorded a check.
 */
function withEntriesOf(base: Baseline | null, from: Baseline, checks: ReadonlySet<string>): Baseline {
  const pick = <T>(record: Readonly<Record<string, T>> | undefined, taken: boolean): Record<string, T> =>
    Object.fromEntries(Object.entries(record ?? {}).filter(([check]) => checks.has(check) === taken));
  return {
    schema_version: BASELINE_SCHEMA_VERSION,
    slots: { ...pick(base?.slots, false), ...pick(from.slots, true) },
    ...withCaptured({ ...pick(base?.captured_with, false), ...pick(from.captured_with, true) }),
    ...withCounts({ ...pick(base?.counts, false), ...pick(from.counts, true) }),
  };
}

/** What a write says of one file it changed: the findings its checks named in `named` grandfather, or that it's gone. */
function wroteLine({ file, baseline }: ShardChange, named: readonly string[], kept: string): string {
  if (baseline === null) return `baseline: removed ${file}, whose target is no longer local: the root file holds its keys now`;
  const here = named.filter((name) => Object.hasOwn(baseline.slots, name));
  const findings = countGrandfathered(withEntriesOf(null, baseline, new Set(here)));
  return `baseline: wrote ${file} — ${findings} finding(s) across ${here.length > 0 ? here.join(', ') : '(no fingerprintable slots)'}${kept}`;
}

/**
 * Write a narrowed capture (`--only`, `--skip`): each check it recorded takes
 * its new entry in the file that owns it, and every other check, one the
 * selection left out or one that didn't run to a verdict, keeps the entry
 * `previous`, the files as written, hold for it. It writes nothing when it
 * recorded no check, and says so; stderr has already said why for each check
 * it ran.
 */
async function writeNarrowed(cwd: string, flags: string, previous: ShardsRead, captured: { captures: Captures; baseline: Baseline }, stderr: Out): Promise<Baseline> {
  const recorded = new Set(Object.keys(captured.captures.slots).filter((name) => !captured.captures.kept.has(name)));
  if (recorded.size === 0) {
    stderr.write(`\nbaseline: ${flags} recorded no check, so ${previous.map.root} is unchanged\n`);
    return previous.baseline ?? EMPTY_BASELINE;
  }
  const changes = rehomeShards(previous, captured.baseline, recorded);
  await writeShards(cwd, previous.map, changes);
  const baseline = withEntriesOf(previous.baseline, captured.baseline, recorded);
  stderr.write('\n');
  for (const change of changes) {
    const others = change.baseline === null ? 0 : Object.keys(change.baseline.slots).filter((name) => !recorded.has(name)).length;
    stderr.write(`${wroteLine(change, [...recorded], others > 0 ? `; ${others} other check(s) kept as they were` : '')}\n`);
  }
  return baseline;
}

/**
 * Run the pipeline and write the per-adapter fingerprint baseline to `cwd`.
 * The repo's explicit write: it writes the baseline's files where they sit
 * in the repo whatever config or output directory the run was given, each
 * check's keys in the file that owns them, and a key in any other file moves
 * home at once (`captureShards`). Under `--only` or `--skip` it rewrites
 * only the checks the capture recorded ({@link writeNarrowed}).
 */
export async function runBaseline(options: BaselineOptions): Promise<BaselineResult> {
  const cwd = options.cwd ?? process.cwd();
  const stderr = options.stderr ?? process.stderr;
  const flags = narrowingFlags(options);
  const suite = options.suite ?? DEFAULT_SUITE;
  const narrowedFrom = flags === null ? null : baselineToNarrow(options, cwd, flags, suite);
  const committed = committedShards(options, cwd, suite, 'current');
  refuseUnwritable('baseline', committed, suite);
  const result = await runChecks(captureRun(options, cwd, stderr));
  const previous = narrowedFrom === null ? committed.baseline : narrowedFrom.baseline;
  const captures = capturedSlots(result.runs, previous, cwd, stderr);
  keepSkipped(result.summary.checks, previous, captures, stderr);
  if (flags === null) keepOptIn(options, cwd, suite, previous, captures, stderr);
  const baseline = capturedBaseline(captures, capturedWith(captures.slots, captures.kept, result.summary.checks, previous));
  if (flags !== null) {
    // Read again: another capture, a pull or a run may have written an entry this one leaves alone while its checks ran.
    return { ok: true, exitCode: 0, baseline: await writeNarrowed(cwd, flags, baselineToNarrow(options, cwd, flags, suite), { captures, baseline }, stderr) };
  }
  const changes = captureShards(committed, baseline);
  await writeShards(cwd, committed.map, changes, committed);

  const slotNames = Object.keys(captures.slots);
  stderr.write('\n');
  for (const change of changes) stderr.write(`${wroteLine(change, slotNames, '')}\n`);

  return { ok: true, exitCode: 0, baseline };
}

export type BaselineVersionsOptions = BaselineOptions & {
  /**
   * The absolute path `config` was read from, when `--config` or
   * `CHECKRIDE_CONFIG` named one. A file outside `cwd` is refused: it can run
   * fewer checks, or other arguments, than the repo's own config, and prune
   * keys the repo's run still reports.
   */
  configPath?: string;
};

export type BaselineVersionsResult = BaselineResult & {
  /** What was done with each check the committed baseline holds, by check name. */
  results: Rerecord[];
  /** Whether the file was rewritten: true exactly when a check was re-recorded. */
  written: boolean;
};

/**
 * The committed baseline `--versions` re-records, read before anything runs,
 * or the usage error that stops it: a `--config` outside the repo, no file to
 * re-record, or one that can't be parsed.
 */
function committedForVersions(options: BaselineVersionsOptions, cwd: string, suite: Suite): ShardsRead & { baseline: Baseline } {
  const file = suite.baselineFile;
  const { configPath } = options;
  if (configPath !== undefined && !isInside(cwd, configPath)) {
    throw new Error(
      `baseline --versions: --config names ${configPath}, outside the repo, which can run fewer checks or other arguments than the repo's own config and prune keys its run still reports`,
    );
  }
  const read = committedShards(options, cwd, suite, 'current');
  refuseUnwritable('baseline --versions', read, suite);
  const { baseline } = read;
  if (baseline !== null) return { ...read, baseline };
  if (read.state === 'absent') throw new Error(`baseline --versions: there's no ${file} to re-record; capture one with \`${suiteCommand('checkride baseline', suite)}\``);
  throw new Error(`baseline --versions: ${file} can't be parsed, or comes from a newer checkride; restore it with \`${suiteCommand('checkride recover', suite)}\``);
}

/**
 * What the run observed of each check whose adapter has a parser: the keys it
 * reported, as a run masks them with the entry `held` has, and how its tool
 * ran, as its summary entry records it, with whether a pin chose the toolchain
 * it ran on, which only the run knows.
 */
function observations(result: RunResult, cwd: string, held: Baseline): Map<string, Observation> {
  const byName = new Map(result.summary.checks.map((c) => [c.name, c]));
  const tallies = observedChecks(result.runs, cwd);
  const observed = new Map<string, Observation>();
  for (const run of result.runs) {
    const tally = tallies.get(run.name);
    if (tally === undefined) continue;
    observed.set(run.name, { keys: tally === null ? null : againstEntry(run, tally, entryFor(held, run.name)), ran: ranWith(byName.get(run.name), run.outcome) });
  }
  return observed;
}

/**
 * The keys a run reported, read against its `entry` where its report is its
 * verdict: fallow's keeps a key an earlier release wrote for a finding still
 * there, and each one in a file it couldn't read whole.
 */
function againstEntry({ adapter, outcome, root }: CheckRun, tally: Tally, entry: BaselineEntry): Tally {
  return reportVerdict(adapter.name)?.(findingText(adapter.name, outcome), entry, root).findings ?? tally;
}

/** How a check's tool ran: its summary entry's record, and whether a pin chose the toolchain, from its run's outcome. */
function ranWith(check: SummaryCheck | undefined, outcome: RunnerOutcome): RanWith {
  const recorded = (check === undefined ? undefined : capturedRecord(check)) ?? {};
  return outcome.toolchain_pinned === undefined ? recorded : { ...recorded, toolchain_pinned: outcome.toolchain_pinned };
}

/** How a line names a check's tool, and its pack's toolchain, from the summary: its adapter, or the check's name when none ran. */
type ToolNames = ReadonlyMap<string, { tool: string; toolchain: string | undefined }>;

/** What a line says of a check left for a reason that names no copy, and of one with nothing to change: nothing. */
const LEFT_LINES: Readonly<Record<'unchanged' | 'not-run' | 'no-verdict', string | null>> = {
  unchanged: null,
  'not-run': "left: it didn't run",
  'no-verdict': "left: it didn't run to a verdict (refused, timed out or crashed)",
};

/** The line for a re-recorded check: the copy it was captured with, the one it ran, and the keys pruned. */
function rerecordedLine(r: Extract<Rerecord, { outcome: 'rerecorded' }>, tool: string, toolchain: string | undefined): string {
  const pruned = r.pruned > 0 ? `; ${r.pruned} key(s) pruned` : '';
  if (r.from === undefined) return `${r.check} recorded: ${tool} ${copyNamed(r.to, toolchain)}${pruned}`;
  return `${r.check} re-recorded: ${tool} ${copyNamed(r.from, toolchain)} → ${copyNamed(r.to, toolchain)}${pruned}`;
}

/** The line for a check left because no pin of the repo's chose its copy: its tool, or the toolchain it ran on. */
function unpinnedLine(r: Extract<Rerecord, { outcome: 'unpinned' }>, toolchain: string | undefined): string {
  if (r.ran.pin_source === undefined) return `${r.check} left: its tool resolved through no pin source`;
  if (r.ran.pin_source === 'path') return `${r.check} left: it ran an unpinned copy ${copyNamed(r.ran, toolchain)}`;
  return `${r.check} left: it ran on ${toolchain ?? 'its toolchain'} ${r.ran.toolchain_version ?? ''}, which no pin of the repo's chose; pin it, or run in the repo's dev shell`;
}

/** The line one result prints, or `null` for a check with nothing to change. */
function rerecordLine(r: Rerecord, names: ToolNames, suite: Suite): string | null {
  const { tool, toolchain } = names.get(r.check) ?? { tool: r.check, toolchain: undefined };
  if (r.outcome === 'rerecorded') return rerecordedLine(r, tool, toolchain);
  if (r.outcome === 'unpinned') return unpinnedLine(r, toolchain);
  if (r.outcome === 'new-keys') {
    return `${r.check} left: ${r.newKeys} key(s) new or found past their count under ${tool} ${copyNamed(r.ran, toolchain)}; fix them, or have a human review them and run \`${suiteCommand('checkride baseline', suite)}\``;
  }
  const left = LEFT_LINES[r.outcome];
  return left === null ? null : `${r.check} ${left}`;
}

/** Print a line for each check re-recorded or left, then what was written and the counts. */
function reportRerecords(stderr: Out, results: readonly Rerecord[], names: ToolNames, wrote: { files: readonly string[]; suite: Suite }): void {
  const file = wrote.suite.baselineFile;
  const files = wrote.files.join(' ');
  for (const r of results) {
    const line = rerecordLine(r, names, wrote.suite);
    if (line !== null) stderr.write(`baseline --versions: ${line}\n`);
  }
  const count = (outcomes: readonly Rerecord['outcome'][]): number => results.filter((r) => outcomes.includes(r.outcome)).length;
  const tally = `${count(['rerecorded'])} re-recorded, ${count(['not-run', 'no-verdict', 'new-keys', 'unpinned'])} left, ${count(['unchanged'])} unchanged`;
  stderr.write(
    wrote.files.length > 0
      ? `baseline --versions: wrote ${wrote.files.join(', ')}: ${tally}; review ${wrote.files.length === 1 ? 'it' : 'them'} with \`git diff ${files}\`\n`
      : `baseline --versions: ${file} is unchanged: ${tally}\n`,
  );
}

/**
 * `checkride baseline --versions`: run the pipeline as a capture does, then
 * re-record the copy each check's tool ran as, where that adds no key
 * (`rerecordCopies`), and write a file only when a check it holds was
 * re-recorded, in place: no key moves between files (`rerecordShards`).
 * Under `--only` or `--skip` only the checks they select run, and the rest
 * keep their entries.
 * The fix for a check a tool upgrade holds back from the ratchet, once the
 * repo pins the new copy, that a capture isn't: a capture would grandfather
 * whatever is new in the run too. Exits 0 whenever it ran; a usage error, a
 * missing or unparseable baseline included, throws, which `runCli` renders as
 * exit 2.
 */
export async function runBaselineVersions(options: BaselineVersionsOptions): Promise<BaselineVersionsResult> {
  const cwd = options.cwd ?? process.cwd();
  const stderr = options.stderr ?? process.stderr;
  const suite = options.suite ?? DEFAULT_SUITE;
  const committed = committedForVersions(options, cwd, suite);
  const result = await runChecks(captureRun(options, cwd, stderr));
  const rerecorded = rerecordCopies(committed.baseline, observations(result, cwd, committed.baseline));
  const { results } = rerecorded;
  // Every check it didn't re-record is written back as its file holds it, an
  // earlier release's key forms included, byte for byte, and a re-recorded
  // one stays in the file that holds it.
  const asWritten = readShards(cwd, committed.map, 'as-written');
  const moved = new Set(results.flatMap((r) => (r.outcome === 'rerecorded' ? [r.check] : [])));
  const changes = rerecordShards(asWritten, committed, rerecorded.baseline, moved);
  await writeShards(cwd, committed.map, changes, committed);
  const baseline = withEntriesOf(asWritten.baseline ?? committed.baseline, rerecorded.baseline, moved);
  const written = changes.length > 0;
  const names: ToolNames = new Map(result.summary.checks.map((c) => [c.name, { tool: c.adapter ?? c.name, toolchain: packToolchain(c.pack) }]));
  // A check `--only` or `--skip` left out keeps its entry, as one that didn't
  // run does, and goes unnamed, since the selection says why.
  const away = new Set(result.summary.checks.filter(narrowedAway).map((c) => c.name));
  stderr.write('\n');
  reportRerecords(stderr, results.filter((r) => !away.has(r.check)), names, { files: changes.map((c) => c.file), suite });
  return { ok: true, exitCode: 0, baseline, results, written };
}

export type BaselineDiffOptions = {
  cwd?: string;
  /** The ref to diff against; `HEAD` when omitted. */
  ref?: string;
  /** Print {@link BaselineDiff} as JSON instead of the Markdown report. */
  json?: boolean;
  /**
   * Exit 1 when the working tree grandfathers more than `ref` does: a key
   * `ref`'s copy lacks, or a key both hold counted more often.
   */
  failOnAdded?: boolean;
  stdout?: Out;
  /** Where `--fail-on-added` says why it failed; never the report itself. */
  stderr?: Out;
  /** The named suite whose baseline is diffed; the default suite's when omitted. */
  suite?: Suite;
  /**
   * The config whose targets say which files the baseline is spread over,
   * already loaded, or `configPath`, the file `--config` or
   * `CHECKRIDE_CONFIG` named. Either stands for both sides of the diff. With
   * neither, the repo's own config is read, and the one `ref` committed.
   */
  config?: CheckrideConfig | null;
  configPath?: string;
  /** Injectable for tests. */
  git?: GitRunner;
};

/** What `baseline diff --json` prints; the shape `docs/contract.md` promises. */
export type BaselineDiff = {
  ref: string;
  /** The full sha `ref` resolved to. */
  sha: string;
  /** Per check, the keys the working-tree file has and `ref`'s copy lacks. */
  added: Record<string, string[]>;
  /** Per check, the keys `ref`'s copy has and the working-tree file lacks. */
  removed: Record<string, string[]>;
  added_count: number;
  removed_count: number;
  /**
   * Per check, each key both copies hold whose count changed: how many
   * findings it grandfathers at `ref` and in the working tree, `null` for a
   * check captured before counts, which grandfathers any number.
   */
  recounted: Record<string, Record<string, Recount>>;
  recounted_count: number;
};

export type BaselineDiffResult = { ok: boolean; exitCode: number; diff: BaselineDiff };

/**
 * The working tree's baseline for a diff, every file of it, with whether
 * one config stands for both sides. A config that can't be read is said on
 * stderr, since the diff then compares the root file alone. A file that
 * can't be read is an error, as the root file's always was.
 */
function workingForDiff(options: BaselineDiffOptions, cwd: string, suite: Suite): { read: ShardsRead; oneConfig: boolean } {
  const declared = targetsForBaseline(cwd, suite, options);
  if (declared.problem !== null) {
    (options.stderr ?? process.stderr).write(`baseline diff: can't read the config (${declared.problem}), so it compares ${suite.baselineFile} alone\n`);
  }
  const read = readShards(cwd, shardMap(suite.baselineFile, declared.targets));
  for (const f of read.files) refuseUnread(f);
  return { read, oneConfig: declared.oneConfig };
}

/** Stop a diff on a working-tree file it can't read: one that can't be parsed, or that sits outside the repository. */
function refuseUnread({ file, state }: ShardsRead['files'][number]): void {
  if (state === 'unparseable') throw new Error(`baseline diff: ${file} in the working tree can't be parsed, or comes from a newer checkride`);
  if (state === 'outside') throw new Error(`baseline diff: ${file} in the working tree resolves outside the repository, so it can't be read`);
}

/**
 * Diff the working-tree baseline against the copy committed at `ref`, every
 * file of each: the working tree's as a run reads them, and `ref`'s for the
 * files its own config or the working tree's declares, so a key that moved
 * between files compares as the same key. A file
 * missing on either side reads as empty, so a ref from before the baseline
 * existed reports every current key as added. Without `failOnAdded` it exits
 * 0 whenever it ran, keys added or not: the diff is evidence for a reviewer.
 * With it, a key added or a count grown is exit 1, a verification failure,
 * and removals alone stay 0. A ref that names no commit, a missing git, or a
 * file that can't be parsed on either side throws, which `runCli` renders as
 * exit 2. A config that can't be read is no error: stderr says so, and the
 * diff compares what it can.
 */
export async function runBaselineDiff(options: BaselineDiffOptions): Promise<BaselineDiffResult> {
  const cwd = options.cwd ?? process.cwd();
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const ref = options.ref ?? 'HEAD';
  const suite = options.suite ?? DEFAULT_SUITE;
  const { read: current, oneConfig } = workingForDiff(options, cwd, suite);
  const tree = await treeAt(options.git ?? realGit(cwd), ref);
  const committed = await readShardsAt(tree, ref, current.map, oneConfig ? null : (read) => targetsDeclaredAt(read, suite.configFile));
  if (committed.unread !== null) {
    stderr.write(`baseline diff: can't read the config at ${ref} (${committed.unread}), so ${ref} is read for the files the working tree's config declares\n`);
  }
  const delta = diffBaselines(committed.baseline, current.baseline ?? EMPTY_BASELINE);
  const diff: BaselineDiff = {
    ref,
    sha: committed.sha,
    added: delta.restored,
    removed: delta.absent,
    added_count: delta.restoredCount,
    removed_count: delta.absentCount,
    recounted: delta.recounted,
    recounted_count: delta.recountedCount,
  };
  stdout.write(options.json ? `${JSON.stringify(diff, null, 2)}\n` : renderDiff(diff));
  if (options.failOnAdded !== true) return { ok: true, exitCode: 0, diff };
  const grown = grownCount(diff.recounted);
  if (diff.added_count === 0 && grown === 0) return { ok: true, exitCode: 0, diff };
  stderr.write(
    `baseline diff --fail-on-added: the working tree grandfathers more than ${ref}: ${diff.added_count} key(s) added, ${grown} counted more often\n`,
  );
  return { ok: false, exitCode: 1, diff };
}

/**
 * How many recounted keys grandfather more findings than they did at `ref`.
 * A `from` of `null` already grandfathered any number, so nothing grows from
 * it; a `to` of `null` grandfathers any number, so anything counted grows
 * into it; a drop is never growth.
 */
function grownCount(recounted: BaselineDiff['recounted']): number {
  let grown = 0;
  for (const keys of Object.values(recounted)) {
    for (const { from, to } of Object.values(keys)) if (grew(from, to)) grown += 1;
  }
  return grown;
}

/** Whether a key counted `from` at `ref` and `to` in the working tree grandfathers more now. */
function grew(from: number | null, to: number | null): boolean {
  if (from === null) return false;
  return to === null || to > from;
}

/**
 * The Markdown report: one section per check that changed, `+` for added
 * keys, `-` for removed, and `~` for a key whose count changed, `any` for a
 * check captured before counts.
 */
function renderDiff(diff: BaselineDiff): string {
  const lines = [`# checkride baseline diff: ${diff.ref} (${diff.sha.slice(0, 7)}) to the working tree`, ''];
  if (diff.added_count === 0 && diff.removed_count === 0 && diff.recounted_count === 0) {
    lines.push(`No keys added or removed since ${diff.ref}.`, '');
    return lines.join('\n');
  }
  lines.push(`${diff.added_count} key(s) added, ${diff.removed_count} removed${recountedNote(diff.recounted_count)}.`, '');
  const checks = new Set([...Object.keys(diff.added), ...Object.keys(diff.removed), ...Object.keys(diff.recounted)]);
  for (const check of [...checks].toSorted()) lines.push(...checkSection(diff, check));
  return lines.join('\n');
}

/** `, N recounted` for a diff whose counts changed, and nothing for one whose didn't. */
function recountedNote(n: number): string {
  return n === 0 ? '' : `, ${n} recounted`;
}

/** A key's count as the diff names it: the number, or `any` for a check captured before counts. */
function countNamed(n: number | null): string {
  return n === null ? 'any' : String(n);
}

/** One check's section of {@link renderDiff}, a control character in a key written as the file writes it. */
function checkSection(diff: BaselineDiff, check: string): string[] {
  const added = diff.added[check] ?? [];
  const removed = diff.removed[check] ?? [];
  const recounted = Object.entries(diff.recounted[check] ?? {});
  return [
    `## ${visibleKey(check)}: ${added.length} added, ${removed.length} removed${recountedNote(recounted.length)}`,
    '',
    ...added.map((key) => `+ ${visibleKey(key)}`),
    ...removed.map((key) => `- ${visibleKey(key)}`),
    ...recounted.map(([key, { from, to }]) => `~ ${visibleKey(key)} (${countNamed(from)} → ${countNamed(to)})`),
    '',
  ];
}
