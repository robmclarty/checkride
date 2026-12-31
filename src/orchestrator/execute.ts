/**
 * The per-check pipeline and the scheduler that drives it. One check: clear
 * its stale artifacts from its artifact directory, run it, persist the raw output, mask the
 * outcome against the baseline, and print its row. The set: `--bail`'s flat
 * sequential path, or waves on the effective `order` through a bounded pool
 * that never runs two checks sharing a lock key at once, with the report
 * assembled in selection order regardless of who finished first.
 */

import { access, mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';

import type { Adapter } from '../adapters.js';
import { writeFileAtomic } from '../atomic.js';
import type { Baseline, BaselineEntry, Excess, FallowVerdict, RanWith, Tally } from '../baseline/index.js';
import { applyBaseline, baselineDrift, entryFor, findingText, observedTally, printedByKey, reportFailure, reportVerdict, stoppedShortReason, tally } from '../baseline/index.js';
import type { ResolvedCheck } from '../config.js';
import { scheduleGroup } from '../config.js';
import { parserFor } from '../findings/index.js';
import { failureLine, isAvailableUnder, packEnv, packToolchain, pinChain } from '../launch/index.js';
import type { CheckOutcome, SpawnedOutcome } from '../links.js';
import { checkName } from '../targets/index.js';
import { parseToolJson, parseToolJsonLines } from '../tool-json.js';
import type { Fresh, RedCheck } from './annotate.js';
import type { RunContext } from './context.js';
import type { Failure } from './excerpt.js';
import { failureExcerpt, plain, shownOf, visibleKey } from './excerpt.js';
import { checkDestinations, destination, recordOutput, recordReport } from './outputs.js';
import type { Place } from './place.js';
import { placeOf } from './place.js';
import { checkIdentity, formatStatusLine, provenanceFields, REPORT_INDENT, skippedEntry, statusOutcome } from './report.js';
import { killLiveChecks, runtimeArgs } from './spawn.js';
import type { CheckRun, CheckRunner, Drift, RunnerOutcome, SummaryCheck } from './types.js';

/** What a raw file holds of `stream`: the tool's own bytes where its text doesn't give them back, else the text. */
function ownBytes(outcome: SpawnedOutcome, stream: 'stdout' | 'stderr'): string | Uint8Array {
  return outcome.raw?.[stream] ?? outcome[stream];
}

/**
 * What a declared `outputFile` holds this run, or `null` when stdout doesn't
 * take the file's form: JSON lines for a `.jsonl` file, one JSON value for any
 * other (R11.1). Either read tolerates a launcher's lines around the JSON and
 * returns the tool's own bytes without them, so the artifact parses. They come
 * as text, or, where the text doesn't give them back, out of `raw`, read the
 * same way with a character to each byte, which JSON holds as it holds text.
 */
function capturedJson(outputFile: string, { stdout, raw }: SpawnedOutcome): string | Uint8Array | null {
  const parse = outputFile.endsWith('.jsonl') ? parseToolJsonLines : parseToolJson;
  const text = parse(stdout)?.text ?? null;
  if (text === null || raw === undefined) return text;
  const own = parse(raw.stdout.toString('latin1'))?.text;
  return own === undefined ? text : Buffer.from(own, 'latin1');
}

/**
 * Write `file` in the output directory `dir`, atomically, making the folder
 * it sits in when it names one, as an `outputFile` of `reports/lint.json` or
 * a check called `db/lint` does. The directory itself is the run's own to
 * make, once: a run whose check removed it can't write its files, and still
 * ends saying so.
 */
async function writeOutput(ctx: RunContext, place: Place, file: string, data: string | Uint8Array): Promise<void> {
  const name = place.prefix + file;
  const path = destination(ctx, name);
  const folder = dirname(file);
  if (folder !== '.') {
    await access(place.dir);
    await mkdir(join(place.dir, folder), { recursive: true });
  }
  await writeFileAtomic(path, data);
  recordOutput(ctx, name);
}

/**
 * Persist raw output atomically into the output directory `dir`: JSON or JSON
 * lines to `<outputFile>`, else stdout text — and stderr text on either path.
 * Only a check that declares an `outputFile` gets JSON capture; one that
 * declares none keeps its stdout as text whatever it prints (D45). A slot that
 * produced a JSON artifact can still have explained itself on stderr (a
 * built-in's `check-<slot>:` line, a launcher warning), and that explanation
 * must not vanish because the JSON won: `security` against an unreachable
 * registry used to lose its reason here.
 *
 * Returns the JSON file it wrote, or `null` when it fell through to text — the
 * summary's `output_file` is that return value, never the adapter's
 * *declaration*. A slot that declares an `outputFile` does not always produce
 * one (the tool printed a warning first, crashed, or emitted plain text this
 * run), and naming a file that was never written sends every consumer to an
 * ENOENT while the real bytes sit in `<slot>.stdout.txt` beside it.
 */
async function persistOutput(ctx: RunContext, place: Place, adapter: Adapter, outcome: SpawnedOutcome): Promise<string | null> {
  if (outcome.stderr.trim()) await writeOutput(ctx, place, `${adapter.slot}.stderr.txt`, ownBytes(outcome, 'stderr'));
  if (!outcome.stdout.trim()) return null;
  const text = adapter.outputFile ? capturedJson(adapter.outputFile, outcome) : null;
  if (adapter.outputFile && text !== null) {
    await writeOutput(ctx, place, adapter.outputFile, text);
    return adapter.outputFile;
  }
  await writeOutput(ctx, place, `${adapter.slot}.stdout.txt`, ownBytes(outcome, 'stdout'));
  return null;
}

/**
 * Remove a slot's prior artifacts from the output directory `dir` before it re-runs, so a later clean
 * run that emits nothing — or a different stream/form than last time — can't leave
 * the previous run's output lingering as authoritative. Covers everything
 * `persistOutput` writes (`<slot>.stdout.txt`, `<slot>.stderr.txt`, the adapter's
 * JSON `outputFile`) plus the conventional `<slot>.json` a tool may write itself
 * (for example vitest's `--outputFile={out}/test.json`, where `outputFile` is null).
 * Runs *before* the check so this run's own tool-written artifacts survive.
 *
 * `claimed` holds the `outputFile` of every check the run has started. A file
 * in it is that check's, whatever this slot's name: it was cleared as that
 * check started, and what it holds now is what the summary may name. So this
 * one leaves it, and claims its own `outputFile` for the checks after it.
 */
async function clearSlotOutputs(ctx: RunContext, place: Place, adapter: Adapter, claimed: Set<string>): Promise<void> {
  const stale = checkDestinations(ctx, place, adapter).filter((path) => !claimed.has(path));
  if (adapter.outputFile) claimed.add(join(place.dir, adapter.outputFile));
  // Create a target's directory only after checking the path. A previous
  // check could have changed the link since the run started.
  if (place.dir !== ctx.out) await mkdir(place.dir, { recursive: true });
  await Promise.all(stale.map((path) => rm(path, { force: true })));
}

/** One slot's baseline-masked verdict, plus the tally to feed the ratchet (null = don't observe). */
type MaskResult = {
  ok: boolean;
  baselined: number;
  /** Keys the baseline doesn't hold. */
  newKeys: string[];
  /** Keys it holds that were found more often than it grandfathers. */
  excess: Excess[];
  /** How many findings it didn't grandfather, across both. */
  newFindings: number;
  reason: string | null;
  observed: Tally | null;
  /**
   * The reason a report verdict read that its tool never ran its analysis
   * (fallow's own error report), so the check reached no verdict.
   */
  stopped?: string;
  /**
   * Why a baseline masked nothing of a run whose tool stopped short of some
   * errors, as tsc does on a syntax error, which its entry records as its
   * `reason`. Its verdict is the tool's own.
   */
  stoppedShort?: string;
  /** What a run that stopped short found, by key: enough to list what's new in it, and never observed. */
  partial?: Tally;
  /**
   * The reason of a report verdict that a gate of the tool's own failed, as
   * fallow's `parse-error` does, which its entry records, since no finding
   * says it.
   */
  gated?: string;
  /**
   * For a check that failed on findings the baseline doesn't grandfather, and
   * whose keys leave part of a message out (tsc's), each key's findings as the
   * tool printed them, which stderr lists beneath the key.
   */
  printed?: ReadonlyMap<string, readonly string[]>;
};

/**
 * How many new keys a summary entry lists. A baseline that holds no entry for
 * a check makes every finding new, thousands on a large repo, and the summary
 * is read on every gate and triage; `new_count` says how many there are.
 */
const NEW_KEYS_LISTED = 50;

/** The masking a check with no baseline entry gets: none. */
const UNMASKED = { baselined: 0, newKeys: [], excess: [], newFindings: 0 } as const satisfies Partial<MaskResult>;

/**
 * The line a report verdict's failure prints: the verdict's own reason where
 * it read the report, and otherwise what stopped the tool, as any other check
 * names it ({@link failureLine}): a missing setup step, or a timeout, ahead
 * of the reason the report couldn't be read.
 */
function verdictReason(reason: string | null, observed: boolean, outcome: CheckOutcome): string | null {
  return observed ? reason : (failureLine(outcome) ?? reason);
}

/**
 * Which baseline entry a check masks against and how its findings are keyed:
 * `key` names the entry (the check's name), `root` is the check's target root,
 * joined onto each path its tool printed (D50), `repoRoot` the repo root an
 * absolute path is made relative to (R12.4), and `base` and `out` fill the
 * argv placeholders the gating rules read.
 */
type MaskScope = { key: string; root: string | undefined; repoRoot: string; base: string | null; out: string };

/**
 * Baseline-aware verdict for one check's outcome. An adapter with a registered
 * report verdict (fallow — keyed on its name, see `reportVerdict`) derives
 * pass/fail from the parsed report, since its exit code doesn't reliably gate;
 * everything else masks the adapter's fingerprint, keyed under the argv the
 * check ran with (`scope` fills its placeholders, and under `--changed` its
 * `base` adds the `changedArgs`). Either reads the stream the adapter's parser
 * declares (D49).
 *
 * `observed` is non-null only for a run whose findings can be trusted
 * (`observedTally`): the ratchet must never prune from a run that never
 * reached a verdict. Such a run is never masked either, so its verdict is the
 * raw outcome: a timeout whose partial output holds only grandfathered keys
 * stays red rather than passing on findings it never finished reading. One
 * whose tool stopped short of some errors says why (`stoppedShort`).
 */
function maskOutcome(adapter: Adapter, outcome: RunnerOutcome, baseline: Baseline | null, scope: MaskScope): MaskResult {
  const entry = baseline ? entryFor(baseline, scope.key) : null;
  const verdict = reportVerdict(adapter.name);
  const read = readingOf(adapter, scope);
  if (verdict !== null) {
    // A launcher can report a kill after the tool printed a complete report.
    // Even with no baseline, that report can't turn the failure green.
    const short = stoppedShortReason(adapter.name, outcome, read.argv, read.root, read.repoRoot);
    if (short !== null) return unmasked(adapter, { ...outcome, ok: false }, entry, read, short);
    return maskByReport(verdict(findingText(adapter.name, outcome), entry, scope.root), outcome);
  }
  const current = entry !== null ? observedTally(adapter.name, outcome, read.argv, read.root, read.repoRoot) : null;
  if (entry !== null && current !== null) return maskObserved(adapter, outcome, entry, current, read);
  const short = entry !== null && outcome.exit_code !== -1 ? stoppedShortReason(adapter.name, outcome, read.argv, read.root, read.repoRoot) : null;
  return unmasked(adapter, outcome, entry, read, short);
}

/** How a check's output is read: the argv it ran with, its root, and the repo root its paths are named from. */
type Reading = { argv: string[]; root: string | undefined; repoRoot: string };

/** How `adapter`'s output is read in `scope`: under the argv it ran with, `scope`'s placeholders filled. */
function readingOf(adapter: Adapter, scope: MaskScope): Reading {
  return { argv: [adapter.command, ...runtimeArgs(adapter, scope.base, scope.out)], root: scope.root, repoRoot: scope.repoRoot };
}

/**
 * A run its baseline entry masks: what it grandfathers and what's new, and,
 * where its keys leave part of a message out (tsc's), each key's findings as
 * the tool printed them, for stderr to list beneath the key.
 */
function maskObserved(adapter: Adapter, outcome: RunnerOutcome, entry: BaselineEntry, current: Tally, read: Reading): MaskResult {
  const { ok, baselined, newKeys, excess, newFindings } = applyBaseline(current, entry, outcome.ok);
  const printed = newFindings > 0 ? printedByKey(adapter.name, findingText(adapter.name, outcome), read.argv, read.root, read.repoRoot) : null;
  return { ok, baselined, newKeys, excess, newFindings, reason: failureLine(outcome), observed: current, ...(printed === null ? {} : { printed }) };
}

/**
 * A run no baseline entry masks: its raw verdict, and, where a baseline is
 * present and the run's tool stopped short of some errors, why it masked
 * nothing, and what it found that the baseline doesn't hold.
 */
function unmasked(adapter: Adapter, outcome: RunnerOutcome, entry: BaselineEntry | null, read: Reading, short: string | null): MaskResult {
  const raw = { ok: outcome.ok, ...UNMASKED, reason: failureLine(outcome), observed: null };
  if (short === null) return raw;
  if (entry === null) return { ...raw, stoppedShort: short };
  const stoppedShort = `${short}, so the baseline neither masked its findings nor pruned its keys`;
  return { ...raw, ...(outcome.ok ? {} : newBeside(adapter, outcome, entry, read)), stoppedShort };
}

/**
 * What a failed run that stopped short found that its `entry` doesn't hold,
 * since its reason names one finding at most. Nothing of a tool whose keys
 * leave part of a message out (tsc's): there the one the reason names is the
 * one to fix first.
 */
function newBeside(adapter: Adapter, outcome: RunnerOutcome, entry: BaselineEntry, read: Reading): Partial<MaskResult> {
  if (parserFor(adapter.name)?.printed !== undefined) return {};
  const partial = tally(adapter.name, findingText(adapter.name, outcome), read.argv, read.root, read.repoRoot);
  if (partial === null) return {};
  const { newKeys, excess, newFindings } = applyBaseline(partial, entry, false);
  return { newKeys, excess, newFindings, partial };
}

/** {@link maskOutcome} for an adapter whose report, not its exit code, is the verdict: `v`, that verdict. */
function maskByReport(v: FallowVerdict, outcome: CheckOutcome): MaskResult {
  // Timed out or killed: it reached no verdict, whatever report it had printed by then.
  if (outcome.exit_code === -1) return { ok: false, ...UNMASKED, reason: verdictReason(v.reason, false, outcome), observed: null };
  const observed = v.observed ? v.findings : null;
  const { ok, baselined, newKeys, excess, newFindings } = v;
  const stopped = v.stopped === true && v.reason !== null ? { stopped: v.reason } : {};
  const gated = v.gated === true && v.reason !== null ? { gated: v.reason } : {};
  return { ok, baselined, newKeys, excess, newFindings, reason: verdictReason(v.reason, observed !== null, outcome), observed, ...stopped, ...gated };
}

/**
 * The outcome of a check whose report says its tool never ran its analysis
 * (`MaskResult`'s `stopped`): it reached no verdict, so it records
 * `exit_code: -1`, which readers take as "could not verify", not a finding,
 * and a `check-<slot>:` line naming the tool's reason and its exit code is
 * appended to its stderr, the line the summary's `reason` and the digest
 * name, as a built-in's is. A bad `fallow.toml` made fallow exit 2 with its
 * message in a JSON report, which read as a missing `schema_version` and
 * failed the check as a finding (#8).
 */
function stoppedOutcome<T extends CheckOutcome>(adapter: Adapter, outcome: T, stopped: string): T {
  const before = outcome.stderr === '' || outcome.stderr.endsWith('\n') ? outcome.stderr : `${outcome.stderr}\n`;
  return { ...outcome, ok: false, exit_code: -1, stderr: `${before}check-${adapter.slot}: ${stopped} (exit ${outcome.exit_code})\n` };
}

/** A check's outcome as its entry records it: {@link stoppedOutcome} when its masking says its tool never ran, and the outcome itself otherwise. */
function settledOutcome<T extends CheckOutcome>(adapter: Adapter, outcome: T, mask: MaskResult): T {
  return mask.stopped === undefined ? outcome : stoppedOutcome(adapter, outcome, mask.stopped);
}

/**
 * A check's outcome after the verdict on what it printed, and the reason that
 * verdict failed it (R8.3). A tool such as `gofmt -l` reports what it found by
 * printing it and exits 0 anyway, so an adapter that declares `failOnOutput`
 * fails on any non-whitespace stdout behind a clean exit, and one whose report
 * decides, as clippy's does (`reportFailure`), on a finding in it. Either keeps
 * the tool's `exit_code: 0`. Any other outcome passes through with no reason: a
 * non-zero exit already fails on its own.
 */
function outputVerdict<T extends CheckOutcome>(adapter: Adapter, outcome: T, argv: readonly string[]): { outcome: T; reason: string | null } {
  if (outcome.exit_code !== 0) return { outcome, reason: null };
  const printed = adapter.failOnOutput === true && outcome.stdout.trim() !== '';
  const reason = printed ? `${adapter.name} exited 0 but reported findings on stdout` : reportFailure(adapter.name, outcome, argv);
  return reason === null ? { outcome, reason } : { outcome: { ...outcome, ok: false }, reason };
}

/**
 * The skip reason for a custom check that exited its declared `skipExitCode`:
 * the check's own last stderr line, then `(exit N)`. `null` when the check
 * declares none or exited with anything else, including the `-1` of a spawn
 * failure or timeout, which the 1 to 255 range can never match.
 */
function selfSkipReason(r: ResolvedCheck, outcome: CheckOutcome): string | null {
  if (outcome.exit_code !== r.skipExitCode) return null;
  const last = outcome.stderr.split('\n').map((l) => l.trim()).findLast(Boolean) ?? 'skipped itself';
  return `${last} (exit ${outcome.exit_code})`;
}

/**
 * What the runner spawned, as the summary records it: the argv, the pin
 * source and tool version it resolved through, and the toolchain release it
 * ran on, with nothing for a check that spawned no tool.
 */
function spawnedFields(outcome: RunnerOutcome): Pick<SummaryCheck, 'argv' | 'pin_source' | 'tool_version' | 'toolchain_version'> {
  return {
    ...(outcome.argv !== undefined ? { argv: outcome.argv } : {}),
    ...(outcome.pin_source !== undefined ? { pin_source: outcome.pin_source } : {}),
    ...(outcome.tool_version !== undefined ? { tool_version: outcome.tool_version } : {}),
    ...(outcome.toolchain_version !== undefined ? { toolchain_version: outcome.toolchain_version } : {}),
  };
}

/**
 * Build (and print) the skipped-entry row for a slot that won't run this pass.
 * `unavailable` names the package manager the adapter can't run under.
 */
function handleSkip(r: ResolvedCheck, unavailable: string | null, ctx: RunContext): SummaryCheck {
  const entry = skippedEntry(
    unavailable !== null ? { ...r, skip: `'${r.adapter?.command} ${r.adapter?.args[0]}' is unavailable under ${unavailable}` } : r,
    ctx.targets !== null,
  );
  ctx.progress.settled(checkName(r), `  ○ ${entry.name.padEnd(ctx.nameWidth)}      skip  ${entry.reason ?? ''}`, [], { mark: '○', ms: null, text: entry.reason ?? '', tag: '' });
  return entry;
}

/**
 * Print one check's status line, its baselined count, why it failed when it
 * says, and what it found: its new (non-grandfathered) findings, or, where it
 * lists none and its reason line isn't the whole cause, an excerpt of its
 * failing tests, its findings or its output ({@link failureExcerpt}). Last,
 * the file that holds all of its output. A reason and a finding as its tool
 * printed it are a tool's own text, so each loses its escape sequences and
 * control characters (`plain`) and is otherwise as it was. A key keeps every
 * printable character, and shows a control character as the baseline file
 * writes it (`visibleKey`).
 */
function reportCheckResult(ctx: Pick<RunContext, 'progress' | 'nameWidth'>, name: string, entry: SummaryCheck, mask: MaskResult, red: RedCheck | null): void {
  const baselined = mask.baselined > 0 ? [`${REPORT_INDENT}${mask.baselined} baselined (grandfathered)`] : [];
  const found = red === null
    ? []
    : [...(red.reason !== null ? [`${REPORT_INDENT}${plain(red.reason)}`] : []), ...newFindingsList(mask), ...failureExcerpt(red.failure, red.shown)];
  ctx.progress.settled(name, formatStatusLine(entry, ctx.nameWidth), [...baselined, ...found], statusOutcome(entry));
}

/**
 * A failed check as its report and its annotations read it, or `null` for
 * one that passed, or whose run writes neither: its failure, `stated` when the lines beneath its status
 * line already say what failed it (its new findings, or a reason that is the
 * whole cause), what it shows beneath them, decided and read once here
 * (`shownOf`), the reason line it prints when it has one, and its new
 * findings when the report lists those.
 */
function redCheck(ctx: Pick<RunContext, 'json' | 'annotate' | 'outLabel'>, entry: SummaryCheck, mask: MaskResult, { run, read }: { run: CheckRun; read: Reading }): RedCheck | null {
  // Read once for the report and the annotations, and not at all by a run that writes neither.
  if (entry.ok || (ctx.json && !ctx.annotate)) return null;
  const failure: Failure = { run, check: entry, label: ctx.outLabel, argv: read.argv, repoRoot: read.repoRoot, stated: mask.newFindings > 0 || reasonIsCause(run, mask) };
  const reason = entry.reason ?? mask.reason ?? '';
  return { failure, shown: shownOf(failure), reason: reason === '' ? null : reason, fresh: freshOf(mask) };
}

/** The findings a check failed on that its baseline doesn't grandfather, by key, or `null` for a check with none. */
function freshOf(mask: MaskResult): Fresh | null {
  if (mask.newFindings === 0) return null;
  return { keys: new Set(mask.newKeys), excess: new Map(mask.excess.map(({ key, found, allowed }) => [key, { found, allowed }])) };
}

/** The findings a baseline didn't grandfather, under a line counting them, or nothing for a check with none. */
function newFindingsList(mask: MaskResult): string[] {
  if (mask.newFindings === 0) return [];
  return [`${REPORT_INDENT}${mask.newFindings} new, not in baseline:`, ...newFindingLines(mask).map((line) => `${REPORT_INDENT}  ${line}`)];
}

/**
 * Whether a red check's reason line is the whole of why it failed, so an
 * excerpt of its output beneath it would only say it twice: a check that
 * reached no verdict, whose line names what stopped it (a timeout, a tool
 * that couldn't start, a built-in's `check-<slot>:` line), one refused before
 * its tool ran, and one a baseline couldn't mask because its tool stopped
 * short, whose line names the diagnostic that stopped it. Any other reason
 * line (a setup hint, a `failOnOutput` verdict, fallow's) says how the check
 * failed, not on what, and the excerpt follows it.
 */
function reasonIsCause(run: CheckRun, mask: MaskResult): boolean {
  return run.outcome.exit_code === -1 || run.outcome.refusal !== undefined || mask.stoppedShort !== undefined;
}

/** How many of a key's findings stderr lists beneath it, as the tool printed them. */
const PRINTED_PER_KEY = 5;

/**
 * How many keys with new findings stderr lists beneath a check, as many as
 * the digest lists of a slot. A baseline captured before a check's tool was
 * keyed holds no entry for it, so every finding reads as new: 60 type errors
 * printed 207 lines on a plain run, where the summary's `new` stops at
 * {@link NEW_KEYS_LISTED}.
 */
const NEW_KEYS_PRINTED = 10;

/**
 * One line per key with findings the baseline didn't grandfather, sorted,
 * the first {@link NEW_KEYS_PRINTED} of them, then how many more: a key it
 * doesn't hold, with how many findings share it when more than one, and a
 * key it holds found more often than it grandfathers, with both counts.
 * Where the key leaves part of a message out (tsc's, or a place one names),
 * its findings follow it as the tool printed them ({@link printedUnder}). The keys sort as the
 * summary's `new` does, so the ones listed are the first it lists.
 */
function newFindingLines(mask: MaskResult): string[] {
  const lines = mask.newKeys.map((key) => {
    const found = (mask.observed ?? mask.partial)?.get(key) ?? 1;
    return { key, line: found > 1 ? `${visibleKey(key)} (${found} found)` : visibleKey(key) };
  });
  for (const { key, found, allowed } of mask.excess) lines.push({ key, line: `${visibleKey(key)} (${found} found, ${allowed} grandfathered)` });
  const sorted = lines.toSorted((a, b) => (a.key < b.key ? -1 : 1));
  const listed = sorted.slice(0, NEW_KEYS_PRINTED).flatMap(({ key, line }) => [line, ...printedUnder(mask.printed?.get(key))]);
  const more = sorted.length - NEW_KEYS_PRINTED;
  return more > 0 ? [...listed, `… and ${more} more (the summary's \`new\` lists the first ${NEW_KEYS_LISTED})`] : listed;
}

/**
 * A key's findings as the tool printed them, indented beneath it: the first
 * {@link PRINTED_PER_KEY}, then how many more. Under a key found more often
 * than the baseline grandfathers, they're its every finding, the
 * grandfathered ones among them, since no key says which one is new.
 */
function printedUnder(printed: readonly string[] | undefined): string[] {
  if (printed === undefined) return [];
  const more = printed.length > PRINTED_PER_KEY ? [`  … and ${printed.length - PRINTED_PER_KEY} more`] : [];
  return [...printed.slice(0, PRINTED_PER_KEY).map((line) => `  ${plain(line)}`), ...more];
}

/**
 * One selected check's result, decoupled from where it lands in the report. The
 * scheduler runs checks concurrently, so a check can't push itself onto shared
 * accumulators as it finishes — that would order the report by completion, not by
 * the deterministic selection order. Instead each yields this and the caller
 * assembles the report in `selected` order.
 */
type CheckResult = {
  entry: SummaryCheck;
  /** The raw run (for the ratchet + digest); null for a skipped slot. */
  run: CheckRun | null;
  /**
   * Fingerprint to feed the ratchet, keyed by the check's name; null when
   * nothing was observed. `whole` is false for a check `--changed` pointed at
   * part of its files, through its `changedArgs` or narrowed Go packages, so
   * a key it didn't report may sit in a file it never read.
   */
  observed: { key: string; fp: Tally; whole: boolean } | null;
  /**
   * Keys the baseline doesn't hold — feeds the red-run recover hint, which
   * looks for them in earlier committed baselines. A key found past its count
   * isn't one: the current file holds it, and recovery never raises a count.
   */
  newKeys: string[];
  /** Present when the check ran another copy of its tool than its baseline keys were captured with. */
  drift?: Drift;
  /** For a failed check of a run that writes annotations, what they're drawn from. */
  red?: RedCheck;
};

/**
 * What a {@link CheckRunner} is handed: `base` only under `--changed`,
 * `timeout` only when the config sets one, and the pin chain and spawn
 * variables of the check's pack.
 */
function runnerContext(r: ResolvedCheck, ctx: RunContext, place: Place): Parameters<CheckRunner>[1] {
  return {
    cwd: place.cwd,
    changed: ctx.changed,
    ...(ctx.changedBase !== null ? { base: ctx.changedBase.ref } : {}),
    out: place.outArg,
    scratch: ctx.suite.out,
    pm: place.pm,
    ...(ctx.timeout !== undefined ? { timeout: ctx.timeout } : {}),
    repo: ctx.cwd,
    // Under `--pins`, the override source heads every chain (R13.3).
    pins: ctx.overrides === null ? pinChain(r.pack) : ['override', ...pinChain(r.pack)],
    requirePins: ctx.requirePins,
    packEnv: packEnv(r.pack, r.adapter?.network),
    ...(ctx.overrides !== null ? { overrides: ctx.overrides } : {}),
    ...(ctx.staticOnly ? { staticOnly: true } : {}),
  };
}

/** The raw run the summary's caller gets back: the check's name keys its baseline entry, and its root rebases its keys. */
function checkRun(r: ResolvedCheck, adapter: Adapter, outcome: RunnerOutcome): CheckRun {
  return { slot: r.slot, adapter, outcome, name: checkName(r), ...(r.root !== undefined ? { root: r.root } : {}) };
}

/**
 * What an executed check produced beyond its outcome: the file it wrote, its
 * duration, and the reason the verdict on what it printed failed it, if one did.
 */
type Produced = { file: string | null; place: Place; durationMs: number; reason: string | null };

/**
 * The entry an executed check records: what it is, how it ended after the
 * baseline's masking, why it failed when it says (its tool exited 0 with
 * findings (R8.3), it was refused before its tool spawned, or its tool
 * stopped short of errors the baseline would have masked), and the file it
 * wrote, named relative to the output directory, `<target>/` included.
 */
function executedEntry(r: ResolvedCheck, run: CheckRun, mask: MaskResult, written: Produced, multiTarget: boolean): SummaryCheck {
  const reason = entryReason(written, run.outcome) ?? mask.stoppedShort ?? mask.gated ?? null;
  return {
    ...checkIdentity(r, multiTarget),
    adapter: run.adapter.name,
    description: run.adapter.description,
    ok: mask.ok,
    ...(!mask.ok && reason !== null ? { reason } : {}),
    exit_code: run.outcome.exit_code,
    duration_ms: written.durationMs,
    output_file: written.file === null ? null : `${written.place.prefix}${written.file}`,
    ...provenanceFields(r),
    ...spawnedFields(run.outcome),
    ...(r.narrowed !== undefined ? { narrowed: r.narrowed } : {}),
    ...maskFields(mask),
  };
}

/**
 * Why a failed check failed, when its entry says: the verdict on what it printed,
 * the refusal that kept its tool from starting, or, for one that never
 * reached a verdict (exit -1), what stopped it, a timeout's
 * `timed out after <N>s` among them.
 */
function entryReason(written: Produced, outcome: CheckOutcome): string | null {
  return written.reason ?? outcome.refusal ?? (outcome.exit_code === -1 ? failureLine(outcome) : null);
}

/**
 * The summary fields masking adds: `baselined`, the findings it grandfathered,
 * and, for a check that failed on findings it didn't, `new_count` and `new`,
 * the first {@link NEW_KEYS_LISTED} of their keys, sorted.
 */
function maskFields(mask: MaskResult): Pick<SummaryCheck, 'baselined' | 'new_count' | 'new'> {
  const listed = [...mask.newKeys, ...mask.excess.map((e) => e.key)].toSorted().slice(0, NEW_KEYS_LISTED);
  return {
    ...(mask.baselined > 0 ? { baselined: mask.baselined } : {}),
    ...(!mask.ok && mask.newFindings > 0 ? { new_count: mask.newFindings, new: listed } : {}),
  };
}

/**
 * Run one active check: clear stale output, run it, persist, and mask against
 * the baseline. A custom check that exits its `skipExitCode`, or a built-in
 * that declined to run (`snippets` and `smoke` without writable scratch),
 * stops after the run instead: it records the contract's skipped shape,
 * writes no artifact and feeds nothing to the ratchet, so the baseline keeps
 * its keys for that slot.
 */
async function runOneCheck(r: ResolvedCheck, adapter: Adapter, place: Place, ctx: RunContext, claimed: Set<string>): Promise<CheckResult> {
  const name = checkName(r);
  ctx.progress.started(name);
  // Wipe this slot's stale artifacts before it runs, so a leaner re-run
  // can't leave last run's output behind as authoritative — and so any artifact
  // the tool writes during *this* run (for example `test.json`) survives.
  await clearSlotOutputs(ctx, place, adapter, claimed);
  const start = performance.now();
  const ran = await ctx.runner(r, runnerContext(r, ctx, place));
  const durationMs = Math.round(performance.now() - start);
  const skipReason = ran.skip ?? selfSkipReason(r, ran);
  if (skipReason !== null) {
    return { entry: handleSkip({ ...r, skip: skipReason }, null, ctx), run: null, observed: null, newKeys: [] };
  }
  const scope = { key: name, root: r.root, repoRoot: ctx.cwd, base: ctx.changedBase?.ref ?? null, out: place.outArg };
  const read = readingOf(adapter, scope);
  const { outcome, reason } = outputVerdict(adapter, ran, read.argv);
  recordReport(ctx, place, adapter);
  const file = await persistOutput(ctx, place, adapter, outcome);

  // Masking is always on (even under a partial run); only the ratchet is gated.
  // The raw `<slot>.json` is persisted untouched — masking changes the
  // pass/fail verdict, never the authoritative output.
  const mask = maskOutcome(adapter, outcome, ctx.baseline, scope);
  const run = checkRun(r, adapter, settledOutcome(adapter, outcome, mask));
  const drift = driftOf(ctx.baseline, { name, tool: adapter.name, ran, ...toolchainOf(r) }, mask);
  const entry = { ...executedEntry(r, run, mask, { file, place, durationMs, reason }, ctx.targets !== null), ...driftField(drift) };
  const red = redCheck(ctx, entry, mask, { run, read });
  reportCheckResult(ctx, name, entry, mask, red);
  const observed = ratchetFeed(name, mask, drift, sawWhole(r, adapter, scope.base));
  return { entry, run, observed, newKeys: mask.newKeys, ...(drift !== null ? { drift } : {}), ...redField(red, ctx.annotate) };
}

/**
 * Whether a check read every file it covers: neither `--changed` narrowed its
 * Go packages, nor its `changedArgs` ran, which `base`, the ref a `--changed`
 * run measures from, switches on.
 */
function sawWhole(r: ResolvedCheck, adapter: Adapter, base: string | null): boolean {
  return r.narrowed === undefined && (base === null || (adapter.changedArgs?.length ?? 0) === 0);
}

/** The toolchain a check's pack runs it on, by its executable, as a drift notice names its release. */
function toolchainOf(r: ResolvedCheck): Pick<Drift, 'toolchain'> {
  const toolchain = packToolchain(r.pack);
  return toolchain === undefined ? {} : { toolchain };
}

/**
 * The drift of a check this run observed with another copy of its tool than
 * the baseline records capturing its keys with (`baselineDrift`), or `null`:
 * for a check the baseline records no capture for, or a run that observed
 * nothing, which feeds the ratchet nothing anyway.
 */
function driftOf(baseline: Baseline | null, check: Pick<Drift, 'name' | 'tool' | 'toolchain'> & { ran: RanWith }, mask: MaskResult): Drift | null {
  const captured = baseline?.captured_with?.[check.name];
  if (captured === undefined || mask.observed === null || !baselineDrift(captured, check.ran)) return null;
  return { ...check, captured, newKeys: mask.newKeys.length + mask.excess.length, heldBack: unseen(baseline?.slots[check.name] ?? [], mask.observed) };
}

/** How many of `keys` the run's findings `seen` doesn't hold: the grandfathered keys a ratchet would prune. */
function unseen(keys: readonly string[], seen: Tally): number {
  return keys.filter((k) => !seen.has(k)).length;
}

/** What a failed check's result keeps for the run's annotations, and nothing for a run that writes none. */
function redField(red: RedCheck | null, annotate: boolean): Pick<CheckResult, 'red'> {
  return red !== null && annotate ? { red } : {};
}

/** The summary field a drifted check carries: how the baseline captured its keys. */
function driftField(drift: Drift | null): Pick<SummaryCheck, 'baseline_captured_with'> {
  return drift === null ? {} : { baseline_captured_with: drift.captured };
}

/**
 * What a check feeds the ratchet: its observed findings, or nothing for a run
 * that observed none, or that ran another copy of its tool than its keys were
 * captured with, whose unseen keys another copy may still report. A check that
 * failed feeds it nothing either: what fails it can hide the rest, as a syntax
 * error hides every other finding in its file from a linter, and reading those
 * as fixed would bring them back as new once the error is gone.
 */
function ratchetFeed(name: string, mask: MaskResult, drift: Drift | null, whole: boolean): CheckResult['observed'] {
  return !mask.ok || mask.observed === null || drift !== null ? null : { key: name, fp: mask.observed, whole };
}

/**
 * Run one selected check to a {@link CheckResult} — the concurrency-safe core
 * shared by the sequential (`--bail`) and wave paths. A skipped/unavailable slot
 * records a skip row and runs nothing; an active one runs, prints its status
 * line, and, once green, reports its fingerprint for the ratchet. All it shares with the
 * others is `claimed` ({@link clearSlotOutputs}), which it reads and adds to in
 * one step, so N of these can be in flight at once.
 */
async function runSelectedCheck(r: ResolvedCheck, ctx: RunContext, claimed: Set<string>): Promise<CheckResult> {
  const place = placeOf(r, ctx);
  // Skip when unresolved, or when the adapter can't run under the check's PM —
  // for example `pnpm audit` (the `security` slot) is unavailable off pnpm.
  const unavailable = r.adapter && !isAvailableUnder(r.adapter.command, r.adapter.args, place.pm) ? place.pm : null;
  if (r.skip || !r.adapter || unavailable !== null) {
    return { entry: handleSkip(r, unavailable, ctx), run: null, observed: null, newKeys: [] };
  }
  return runOneCheck(r, r.adapter, place, ctx, claimed);
}

/** The run accumulators every execution path fills. */
type Execution = {
  checks: SummaryCheck[];
  runs: CheckRun[];
  observed: Map<string, Tally>;
  /** The observed checks that read only part of their files ({@link CheckResult}'s `whole`). */
  narrowed: Set<string>;
  newKeys: string[];
  /** The checks that ran another copy of their tool than their baseline keys were captured with. */
  drifts: Drift[];
  /** The failed checks of a run that writes annotations, in the order it reports them. */
  reds: RedCheck[];
  brokeEarly: boolean;
};

/** Fold one result into the report accumulators, in call order. */
function collect(res: CheckResult, acc: Execution): void {
  acc.checks.push(res.entry);
  if (res.run) acc.runs.push(res.run);
  if (res.observed) acc.observed.set(res.observed.key, res.observed.fp);
  if (res.observed?.whole === false) acc.narrowed.add(res.observed.key);
  acc.newKeys.push(...res.newKeys);
  if (res.drift) acc.drifts.push(res.drift);
  if (res.red) acc.reds.push(res.red);
}

/** A fresh, empty {@link Execution}. */
function emptyExecution(): Execution {
  return { checks: [], runs: [], observed: new Map(), narrowed: new Set(), newKeys: [], drifts: [], reds: [], brokeEarly: false };
}

/**
 * Split `selected`, already sorted by {@link scheduleGroup}, into execution
 * waves: the `'first'` group, each distinct numeric value, and the `'last'`
 * group each become one concurrent wave, with a barrier between waves; every
 * `'single'` is its own wave so it runs with nothing else in flight. Adjacent
 * items share a wave only when their (rank, line) match and neither is a single.
 */
function partitionWaves<T extends { r: ResolvedCheck }>(items: readonly T[]): T[][] {
  const waves: T[][] = [];
  let current: T[] = [];
  let prev: ReturnType<typeof scheduleGroup> | null = null;
  for (const item of items) {
    const order = item.r.order ?? 'any';
    const at = scheduleGroup(order);
    const sameWave = prev !== null && prev.rank === at.rank && prev.line === at.line && order !== 'single';
    if (!sameWave && current.length > 0) {
      waves.push(current);
      current = [];
    }
    current.push(item);
    prev = at;
  }
  if (current.length > 0) waves.push(current);
  return waves;
}

/**
 * The wave each of `selected` runs in, by its index: 0 for the first wave, as
 * {@link partitionWaves} splits them. A `--bail` run doesn't wave, so it has
 * no use for these.
 */
export function waveIndexes(selected: readonly ResolvedCheck[]): number[] {
  const indexes = Array.from<number>({ length: selected.length }).fill(0);
  partitionWaves(selected.map((r, i) => ({ r, i }))).forEach((wave, w) => {
    for (const { i } of wave) indexes[i] = w;
  });
  return indexes;
}

/** The placeholder in an adapter's `lock` that expands to the check's target root. */
const ROOT_PLACEHOLDER = '{root}';

/**
 * The lock key a check runs under: its adapter's `lock`, with `{root}`
 * expanded to the check's target root, `.` for the repo root, or `null` when
 * the adapter declares none. Checks with equal keys never run at once, so
 * `cargo:{root}` keeps one target's cargo checks apart while another target's
 * run beside them, and a key without `{root}`, like `golangci-lint`, holds
 * across every target (R6.5).
 */
function lockKey(r: ResolvedCheck): string | null {
  const lock = r.adapter?.lock;
  return lock === undefined ? null : lock.replaceAll(ROOT_PLACEHOLDER, r.root ?? '.');
}

/** Take off `queue` the first item whose lock key no running item holds, or `undefined` when every queued item is locked out. */
function takeRunnable<T extends { key: string | null }>(queue: T[], held: ReadonlySet<string>): T | undefined {
  const at = queue.findIndex((item) => item.key === null || !held.has(item.key));
  return at === -1 ? undefined : queue.splice(at, 1)[0];
}

/**
 * Run `items` through a pool `width` workers wide: each worker takes the first
 * queued item whose lock `key` no running item holds, until the queue drains,
 * so at most `width` run at once and two with equal keys never do. A worker
 * that finds every queued item locked waits for a key to come free rather than
 * start one, so a waiting check isn't started, and its timeout, which starts
 * when it spawns, doesn't count the wait. An item is held back only while one
 * holding its key runs, so without keys, or at a `width` of 1, items start in
 * queue order. Concurrency is the worker count; each worker still processes its
 * own items one at a time. `width` is clamped to at least 1 and never exceeds
 * the item count. When an item throws, nothing more is started, what is in
 * flight is reaped, and the error is rethrown once every worker has stopped.
 */
async function runPool<T extends { key: string | null }>(items: readonly T[], width: number, worker: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) return;
  const queue = [...items];
  const held = new Set<string>();
  let freed = Promise.withResolvers<void>();
  const release = (key: string | null): void => {
    if (key === null) return;
    held.delete(key);
    freed.resolve();
    freed = Promise.withResolvers<void>();
  };
  const runHolding = async (item: T): Promise<void> => {
    if (item.key !== null) held.add(item.key);
    try {
      await worker(item);
    } finally {
      release(item.key);
    }
  };
  const runWorker = async (): Promise<void> => {
    while (queue.length > 0) {
      const item = takeRunnable(queue, held);
      // oxlint-disable-next-line no-await-in-loop -- a worker processes its items in sequence, and waits for a key to come free when every queued item is locked; concurrency is the `width` workers running this loop at once.
      await (item === undefined ? freed.promise : runHolding(item));
    }
  };
  const workers = Array.from({ length: Math.max(1, Math.min(width, items.length)) }, () => runWorker());
  try {
    await Promise.all(workers);
  } catch (err) {
    // One item threw, a full disk or an output directory removed under the
    // run, say, and the others are still going. Stop them before the error
    // leaves, or their trees outlive a run that has already reported failure.
    queue.length = 0;
    await killLiveChecks();
    await Promise.allSettled(workers);
    throw err;
  }
}

/**
 * `--bail`: the flat sequential path. Checks run one at a time in group order
 * and the run stops at the first *executed* failure — fail-fast is
 * incompatible with already-launched concurrent work, so `--concurrency` is moot
 * here (the caller notes it if one was passed), and so are lock keys, since
 * nothing overlaps. For the default set (all `'any'`)
 * this is exactly the cheapest-first order. Each check the run never reached
 * is still in the report, as a skipped row that names the one it stopped at.
 */
async function executeBail(selected: readonly ResolvedCheck[], ctx: RunContext): Promise<Execution> {
  const acc = emptyExecution();
  const claimed = new Set<string>();
  for (const [i, r] of selected.entries()) {
    // oxlint-disable-next-line no-await-in-loop -- --bail is fail-fast: checks run one at a time so the run can stop at the first failure.
    const res = await runSelectedCheck(r, ctx, claimed);
    collect(res, acc);
    if (!res.run || res.entry.ok) continue;
    const unreached = `not reached: --bail stopped at ${res.entry.name}`;
    acc.checks.push(...selected.slice(i + 1).map((rest) => skippedEntry({ ...rest, skip: rest.skip ?? unreached }, ctx.targets !== null)));
    return { ...acc, brokeEarly: true };
  }
  return acc;
}

/**
 * The wave scheduler: run each wave's members concurrently through the pool,
 * with a barrier between waves, and never two members sharing a lock key at
 * once. Results are placed by their `selected` index and assembled in that
 * order afterwards, so the report is deterministic regardless of which check
 * finishes first. Every selected check runs — there is no early stop off the
 * `--bail` path.
 */
async function executeWaves(selected: readonly ResolvedCheck[], ctx: RunContext): Promise<Execution> {
  const indexed = selected.map((r, i) => ({ r, i, key: lockKey(r) }));
  const results = Array.from<CheckResult | undefined>({ length: selected.length });
  const claimed = new Set<string>();
  for (const wave of partitionWaves(indexed)) {
    // oxlint-disable-next-line no-await-in-loop -- the between-values barrier: a wave runs to completion before the next distinct order value begins.
    await runPool(wave, ctx.concurrency, async ({ r, i }) => { results[i] = await runSelectedCheck(r, ctx, claimed); });
  }
  const acc = emptyExecution();
  for (const res of results) if (res) collect(res, acc);
  return acc;
}

/**
 * Run the selected checks, collecting rows, raw runs, observed fingerprints, and
 * `--bail` state. `--bail` takes the flat sequential path; every other run waves
 * on the effective `order` through a bounded pool.
 */
export async function executeChecks(selected: readonly ResolvedCheck[], ctx: RunContext): Promise<Execution> {
  try {
    return await (ctx.bail ? executeBail(selected, ctx) : executeWaves(selected, ctx));
  } finally {
    // A live board's rows stop counting and its held lines print however the checks ended.
    ctx.progress.close();
  }
}
