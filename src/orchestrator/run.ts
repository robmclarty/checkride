/**
 * `runChecks` — the run entry point: resolve the context, validate the
 * selection, execute, ratchet the baseline on a fully observed run, write the
 * summary and digest, and report. The ratchet gate, the run record that shares
 * its partial-run test, and the red-run recover hint live here because only the
 * whole run can decide them.
 */

import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

import type { SummaryRead } from '../artifacts/index.js';
import { isInside, pruneDroppedTargets, SUMMARY_FILE } from '../artifacts/index.js';
import { writeFileAtomic } from '../atomic.js';
import type { ShardChange, Tally } from '../baseline/index.js';
import { copyNamed, countGrandfathered, historicalHint, movedShards, ratchet, ratchetShards, shardsOfOne, writeShards } from '../baseline/index.js';
import type { ResolvedCheck } from '../config.js';
import { configChangedBase, resolveChecks, targetsDeclaredAt, tsTargets } from '../config.js';
import { digestOf } from '../digest/index.js';
import type { ChangedBase, GitState } from '../git.js';
import { changedPaths, DEFAULT_BASE, GIT_STATE_TIMEOUT_MS, readGitState, realGit, repoTopLevel, resolveChangedBase } from '../git.js';
import { entryTextWith, resolveEntry } from '../launch/index.js';
import type { Suite } from '../suite.js';
import { suiteCommand, suiteFlags } from '../suite.js';
import type { Target } from '../targets/index.js';
import { checkName, declaredNote, discoverRun, findUnreached, unreachedLine } from '../targets/index.js';
import type { RedCheck } from './annotate.js';
import { annotateScope, annotationLines } from './annotate.js';
import type { RunContext } from './context.js';
import { resolveRunContext } from './context.js';
import { executeChecks, waveIndexes } from './execute.js';
import { finishOutputs, prepareOutputs } from './outputs.js';
import type { BoardRow, BoardStyle, Progress } from './progress.js';
import { progressOn, SILENT_PROGRESS, takesBoard } from './progress.js';
import { writeStepSummary } from './step-summary.js';
import type { BlankAwareOut } from './report.js';
import { blankAware, buildSummary, computeExitCode, nameWidth, narrowedEntries, reportSummary, writeLine } from './report.js';
import { selectChecks, skipUnchanged, validateSelection, withFileLists, withFingerprintableOnly, withGoPackages, withOdinPackage, withStaticOnly } from './select.js';
import { resetInterrupt } from './spawn.js';
import type { Drift, Out, RunOptions, RunResult, Summary, SummaryCheck, SummaryGit, SummaryRun, SummaryTarget } from './types.js';

/**
 * Why this run saw less than the full pipeline — an `--only`/`--skip`/
 * `--changed`/`--static-only` filter, a baseline capture's, or an early
 * `--bail` break — in the words {@link notePrunable} names it with, or `null`
 * for a run that saw all of it. The ratchet is gated off for these: an
 * unobserved diagnostic must not be mistaken for a fixed one. `--static-only`
 * is a consumer run as well, and a capture runs with no baseline, so neither
 * one's words reach that note.
 */
function partialCause(options: RunOptions, changed: boolean, brokeEarly: boolean): string | null {
  return PARTIAL_CAUSES.find(([, applies]) => applies({ options, changed, brokeEarly }))?.[0] ?? null;
}

/** What {@link partialCause} weighs: the run's options, whether it ran under `--changed`, and whether `--bail` stopped it. */
type RunShape = { options: RunOptions; changed: boolean; brokeEarly: boolean };

/** Each cause of a partial run, in the words it's named with, first match winning. */
const PARTIAL_CAUSES: readonly (readonly [string, (run: RunShape) => boolean])[] = [
  ['a run with --only', ({ options }) => (options.only ?? null) !== null],
  ['a run with --skip', ({ options }) => (options.skip?.length ?? 0) > 0],
  ['a run with --changed', ({ changed }) => changed],
  ['a run with --static-only', ({ options }) => options.staticOnly === true],
  ['a baseline capture', ({ options }) => options.fingerprintableOnly === true],
  ['a run --bail stopped early', ({ brokeEarly }) => brokeEarly],
];

/**
 * The summary's `run`: `partial`, as the ratchet just judged it, and each
 * selection or mode flag the run was given, so a narrowed run says so in the
 * artifact and not only on screen. A flag that wasn't given leaves no field.
 */
function runRecord(options: RunOptions, cwd: string, partial: boolean): SummaryRun {
  return {
    partial,
    ...(options.only ? { only: [...options.only] } : {}),
    ...(options.skip ? { skip: [...options.skip] } : {}),
    ...(options.include ? { include: [...options.include] } : {}),
    ...(options.all === true ? { all: true } : {}),
    ...(options.changed === true ? { changed: true } : {}),
    ...(options.staticOnly === true ? { static_only: true } : {}),
    ...(options.discover === true ? { discover: true } : {}),
    ...pathsRecord(options, cwd),
  };
}

/** The files and directory a run was pointed at, each as an absolute path, and nothing for one it wasn't. */
function pathsRecord(options: RunOptions, cwd: string): Pick<SummaryRun, 'config' | 'defaults' | 'pins' | 'out'> {
  return {
    ...(options.configPath !== undefined ? { config: resolve(cwd, options.configPath) } : {}),
    ...(options.defaults !== undefined ? { defaults: resolve(cwd, options.defaults.path) } : {}),
    ...(options.pins !== undefined ? { pins: resolve(cwd, options.pins.path) } : {}),
    ...(options.out !== undefined ? { out: resolve(cwd, options.out) } : {}),
  };
}

/**
 * The summary's `git`, or `null` when git couldn't say. Under `--changed` it
 * carries the base the run measured from, which has a sha whenever `HEAD`
 * named a commit, and so whenever there's a state to carry it.
 */
function gitRecord(state: GitState | null, base: ChangedBase | null): SummaryGit | null {
  if (state === null) return null;
  return base?.sha ? { ...state, base: { ref: base.ref, sha: base.sha } } : state;
}

/**
 * The summary's `targets`: each configured target in config order, or each
 * discovered one in discovery order, marked so, or `null` in implicit mode.
 */
function targetsRecord(targets: readonly Target[] | null, discovered: boolean): SummaryTarget[] | null {
  if (targets === null) return null;
  return targets.map(({ name, pack, root }) => ({ name, pack, root, ...(discovered ? { discovered: true as const } : {}) }));
}

/**
 * Why this run is a consumer run, shaped from outside the repo, or `null` when
 * it is the repo's own. A consumer run doesn't represent the repo's gate, so it
 * never rewrites `checkride.baseline.json`. A `--config` or `--out` inside the
 * repo is the repo speaking for itself, and ratchets as if no flag had been
 * passed; `--defaults` never is, wherever its file sits (R13.5).
 */
function consumerCause(options: RunOptions, cwd: string): string | null {
  if (options.defaults !== undefined) return '--defaults';
  if (options.discover === true) return '--discover';
  if (options.pins !== undefined) return '--pins';
  if (options.staticOnly === true) return '--static-only';
  if (options.configPath !== undefined && !isInside(cwd, resolve(cwd, options.configPath))) return '--config outside the repo';
  if (options.out !== undefined && !isInside(cwd, resolve(cwd, options.out))) return '--out outside the repo';
  return null;
}

/**
 * Say, for each check that ran another copy of its tool than its baseline
 * keys were captured with, and whose keys churned, what the baseline
 * recorded, what ran, and what the ratchet did: a run that ratchets held that
 * check's unseen keys back, and a partial or consumer run prunes nothing
 * anyway, so it counts none. The remedy is never a re-capture by whoever
 * reads it, since that would grandfather new debt along with the churn
 * ({@link driftRemedy}).
 */
function reportDrift(stderr: Out, drifts: readonly Drift[], run: { partial: boolean; consumer: string | null }, suite: Suite): void {
  const ratchets = !run.partial && run.consumer === null;
  for (const d of drifts) {
    const churn = driftChurn(d, ratchets);
    if (churn === null) continue;
    writeLine(
      stderr,
      `baseline: ${d.name} was captured with ${d.tool} ${copyNamed(d.captured, d.toolchain)}; this run used ${d.tool} ${copyNamed(d.ran, d.toolchain)}: ${churn}. ${driftRemedy(d, suite)}`,
    );
  }
}

/**
 * What a drift notice asks for. With new keys, a human's review: they may be
 * new debt, and only a capture adds a key. With none, the copy that ran can
 * be recorded with `checkride baseline --versions`, which adds no key, where
 * a pin of the repo's chose it ({@link unpinnedPart} says what has to be
 * pinned first).
 */
function driftRemedy(d: Drift, suite: Suite): string {
  const versions = suiteCommand('checkride baseline --versions', suite);
  const capturedCopy = 'Run under the copy the baseline was captured with';
  if (d.newKeys > 0) return `${capturedCopy}, or have a human review the new keys and re-capture.`;
  const unpinned = unpinnedPart(d);
  if (unpinned !== null) return `${capturedCopy}, or pin ${unpinned}, so \`${versions}\` can record it.`;
  return `${capturedCopy}, or, if this is the copy the repo means to run, record it with \`${versions}\`, which adds no key.`;
}

/**
 * What a drifted check's run has to pin before `--versions` records it: its
 * tool, when it came from `PATH` or no pin source, or the toolchain it ran
 * on, when the machine chose that; `null` when a pin of the repo's chose both.
 */
function unpinnedPart(d: Drift): string | null {
  if (d.ran.pin_source === undefined || d.ran.pin_source === 'path') return 'this one';
  return d.ran.toolchain_pinned === false ? `the ${d.toolchain ?? 'toolchain'} it ran on` : null;
}

/** A drifted check's churn as its notice counts it, or `null` when there's none to report. */
function driftChurn(d: Drift, ratchets: boolean): string | null {
  const parts = [...(d.newKeys > 0 ? [`${d.newKeys} new`] : []), ...(ratchets && d.heldBack > 0 ? [`${d.heldBack} held back from the ratchet`] : [])];
  return parts.length > 0 ? parts.join(', ') : null;
}

/**
 * On a fully observed run, prune grandfathered diagnostics now fixed
 * (shrink-only, atomic), in each baseline file on its own: a file is written
 * only when what it holds changes, so a key fixed in one local target leaves
 * every other file as it was. A key in a file that doesn't own its check
 * moves to the one that does on the way (`ratchetShards`). A baseline file
 * that changed while the run was going is left as it is now (`movedShards`). A consumer run
 * prunes nothing and says once why not, and only when there was something to
 * prune.
 */
async function maybeRatchet(
  ctx: RunContext,
  observed: ReadonlyMap<string, Tally>,
  restricted: boolean,
  consumer: string | null,
): Promise<void> {
  if (restricted) return;
  const changes = ratchetShards(ctx.shards, observed);
  if (changes.length === 0) return;
  if (consumer !== null) {
    if (!ctx.json) writeLine(ctx.stderr, `\nbaseline: not ratcheted, because a run with ${consumer} never writes ${changes.map((c) => c.file).join(', ')}`);
    return;
  }
  // The run read the baseline before its checks ran, minutes ago for a long
  // pipeline. Writing over a file that changed since would drop what changed.
  const moved = movedShards(ctx.cwd, ctx.shards);
  if (moved.length > 0) {
    if (!ctx.json) writeLine(ctx.stderr, `\nbaseline: not ratcheted, because ${moved.join(', ')} changed while the run was going; the next full run prunes`);
    return;
  }
  await writeShards(ctx.cwd, ctx.shards.map, changes);
  if (!ctx.json) writeLine(ctx.stderr, `\n${changes.map(ratchetedLine).join('\n')}`);
}

/** What the ratchet says of one file it changed: how many findings it grandfathers now, or that it's gone. */
function ratchetedLine({ file, baseline }: ShardChange): string {
  if (baseline === null) return `baseline: removed ${file}, whose target is no longer local: the root file holds its keys now`;
  return `baseline: ratcheted ${file} to ${countGrandfathered(baseline)} grandfathered finding(s)`;
}

/**
 * On a partial run of the repo's own, which never prunes, say how many
 * grandfathered findings the checks that read every file they cover no
 * longer report, a key's or one of a key's count, when there are any. A loop that only ever runs narrowed, as a
 * `"gate": { "changed": true }` agent loop does, otherwise never learns that
 * the baseline holds fixed debt, and a fix reverted inside it never shows.
 * The count is a floor: a check the run left out may hold fixed keys too.
 */
function notePrunable(ctx: RunContext, observed: ReadonlyMap<string, Tally>, narrowed: ReadonlySet<string>, cause: string): void {
  const { baseline } = ctx;
  if (!baseline || ctx.json) return;
  const whole = new Map([...observed].filter(([name]) => !narrowed.has(name)));
  const prunable = countGrandfathered(baseline) - countGrandfathered(ratchet(baseline, whole));
  if (prunable === 0) return;
  writeLine(
    ctx.stderr,
    `\nbaseline: not ratcheted, because ${cause} sees only part of the pipeline; a full run would prune at least ${prunable} grandfathered finding(s) these checks no longer report`,
  );
}

/**
 * Beneath the summary, a warning for each ts slot the run sat out for want of
 * a tool while configs for it sit in the packages below its target, which no
 * check reaches (#12). It changes no verdict, and a file list that can't be
 * read says nothing, since a warning must never break a run.
 */
async function reportUnreached(ctx: RunContext, selected: readonly ResolvedCheck[]): Promise<void> {
  const found = await findUnreached(ctx.cwd, tsTargets(selected), ctx.config?.unclaimed?.ignore ?? []).catch(() => []);
  for (const u of found) writeLine(ctx.stderr, `warning: ${unreachedLine(u)}`);
}

/** The named suite a run is of, as its summary records it, or `null` for the default suite. */
function suiteName(ctx: RunContext): string | null {
  return ctx.suite.name ?? null;
}

/**
 * A previous test run should not set the scale for today's lint-only run.
 * Match by full check name so two targets using the same tool stay separate.
 */
export function longestPreviousCheck(selected: readonly ResolvedCheck[], checks: readonly Pick<SummaryCheck, 'name' | 'skipped' | 'duration_ms'>[]): number {
  const names = new Set(selected.filter((r) => r.skip === null && r.adapter !== null).map(checkName));
  let longest = 0;
  for (const check of checks) {
    if (check.skipped || !names.has(check.name)) continue;
    if (Number.isSafeInteger(check.duration_ms) && check.duration_ms > longest) longest = check.duration_ms;
  }
  return longest;
}

/**
 * Print what a run says before its checks start, and open the progress they
 * report to. The progress opens last: a live board draws its rows as it
 * opens, and nothing else may print between them and the checks.
 */
function openProgress(base: RunContext, selected: readonly ResolvedCheck[], width: number, options: RunOptions, previous: SummaryRead): Progress {
  if (base.json) return SILENT_PROGRESS;
  writeLine(base.stderr, `\nRunning ${selected.length} check(s)${suiteWords(base)}...\n`);
  // `--bail` is fail-fast sequential; a `--concurrency > 1` passed alongside
  // is safe but moot, so say so once — not a usage error, the run just goes slow.
  if (base.bail && (options.concurrency ?? 0) > 1) {
    writeLine(base.stderr, '--concurrency ignored under --bail (fail-fast runs sequentially).');
  }
  const style: BoardStyle = { faint: options.faint ?? false };
  if (previous.state === 'ok' && usesBoard(base, options)) {
    style.previousMs = longestPreviousCheck(selected, previous.summary.checks);
  }
  return progressOn(base.stderr, options.progress ?? 'auto', boardRows(selected, base.bail), width, style);
}

function usesBoard(base: RunContext, options: RunOptions): boolean {
  return !base.json && options.progress !== 'log' && takesBoard(base.stderr);
}

/** A focused retry for the board. Leave it out when a short command would
 * lose a custom configuration or name something other than the checks that failed. */
function reportRetry(ctx: RunContext, options: RunOptions, checks: readonly SummaryCheck[]): void {
  if (!usesBoard(ctx, options)) return;
  if (options.configPath || options.out || options.fingerprintableOnly) return;
  const failed = checks.filter((check) => !check.ok).map((check) => check.name);
  if (!failed.length || !failed.every((name) => /^[a-zA-Z0-9_][a-zA-Z0-9_.:-]*$/u.test(name))) return;
  const command = entryTextWith(resolveEntry(ctx.cwd, ctx.pm), [...suiteFlags(ctx.suite), '--only', failed.join(',')]);
  writeLine(ctx.stderr, `  rerun  ${command}`);
}

/**
 * Each selected check as the progress lists it: the name its status line
 * prints, what it is, and the wave it runs in. A `--bail` run takes its checks
 * one at a time, not in waves, so its rows carry none.
 */
function boardRows(selected: readonly ResolvedCheck[], bail: boolean): BoardRow[] {
  const waves = bail ? null : waveIndexes(selected);
  return selected.map((r, i) => ({
    name: checkName(r),
    description: r.adapter?.description ?? r.slot,
    ...(waves?.[i] !== undefined ? { wave: waves[i] } : {}),
  }));
}

/** What the `Running` line adds for a named suite's run, and nothing for the default suite's. */
function suiteWords(ctx: RunContext): string {
  return ctx.suite.name === undefined ? '' : ` of suite ${ctx.suite.name}`;
}

/**
 * On a red run, the best-effort recover hint: when the run's new-not-in-baseline
 * findings were grandfathered in a recent committed baseline, one stderr line
 * says so. The difference between "a wall of new debt" and "a merge dropped
 * baseline entries" is a diagnosis the run output alone cannot make — and this
 * is the moment someone is actually reading it. Strictly bounded and silent on
 * any failure (see {@link historicalHint}); a hint must never slow or break a run.
 */
async function maybeRecoverHint(ctx: RunContext, ok: boolean, newKeys: readonly string[]): Promise<void> {
  if (ok || newKeys.length === 0) return;
  const files = ctx.shards.files.map((read) => read.file);
  const hints = await Promise.all(files.map((file) => historicalHint(ctx.cwd, newKeys, { file })));
  hints.forEach((hint, at) => {
    if (hint === null) return;
    // One baseline file needs no naming; among several, the hint says whose history it read.
    const where = files.length === 1 ? '' : ` in ${files[at]}`;
    writeLine(
      ctx.stderr,
      `hint: ${hint.matched} of ${hint.total} new finding(s) were grandfathered${where} until ${hint.shortSha} — a merge may have dropped baseline entries; see \`${suiteCommand('checkride recover', ctx.suite)}\`\n`,
    );
  });
}

/**
 * A line for each baseline file that masked nothing because it couldn't be
 * read: a mangled one (a botched merge, usually), and a target's file that
 * resolves outside the repository. Every finding it grandfathered reported
 * red above, so the line names the file and what went red with it.
 */
function unreadBaselineLines(ctx: RunContext): string[] {
  const recover = `See \`${suiteCommand('checkride recover', ctx.suite)}\`.`;
  return ctx.shards.files.flatMap(({ file, state }) => {
    const whose = file === ctx.shards.map.root ? 'grandfathered findings' : "its target's grandfathered findings";
    if (state === 'unparseable') return [`baseline: ${file} is present but unparseable — possibly a botched merge; ${whose} report red. ${recover}\n`];
    if (state === 'outside') return [`baseline: ${file} resolves outside the repository, so it wasn't read; ${whose} report red.\n`];
    return [];
  });
}

/**
 * The base a `--changed` run measures from, or `null` off `--changed`: the one
 * the caller named (`--base`, `CHECKRIDE_BASE`), else the config's
 * `changedBase`, else `origin/main` when it resolves, else `HEAD` with a warning
 * on stderr. A named base that doesn't resolve throws, a usage error raised
 * before the run writes anything. The config's value is validated either way.
 */
async function changedBaseFor(options: RunOptions, ctx: RunContext): Promise<ChangedBase | null> {
  const configured = configChangedBase(ctx.config);
  if (!ctx.changed) return null;
  const named = options.base ?? (configured !== null ? { ref: configured, from: 'config changedBase' } : null);
  const { base, warning } = await resolveChangedBase(realGit(ctx.cwd), named);
  if (warning !== null) writeLine(ctx.stderr, warning);
  return base;
}

/**
 * The ref a step summary counts baseline keys against: the base a
 * `--changed` run resolved, else the one `--changed` would, `--base` or
 * `CHECKRIDE_BASE`, then the config's `changedBase`, then `origin/main`.
 * Unlike `--changed`'s, it never falls back to `HEAD`, which would count
 * nothing, and never throws: a base that can't be read is the summary's to say.
 */
function summaryBase(options: RunOptions, ctx: RunContext): string {
  return ctx.changedBase?.ref ?? options.base?.ref ?? configChangedBase(ctx.config) ?? DEFAULT_BASE;
}

/** Append the run's step summary when the run was asked for one (`--summary`, `CHECKRIDE_SUMMARY`). */
async function maybeStepSummary(options: RunOptions, ctx: RunContext, summary: Summary): Promise<void> {
  if (options.stepSummary === undefined) return;
  // A config handed to the run or named for it stands for the base too; the repo's own is read as the base committed it.
  const oneConfig = options.config !== undefined || options.configPath !== undefined;
  const files = { map: ctx.shards.map, declared: oneConfig ? null : (read: (file: string) => Promise<string | null>) => targetsDeclaredAt(read, ctx.suite.configFile) };
  const scope = { cwd: ctx.cwd, baselineFile: ctx.suite.baselineFile, baseRef: summaryBase(options, ctx), git: realGit(ctx.cwd), stderr: ctx.stderr, files };
  await writeStepSummary(options.stepSummary, summary, scope);
}

/**
 * The paths a `--changed` run skips targets by, or `null` when it skips none:
 * off `--changed`, in implicit mode, which narrows through the base alone, and
 * when git can't list them, which says so on stderr (R10.2).
 */
async function changedPathsFor(ctx: RunContext, base: ChangedBase | null): Promise<string[] | null> {
  if (base === null || ctx.targets === null) return null;
  const listed = await changedPaths(realGit(ctx.cwd), base);
  if (listed.ok) return listed.paths;
  writeLine(ctx.stderr, `--changed: can't list the changed paths (${listed.why}), so no target is skipped`);
  return null;
}

/**
 * The run context with `--discover`'s targets applied (R13.2), or `ctx` as it
 * is without the flag. A discovery that proposes only the implicit target
 * leaves it unchanged, and so does a config that declares its own targets,
 * which stderr names once as the reason (D73). Each top-level entry no root
 * target could take is named on stderr, since the run drops it.
 */
async function withDiscovery(ctx: RunContext, options: RunOptions): Promise<RunContext> {
  if (options.discover !== true) return ctx;
  const found = await discoverRun(ctx.cwd, ctx.config, ctx.baseline);
  if (found.declared.length > 0) writeLine(ctx.stderr, declaredNote(found.declared));
  for (const slot of found.dropped) {
    writeLine(ctx.stderr, `--discover: dropped checks.${slot}, since no discovered target sits at the repo root to take it`);
  }
  if (found.targets.length === 0) return ctx;
  // The entries took the root target's name, so the read the ratchet weighs is the renamed baseline, as one file.
  return { ...ctx, config: found.config, targets: found.targets, discovered: true, baseline: found.baseline, shards: shardsOfOne(ctx.suite.baselineFile, found.baseline) };
}

/**
 * The checks a run's mode filters skip, each kept in its place with its
 * reason: `--static-only`'s, and a baseline capture's (`fingerprintableOnly`).
 */
async function withRunFilters(checks: readonly ResolvedCheck[], cwd: string, options: RunOptions): Promise<ResolvedCheck[]> {
  const kept = options.staticOnly === true ? await withStaticOnly(checks, cwd) : [...checks];
  return options.fingerprintableOnly === true ? withFingerprintableOnly(kept) : kept;
}

/** Run the selected checks against `cwd`, persist output, write the summary. */
export async function runChecks(options: RunOptions): Promise<RunResult> {
  // A new run starts with the interrupt latch clear — see `resetInterrupt`.
  resetInterrupt();
  const base = await withDiscovery(resolveRunContext(options), options);
  const resolved = resolveChecks({ slots: base.slots, adapters: base.adapters, config: base.config, defaults: base.defaults, cwd: base.cwd, suite: base.suite });
  // A usage error before any side effect: no output dir, no run, exit 2.
  validateSelection(resolved, options);
  const changedBase = await changedBaseFor(options, base);
  // Asked as the run starts and awaited once the checks finish, so git's
  // answer costs the run no wall-clock time unless git is the slower of the two.
  const gitQuery = readGitState(realGit(base.cwd, GIT_STATE_TIMEOUT_MS));
  const changed = await changedPathsFor(base, changedBase);
  // A file list too long for one argv is a usage error too, so the lists are
  // read before the output directory is touched.
  const listed = await withFileLists(skipUnchanged(selectChecks(resolved, options), changed), base.cwd, base.targets);
  const selected = await withRunFilters(withOdinPackage(withGoPackages(listed, base.cwd, changed), base.cwd), base.cwd, options);

  const outputs = await prepareOutputs(base, selected, options.digest ?? false);
  await mkdir(base.out, { recursive: true });
  // A target the config dropped leaves a directory no run refreshes again;
  // clear it, and nothing the previous summary didn't list as a target (R9).
  await pruneDroppedTargets(base.out, base.cwd, (base.targets ?? []).map((t) => t.name), outputs);

  // The status-line column is sized once the selection is known, so a long
  // custom-check name widens the column instead of overflowing it.
  const width = nameWidth(selected);
  const progress = openProgress(base, selected, width, options, outputs.read);
  const ctx: RunContext = { ...base, owned: outputs.owned, nameWidth: width, progress, changedBase };

  // `total_duration_ms` is wall-clock of the execution phase, so measure
  // around it rather than summing per-check durations (which diverge under
  // concurrency). The report array is assembled in `selected` order, not
  // completion order, so it stays byte-reproducible regardless of interleaving.
  const startedAt = performance.now();
  const { checks, runs, observed, narrowed, newKeys, drifts, reds, brokeEarly } = await executeChecks(selected, ctx);
  // A run that beats git waits for it inside the clock, so the run's start
  // stays `timestamp - total_duration_ms`, which the artifact readers judge
  // freshness by.
  const gitState = await gitQuery;
  const totalDurationMs = Math.round(performance.now() - startedAt);

  // One partial-run test serves the ratchet and the summary, so `run.partial`
  // is true exactly when the ratchet stood down for a partial run.
  const cause = partialCause(options, ctx.changed, brokeEarly);
  const partial = cause !== null;
  const consumer = consumerCause(options, ctx.cwd);
  await maybeRatchet(ctx, observed, partial, consumer);
  // A consumer run prunes nothing even in full, so only the repo's own says what a full run would.
  if (cause !== null && consumer === null) notePrunable(ctx, observed, narrowed, cause);

  // `--digest`: the token-bounded failure excerpt, built before the summary,
  // which carries it, so a harness reading `--json` gets it in the same read.
  // Raw `<slot>.json` files are already persisted and untouched; the digest
  // only reads them.
  const digest = (options.digest ?? false) ? digestOf({ label: ctx.outLabel, repoRoot: ctx.cwd }, runs, checks) : null;

  // The summary carries the run's own narrowing: the slots `--only`/`--skip`
  // deselected ride as skipped rows, so the artifact can say "without test"
  // about itself.
  const reported = [...checks, ...narrowedEntries(resolved, selected, options, ctx.targets !== null)];
  const { index, files } = await finishOutputs(ctx, options.digest ?? false, digest);
  const summary = buildSummary(
    reported,
    totalDurationMs,
    runRecord(options, ctx.cwd, partial),
    gitRecord(gitState, changedBase),
    targetsRecord(ctx.targets, ctx.discovered),
    digest,
    suiteName(ctx),
    files,
  );
  await writeFileAtomic(index, `${JSON.stringify(summary, null, 2)}\n`);

  await maybeStepSummary(options, ctx, summary);
  const annotations = await annotationsOf(ctx, reds);
  if (ctx.json) {
    reportMachine(ctx, summary, annotations);
  } else {
    if (!summary.ok && consumer === null) reportRetry(ctx, options, checks);
    await reportHuman({ ...ctx, stderr: blankAware(ctx.stderr) }, { summary, reported, digest, drifts, selected, newKeys, annotations, run: { partial, consumer } });
  }

  const exitCode = computeExitCode(summary, options.strict ?? false, ctx.json, ctx.stderr);
  return { ok: summary.ok, summary, exitCode, runs };
}

/** A `--json` run's output: the summary alone on stdout, and its annotations, when it writes any, all of stderr. */
function reportMachine(ctx: RunContext, summary: Summary, annotations: readonly string[]): void {
  ctx.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  for (const line of annotations) writeLine(ctx.stderr, line);
}

/**
 * The run's annotation lines, none for a run with no red check to annotate.
 * Each path is named from the top level of the git work tree, asked of git
 * from the root the findings' own paths are named from, and only by a run
 * with something to annotate.
 */
async function annotationsOf(ctx: RunContext, reds: readonly RedCheck[]): Promise<string[]> {
  const root = reds[0]?.failure.repoRoot;
  if (root === undefined) return [];
  const top = await repoTopLevel(realGit(root, GIT_STATE_TIMEOUT_MS));
  return annotationLines(reds, annotateScope(top, root, `${ctx.outLabel}/${SUMMARY_FILE}`));
}

/** What the human report of a finished run prints, beyond its context. */
type Finished = {
  summary: Summary;
  reported: readonly SummaryCheck[];
  digest: string | null;
  drifts: readonly Drift[];
  selected: readonly ResolvedCheck[];
  newKeys: readonly string[];
  /** The run's annotation lines, none for a run that writes none. */
  annotations: readonly string[];
  run: { partial: boolean; consumer: string | null };
};

/**
 * The end of a human run's report, on stderr: the summary lines, the notices
 * beneath them, and the digest last. Each notice changes how the red above it
 * reads, a baseline that masked nothing or findings a merge dropped, so it
 * sits right under the summary rather than past up to 8 KB of digest, and the
 * digest starts after exactly one blank line however the notices end. The
 * run's annotations follow the notices and come before the digest, which
 * stays the last thing a `--digest` run prints, and they never sit among the
 * status lines.
 */
async function reportHuman(ctx: RunContext & { stderr: BlankAwareOut }, run: Finished): Promise<void> {
  reportSummary(ctx.stderr, run.summary, run.reported, ctx.adapters, { label: ctx.outLabel, digest: run.digest !== null });
  // A mangled committed baseline (a botched merge, usually) masks nothing, so
  // every grandfathered finding above reported red — say so where the person
  // reading the wall of red will actually look, right under the summary.
  for (const line of unreadBaselineLines(ctx)) writeLine(ctx.stderr, line);
  reportDrift(ctx.stderr, run.drifts, run.run, ctx.suite);
  await reportUnreached(ctx, run.selected);
  await maybeRecoverHint(ctx, run.summary.ok, run.newKeys);
  for (const line of run.annotations) writeLine(ctx.stderr, line);
  if (run.digest !== null) writeLine(ctx.stderr, `${ctx.stderr.endsBlank() ? '' : '\n'}${run.digest}`);
}
