/**
 * Fallow's gating verdict: pass/fail for its three slots, read from its
 * parsed report rather than its process exit code.
 *
 * Fallow fills three slots — `dead` (dead-code), `dupes` (duplication), and
 * `health` (complexity) — and checkride owns the pass/fail *verdict* for all
 * three by parsing fallow's JSON, rather than trusting its process exit code.
 * That is deliberate: fallow's exit code does NOT reliably gate. Verified
 * against fallow 3.5.0:
 *   - `fallow --format json --fail-on-issues` (combined) exits 0 with issues.
 *   - `fallow dupes --format json` exits 0 no matter how much duplication (its
 *     `--threshold` defaults to `0` = "no limit").
 *   - only `fallow dead-code`/`health` with `--fail-on-issues` exit 1 on findings.
 * and against fallow 4.1.0, which exits 0 over any finding whose rule is at
 * `warn`, as most of its rules are until a config sets them.
 * Keying pass/fail off the exit code (as the orchestrator does for every other
 * adapter) therefore let a green ✔ hide real findings. checkride reads the
 * authoritative issue count out of the JSON instead, so every fallow slot gates
 * uniformly — and an *unrecognized* schema fails loudly rather than passing
 * silently (the count can't be trusted, so the slot can't be green). What the
 * count can't say, the report's own gates do: one that failed fallow's run on
 * something other than a finding, a file it couldn't parse under
 * `failOnParseError` among them, fails the slot too. The report itself is read
 * by fallow's parser in `../findings`, the same one its fingerprint comes from.
 */

import type { FallowReport, KeyedFinding } from '../findings/index.js';
import { parseFallowReport } from '../findings/index.js';
import type { Tally } from './fingerprint.js';
import type { BaselineEntry, Excess } from './store.js';
import { applyBaseline } from './store.js';

/** The verdict for one fallow slot: pass/fail plus the baseline bookkeeping. */
export type FallowVerdict = {
  /** Slot verdict after baseline masking. */
  ok: boolean;
  /** Current findings the baseline grandfathered (the `baselined` count). */
  baselined: number;
  /** Sorted current findings the baseline does NOT cover. */
  newKeys: string[];
  /** Keys the baseline holds that this run found more often than it grandfathers. */
  excess: Excess[];
  /** How many current findings the baseline didn't grandfather. */
  newFindings: number;
  /**
   * All current findings, by key — fed to the ratchet's observed map — and
   * each grandfathered key about a file fallow couldn't read whole, which its
   * report can't say is fixed.
   */
  findings: Tally;
  /**
   * True only when the report parsed to a recognized schema. The ratchet must
   * not prune a slot's baseline from an *unreadable* run (findings unknown, not
   * "all fixed"), so an unobserved slot is preserved untouched.
   */
  observed: boolean;
  /** A one-line failure explanation for the console, or `null` when green. */
  reason: string | null;
  /**
   * Set when the report failed on something its keys don't cover, so no
   * baseline can grandfather it and none masks the check: a gate of fallow's
   * own that failed, or findings it counts with no key, with their count, and
   * the arrays of the ones with none, or how many keys it made where every
   * finding it read was keyed. `3 finding(s), 1 checkride can't key
   * (package_cycles)`, say, or `a failed \`parse-error\` gate (src/a.ts)`.
   */
  untracked?: string;
  /** True when a gate of fallow's own failed, which `reason` names. */
  gated?: true;
  /**
   * True when fallow's own error report took the place of a report: it never
   * ran its analysis (a `fallow.toml` it can't read, say), so the check
   * reached no verdict, and `reason` names fallow's message.
   */
  stopped?: true;
};

/** A report that could be read. */
type ReadReport = Extract<FallowReport, { ok: true }>;

/** What a reason says of a report, its parts joined, or `null` when it has nothing to say. */
function saying(parts: readonly (string | null)[]): string | null {
  const said = parts.filter((part) => part !== null);
  return said.length === 0 ? null : said.join(', and ');
}

/** The gates of fallow's own that failed, or that it couldn't judge, as a reason names them, or `null` when none did. */
function gatesFailed({ gates }: ReadReport): string | null {
  return saying(gates.map(({ name, file, unmeasured }) => `${unmeasured ? 'an unmeasured' : 'a failed'} \`${name}\` gate${file ? ` (${file})` : ''}`));
}

/** The findings of a report its keys don't cover, or `null` when they cover each one it counts, or it counts none. */
function keysMiss(report: ReadReport): string | null {
  if (report.fullyTracked || report.issueCount === 0) return null;
  const count = `${report.issueCount} finding(s)`;
  const { unkeyed } = report;
  if (unkeyed.length === 0) return `${count}, and checkride keyed ${report.findings.length}`;
  return `${count}, ${unkeyed.length} checkride can't key (${[...new Set(unkeyed)].toSorted().join(', ')})`;
}

/**
 * The key an earlier release gave a dead-code finding whose symbol it didn't
 * read: its file and position. Through 0.27 that was a duplicate export alias,
 * a namespace escape, a dependency override, an uncaught error tag, a constant
 * parameter and a low-signal test.
 */
function positionalKey({ key, file, line, column }: KeyedFinding): string {
  const [, category = ''] = key.split(':');
  return [`dead-code:${category}:${file}`, line, column === undefined ? undefined : column - 1].filter((part) => part !== undefined).join(':');
}

/**
 * How many findings a report holds under each key: a finding's own, or the
 * positional one an earlier release grandfathered it under, where `entry`
 * still holds that.
 */
function tallyOf(findings: readonly KeyedFinding[], entry: BaselineEntry | null): Tally {
  const held = new Set(entry?.keys);
  const tally = new Map<string, number>();
  for (const found of findings) {
    const old = positionalKey(found);
    const key = held.has(old) ? old : found.key;
    tally.set(key, (tally.get(key) ?? 0) + 1);
  }
  return tally;
}

/**
 * `findings` as the ratchet reads them: a file fallow couldn't read whole
 * (`unread`) keeps each key `entry` grandfathers in it, at its count, since a
 * syntax error hides a file's findings while the report still passes, and
 * pruning them would bring them back as new once the file parses.
 */
function withUnread(findings: Tally, unread: readonly string[], { keys, counts }: BaselineEntry): Tally {
  const hidden = keys.filter((key) => unread.some((file) => key.includes(file)));
  return new Map([...findings, ...hidden.map((key) => [key, counts?.[key] ?? 1] as const)]);
}

/**
 * Decide a fallow slot's verdict from its raw JSON and (optionally) the slot's
 * baseline entry. `entry === null` means no baseline is active (a
 * plain run or a `checkride baseline` capture): the verdict is simply whether
 * fallow found anything. With a baseline, findings are masked — the slot passes
 * when every current finding is grandfathered and fails on any new one.
 *
 * A report whose keys don't map one-per-finding onto its issue count — an
 * un-keyable finding, or a key produced for something the count doesn't include
 * — has findings that can't be individually grandfathered; a baseline must never
 * mask such a slot to green, so it stays at the raw findings-based verdict, and
 * its reason names what the keys miss ({@link keysMiss}). A key
 * *collision* (two findings sharing a key) is not un-keyable — both are keyed,
 * and the key's count says how many share it, so a counted baseline
 * grandfathers both and no third, and one captured before counts any number.
 * A gate of fallow's own that failed holds the slot red the same way, whatever
 * its findings.
 * Correctness over precision: better to keep re-surfacing a finding than to
 * silently pass one. `root` is the check's root, which the keys' paths are
 * joined onto, as fallow's parser joins them for its fingerprint.
 */
export function fallowVerdict(raw: string, entry: BaselineEntry | null, root?: string): FallowVerdict {
  const parsed = parseFallowReport(raw, { root });
  if (!parsed.ok) {
    const stopped = parsed.stopped === true ? { stopped: true as const } : {};
    return { ok: false, baselined: 0, newKeys: [], excess: [], newFindings: 0, findings: new Map(), observed: false, reason: parsed.reason, ...stopped };
  }
  // Every counted fallow finding gates, so every key is a gating key.
  const findings = tallyOf(parsed.findings, entry);
  const gates = gatesFailed(parsed);
  const failed = saying([parsed.issueCount === 0 ? null : `${parsed.issueCount} finding(s)`, gates]);
  const untracked = saying([keysMiss(parsed), gates]);
  const why = { ...(untracked === null ? {} : { untracked }), ...(gates === null ? {} : { gated: true as const }) };

  if (entry === null) {
    return { ok: failed === null, baselined: 0, newKeys: [], excess: [], newFindings: 0, findings, observed: true, reason: failed, ...why };
  }

  const adj = applyBaseline(findings, entry, failed === null);
  // Findings the keys don't cover block masking: hold the slot at its raw
  // verdict. A key collision does NOT (both findings are keyed, so the report
  // stays fully tracked), so it coarsens the baseline instead of disabling it. A
  // *deduplicated* size comparison could not tell the two apart, which is what
  // disabled the whole slot on any collision. The reason names what the keys
  // miss, since the slot stays red with every key it has grandfathered.
  const masked = { baselined: adj.baselined, newKeys: adj.newKeys, excess: adj.excess, newFindings: adj.newFindings, findings: withUnread(findings, parsed.unread, entry), observed: true, ...why };
  if (untracked !== null) return { ok: false, ...masked, reason: `${untracked}, so the baseline can't mask the check` };
  // Fully tracked: a masked slot (all findings grandfathered) is green; a slot
  // that fails does so on `newKeys` and `excess`, which the orchestrator lists —
  // so no extra reason line is needed either way.
  return { ok: adj.ok, ...masked, reason: null };
}
