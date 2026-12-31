/**
 * Assembling the triage report — everything the skill reasons over, and nothing
 * it would have to open a file to learn.
 *
 * The shape is deliberately a *model*, not text: the run's provenance, one row
 * per slot with its raw output located and sized, what the run did and did not
 * cover, and the traps (vacuous green, narrow green, baselined findings, stale
 * artifacts) each surfaced as its own field. Rendering is `./render.ts`'s job.
 *
 * Two facts drive almost all of it. First, the summary is an index, not
 * evidence: it is overwritten by every run, so triage runs the gate itself and
 * then checks that the summary on disk is the one that run wrote. Second, sizes
 * are the product: `mutation.json` is 2.3 MB in this repo, and a reader that
 * reports contents instead of bytes has spent the context it exists to save.
 */

import type { ArtifactFile, RawOutput, SummaryRead } from '../artifacts/index.js';
import { artifactStem, listArtifacts, OUT_ENV, readOutput, resolveRawOutput, runWindowStart, statArtifact, writtenFrom } from '../artifacts/index.js';
import { configuredSlots } from '../config.js';
import { DIGEST_FILE } from '../digest/index.js';
import type { Summary, SummaryCheck } from '../orchestrator/index.js';
import type { Suite } from '../suite.js';
import { DEFAULT_SUITE, suiteFlags, suiteOutDir } from '../suite.js';
import type { DoctorFold } from './doctor-fold.js';
import { foldDoctor } from './doctor-fold.js';
import type { TriageEnv } from './env.js';
import type { GateOutcome } from './gate.js';
import { isHarnessProblem, runGate } from './gate.js';

export type SlotStatus = 'pass' | 'fail' | 'skipped';

/** One slot as the report presents it: outcome, plus where its bytes are. */
export type SlotRow = {
  slot: string;
  adapter: string | null;
  status: SlotStatus;
  exitCode: number | null;
  durationMs: number;
  /** Findings a committed baseline grandfathered; `null` when none were masked. */
  baselined: number | null;
  /** Findings a committed baseline didn't grandfather, on a check that failed on them, with the first of their keys; `null` otherwise. */
  newFindings: { count: number; keys: string[] } | null;
  /** Why a skipped slot sat out, or why a failed one said it failed: refused before it spawned, or findings behind a clean exit. */
  reason: string | null;
  raw: RawOutput | null;
};

/** What the run actually verified — and, where knowable, what it did not. */
export type Coverage = {
  ran: string[];
  skipped: string[];
  /**
   * Slots named in `checkride.config.json` and not disabled, or `null` when the
   * repo has no config file (the default catalogue applies and this reader will
   * not guess at it).
   */
  configured: string[] | null;
  /** Configured slots with no entry in this run's summary at all. */
  uncovered: string[];
  /**
   * Whether the run saw less than the whole pipeline: the summary's own
   * `run.partial`, or for a summary from before that field, a selection flag
   * in the script or a configured slot with no entry. A slot the config marks
   * `optIn` has no entry on a full run, and leaves it full.
   */
  narrow: boolean;
};

export type TriageReport = {
  /**
   * The output directory as the report names it: relative to the repo when it
   * sits inside it (`.check` by default), absolute otherwise.
   */
  outLabel: string;
  /** The suite the report is of, whose config and baseline its lines name. */
  suite: Suite;
  gate: GateOutcome;
  /** Present only on the broken-harness branch, where it is the diagnosis. */
  doctor: DoctorFold | null;
  summary: SummaryRead;
  /**
   * Whether the summary on disk was written by the run just made. `null` when
   * there is no readable summary, or no run to compare it against.
   */
  fromThisRun: boolean | null;
  rows: SlotRow[];
  failing: SlotRow[];
  coverage: Coverage;
  /** `ok: true` with `checks_run: 0` — nothing was verified. */
  vacuous: boolean;
  /** `digest.md` in the output directory; its existence means the run that wrote it had failures. */
  digest: ArtifactFile | null;
  /** Every measured file older than this run's start, deduped by path. */
  stale: ArtifactFile[];
  /**
   * Every file in the output directory, measured — populated only when the summary could
   * not be parsed, because there {@link rows} is empty for want of an index
   * rather than for want of artifacts, and this listing is the only inventory
   * left. `null` whenever the summary *was* parsed: the rows are the index then,
   * and repeating the directory beside them would be noise.
   */
  checkDir: ArtifactFile[] | null;
};

function statusOf(check: SummaryCheck): SlotStatus {
  if (check.skipped === true) return 'skipped';
  return check.ok ? 'pass' : 'fail';
}

async function buildRow(checkDir: string, check: SummaryCheck, windowStart: number | null): Promise<SlotRow> {
  // A skipped slot produced no output; any file under its name is a leftover
  // from an earlier run, and offering it would be the stale read this module
  // exists to prevent.
  const raw = check.skipped === true ? null : await resolveRawOutput(checkDir, artifactStem(check), check.output_file, windowStart);
  return {
    slot: check.name,
    adapter: check.adapter,
    status: statusOf(check),
    exitCode: check.exit_code,
    durationMs: check.duration_ms,
    baselined: check.baselined ?? null,
    newFindings: check.new_count === undefined ? null : { count: check.new_count, keys: check.new ?? [] },
    reason: check.reason ?? null,
    raw,
  };
}

function buildCoverage(cwd: string, rows: readonly SlotRow[], summary: SummaryRead, suite: Suite, flags: readonly string[]): Coverage {
  const configured = configuredSlots(cwd, suite.configFile);
  const run: Partial<Summary> = summary.state === 'ok' ? summary.summary : {};
  const checks = run.checks ?? [];
  // A slot configured at the top level is covered by any target's check of it.
  const present = new Set([...rows.map((r) => r.slot), ...checks.flatMap((c) => (c.slot === undefined ? [] : [c.slot]))]);
  const uncovered = (configured ?? []).filter((slot) => !present.has(slot));
  return {
    ran: rows.filter((r) => r.status !== 'skipped').map((r) => r.slot),
    skipped: rows.filter((r) => r.status === 'skipped').map((r) => r.slot),
    configured,
    uncovered,
    narrow: run.run?.partial ?? (flags.length > 0 || uncovered.length > 0),
  };
}

/** Whether the summary on disk is the one the gate just wrote. */
function writtenByThisRun(summary: SummaryRead, gate: GateOutcome): boolean | null {
  if (summary.state === 'missing' || summary.state === 'unreadable') return null;
  if (gate.verdict === 'not-run') return null;
  return summary.mtimeMs >= writtenFrom(gate.startedMs);
}

/** Every stale file the run measured, deduped — a stale read is the classic wrong answer. */
function collectStale(rows: readonly SlotRow[], digest: ArtifactFile | null): ArtifactFile[] {
  const measured = [...rows.flatMap((r) => r.raw?.candidates ?? []), ...(digest ? [digest] : [])];
  const stale = new Map<string, ArtifactFile>();
  for (const file of measured) {
    if (file.freshness.state === 'stale') stale.set(file.path, file);
  }
  return [...stale.values()];
}

type Artifacts = {
  label: string;
  summary: SummaryRead;
  rows: SlotRow[];
  digest: ArtifactFile | null;
  checkDir: ArtifactFile[] | null;
};

/**
 * When the summary is gone, an anchor for judging what in the output
 * directory is a leftover. The contract window comes from the summary's own `timestamp`, so an
 * unparseable summary leaves none — but the reader *ran the gate* and knows
 * when it started, which is a strictly better anchor than giving up and
 * labelling every file `?`. Not applied to the parsed path, where the
 * documented derivation in `../artifacts/freshness.ts` is the contract.
 */
function gateAnchor(gate: GateOutcome): number | null {
  return gate.verdict === 'not-run' ? null : writtenFrom(gate.startedMs);
}

/** Read everything the run left in `out`, measuring and never opening. */
async function readArtifacts(cwd: string, out: string, gate: GateOutcome): Promise<Artifacts> {
  const { dir: checkDir, label, summary } = await readOutput(cwd, out);
  if (checkDir === null) return { label, summary, rows: [], digest: null, checkDir: [] };
  const parsed = summary.state === 'ok';
  const windowStart = parsed ? runWindowStart(summary.summary) : null;
  // An earlier run's own window would call everything that run left fresh, so it's judged by this run's start.
  const anchor = parsed && writtenByThisRun(summary, gate) !== false ? windowStart : gateAnchor(gate);
  const checks: readonly SummaryCheck[] = summary.state === 'ok' ? summary.summary.checks : [];
  const [rows, digest, listing] = await Promise.all([
    Promise.all(checks.map((check) => buildRow(checkDir, check, anchor))),
    statArtifact(checkDir, DIGEST_FILE, anchor),
    parsed ? Promise.resolve(null) : listArtifacts(checkDir, anchor),
  ]);
  return { label, summary, rows, digest, checkDir: listing };
}

function isVacuous(summary: SummaryRead): boolean {
  return summary.state === 'ok' && summary.summary.ok && summary.summary.checks_run === 0;
}

/**
 * Run the gate, then read what it wrote. On the broken-harness branch `doctor`
 * is folded in first, because there the environment is the finding and the
 * slot table is not evidence of anything. `out` is the output directory
 * `--out` or `CHECKRIDE_OUT` named, or `null` for `<cwd>/.check`; a named one
 * reaches the gate's run and doctor as `CHECKRIDE_OUT`, so the run writes
 * where this reader reads. `suite` is the suite to triage, the default
 * one when omitted: a named one reaches the run, and doctor, as `--suite <name>`
 * after the entry command, as `gate --suite` passes it, and this reader reads
 * the suite's output directory and config.
 */
export async function triage(cwd: string, env: TriageEnv, out: string | null = null, suite: Suite = DEFAULT_SUITE): Promise<TriageReport> {
  const dir = out ?? suiteOutDir(cwd, suite);
  const vars: Record<string, string> = out === null ? {} : { [OUT_ENV]: out };
  const flags = suiteFlags(suite);
  const gate = await runGate(cwd, env, { dir, vars, flags });
  const doctor = isHarnessProblem(gate.verdict) ? await foldDoctor(cwd, env, vars, flags) : null;
  const { label, summary, rows, digest, checkDir } = await readArtifacts(cwd, dir, gate);
  const fromThisRun = writtenByThisRun(summary, gate);
  return {
    outLabel: label,
    suite,
    gate,
    doctor,
    summary,
    fromThisRun,
    rows,
    // A summary an earlier run left says nothing of what failed in this one.
    failing: fromThisRun === false ? [] : rows.filter((r) => r.status === 'fail'),
    coverage: buildCoverage(cwd, rows, summary, suite, gate.narrowingFlags),
    vacuous: isVacuous(summary),
    digest,
    stale: collectStale(rows, digest),
    checkDir,
  };
}
