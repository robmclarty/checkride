/**
 * Fallow 4's reports, laid out as fallow 3 laid its own out, so one set of
 * readers serves both majors: the parser in `./fallow.ts`, the baseline's
 * verdict and keys, and the `qa` readers.
 *
 * fallow 3 listed each rule's findings in an array of its own. fallow 4 lists
 * them all in one, `findings`, where each names its `rule` and carries as its
 * `details` the item fallow 3 wrote, field for field (3.59.1 and 4.1.0 over
 * the same planted findings). Each item goes back under the name it had, so a
 * finding keys the same on either major, and a baseline captured under fallow
 * 3 still grandfathers it under 4.
 *
 * Nothing here judges a finding. A report it can't lay out is refused, with
 * the reason, since one read as holding nothing would pass.
 */

import { isRecord } from '../../json.js';
import { asArray } from '../read.js';

/** The report format this reads. fallow counts it in `protocol_version`, which no release before 4 writes. */
const PROTOCOL = 1;

/** The `schema_version` a laid-out report takes, the first whose layout it's in: fallow 4 counts its own from 1 again. */
const LAYOUT = 7;

/** A parsed report. */
type Report = Record<string, unknown>;

/** A report in fallow 3's layout, or why it has none. */
type LaidOut = { ok: true; report: Report } | { ok: false; reason: string };

/** One of a report's `findings`: the rule it breaks, and fallow 3's item for it. */
type Entry = { rule: string; details: Report };

/** A field as a string, or `''` when it isn't one. */
function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** A report's `findings`, or `null` when it lists none, as a `--summary` doesn't. One in another shape still counts, as a finding that names nothing. */
function entriesOf(section: Report): Entry[] | null {
  const findings = section['findings'];
  if (!Array.isArray(findings)) return null;
  return findings.map((found: unknown) => {
    const { rule, details } = isRecord(found) ? found : {};
    return { rule: text(rule) || 'finding', details: isRecord(details) ? details : {} };
  });
}

/** `report` under the kind and the schema fallow 3 gave one, with `rest` in place of what the majors lay out differently. */
function laidOut(kind: string, report: Report, rest: Report): LaidOut {
  return { ok: true, report: { ...report, kind, schema_version: LAYOUT, ...rest } };
}

/** The refusal of a report with no `findings` to read. */
function unlisted(kind: string): LaidOut {
  return { ok: false, reason: `fallow ${kind} JSON missing findings` };
}

/** The arrays fallow 3 named for something other than the plural of their rule. */
const ARRAYS: ReadonlyMap<string, string> = new Map([
  ['boundary-coverage', 'boundary_coverage_violations'],
  ['deprecated-export-in-use', 'deprecated_exports_in_use'],
  ['dev-dependency-in-production', 'dev_dependencies_in_production'],
  ['prop-drilling', 'prop_drilling_chains'],
]);

/** The array fallow 3 listed a dead-code rule's findings in, `unused_dependencies` for `unused-dependency`. */
function arrayOf(rule: string): string {
  const plural = `${rule}s`.replace(/([^aeiou])ys$/, '$1ies').replace(/ss$/, 'ses');
  return ARRAYS.get(rule) ?? plural.replaceAll('-', '_');
}

/**
 * The dead-code report of `sections`, each a report or a section of a
 * combined one, whose gates, exit code and diagnostics `report` holds. Each
 * item keeps its rule, which is the name fallow 4 takes in its config and its
 * suppressions. The total is each section's own, which leaves out an opt-in
 * rule at `warn`, as fallow 3's did, though its summary counts it.
 */
function deadCode(report: Report, sections: readonly Report[]): LaidOut {
  const arrays: Record<string, Report[]> = {};
  let total = 0;
  for (const section of sections) {
    const entries = entriesOf(section);
    if (entries === null) return unlisted('dead-code');
    const counted = section['total_findings'];
    if (typeof counted !== 'number') return { ok: false, reason: 'fallow dead-code JSON missing total_findings' };
    total += counted;
    for (const { rule, details } of entries) (arrays[arrayOf(rule)] ??= []).push({ ...details, rule });
  }
  const { version, gate_outcomes, exit_code, workspace_diagnostics } = report;
  const entry_points = sections.find((section) => section['entry_points'] !== undefined)?.['entry_points'];
  return laidOut('dead-code', { version, gate_outcomes, exit_code, workspace_diagnostics, entry_points, summary: { total_issues: total } }, arrays);
}

/** The analyses fallow 3's dead-code report held, and the section of a combined report each has now. */
const DEAD_CODE_SECTIONS = [['dead-code', 'dead_code'], ['architecture', 'architecture']] as const;

/**
 * A combined report of the two analyses fallow 4 split fallow 3's dead-code
 * report into. A section it lacks is one that didn't run, which it has to say
 * in `skipped`. One it holds beside them is a check of its own, whose findings
 * this one would drop.
 */
function combined(report: Report): LaidOut {
  const extra = ['duplication', 'health'].filter((name) => report[name] !== undefined);
  if (extra.length > 0) {
    return { ok: false, reason: `a combined fallow report that holds ${extra.join(' and ')} too, which a check of its own reads. Run \`fallow --only-analyses dead-code,architecture\`.` };
  }
  const skipped = new Set(asArray(report['skipped']).map((one) => (isRecord(one) ? one['analysis'] : undefined)));
  const lost = DEAD_CODE_SECTIONS.find(([analysis, section]) => !isRecord(report[section]) && !skipped.has(analysis));
  const sections = DEAD_CODE_SECTIONS.map(([, section]) => report[section]).filter(isRecord);
  if (lost !== undefined || sections.length === 0) return { ok: false, reason: `fallow combined JSON missing ${lost?.[1] ?? 'dead_code and architecture'}` };
  return deadCode(report, sections);
}

/** A duplication report: its clones, and beside them any suppression comment it can't use, each naming its rule. */
function duplication(report: Report): LaidOut {
  const entries = entriesOf(report);
  if (entries === null) return unlisted('duplication');
  return laidOut('dupes', report, { clone_groups: entries.map(({ rule, details }) => (rule === 'code-duplication' ? details : { ...details, rule })) });
}

/** What fallow 3 said a function exceeded, by the thresholds it's over, sorted. */
const EXCEEDED: ReadonlyMap<string, string> = new Map([
  ['cognitive,cyclomatic', 'both'],
  ['crap,cyclomatic', 'cyclomatic_crap'],
  ['cognitive,crap', 'cognitive_crap'],
  ['cognitive,crap,cyclomatic', 'all'],
]);

/** Whether a finding is about a threshold, a function's or a file's, rather than a rule with none. */
function isMeasured({ details }: Entry): boolean {
  return typeof details['exceeded'] === 'string';
}

/** One function's findings, a threshold each, as the one item fallow 3 wrote for it. */
function asFunction(found: readonly Entry[]): Report {
  const over = found.map(({ details }) => text(details['exceeded'])).toSorted().join(',');
  return { ...found[0]?.details, exceeded: EXCEEDED.get(over) ?? over };
}

/**
 * A health report. A function over two thresholds is two findings to fallow 4
 * and was one to 3, so each function's are put together again. The rest, a
 * stylesheet's or an untested file's, each keep their rule. The gate on
 * untested code says nothing more than the findings do where they list some,
 * so it goes; fallow 3 gave no finding for it. A drilled prop is listed here
 * and gates nothing here: the dead-code report counts it.
 */
function health(report: Report): LaidOut {
  const entries = entriesOf(report)?.filter(({ rule }) => rule !== 'prop-drilling');
  if (entries === undefined) return unlisted('health');
  const functions = Map.groupBy(entries.filter(isMeasured), ({ details: { path, name, line, col } }) => JSON.stringify([path, name, line, col]));
  const others = entries.filter((entry) => !isMeasured(entry)).map(({ rule, details }) => ({ ...details, rule }));
  const { 'health-coverage-gaps': untested, ...gates } = isRecord(report['gate_outcomes']) ? report['gate_outcomes'] : {};
  const listed = entries.some(({ rule }) => rule.startsWith('untested-'));
  return laidOut('health', report, {
    findings: [...[...functions.values()].map(asFunction), ...others],
    gate_outcomes: listed || untested === undefined ? gates : { ...gates, 'health-coverage-gaps': untested },
  });
}

/** The layouts of fallow 4's kinds of report. */
const LAYOUTS: ReadonlyMap<unknown, (report: Report) => LaidOut> = new Map([
  ['dead-code', (report: Report) => deadCode(report, [report])],
  ['architecture', (report: Report) => deadCode(report, [report])],
  ['combined', combined],
  ['duplication', duplication],
  ['health', health],
]);

/**
 * `report` in fallow 3's layout: laid out again when fallow 4 wrote it, and
 * as it is when an earlier release did, or when it's no report at all, as
 * fallow's own error isn't. A kind neither major's readers know is left for
 * them to refuse, and a later format than fallow 4's is refused here.
 */
export function asFallow3(report: Report): LaidOut {
  const protocol = report['protocol_version'];
  if (protocol === undefined || report['error'] === true) return { ok: true, report };
  if (protocol !== PROTOCOL) {
    return { ok: false, reason: `unsupported fallow ${text(report['version']) || '5 or later'}; checkride reads fallow 3's and fallow 4's reports. Pin it: \`pnpm add -D fallow@4\`.` };
  }
  return LAYOUTS.get(report['kind'])?.(report) ?? { ok: true, report: { ...report, schema_version: LAYOUT } };
}
