/**
 * `dead.json` — fallow's dead-code report, whose shape is ~35 top-level arrays
 * of which almost all are empty almost always.
 *
 * That shape is the extraction problem: printing the report's own summary block
 * means printing 35 zeroes to say "clean", and printing the arrays means
 * printing whatever the biggest one holds. So the fold is "non-empty buckets
 * only", discovered by iterating the arrays rather than matching a hand-kept
 * list of category names — fallow adds categories in minor releases, and a
 * reader with a fixed list would silently omit a new finding type.
 *
 * `total_issues` stays the authoritative count (it is what checkride gates on),
 * and the buckets explain it — so the arrays that count leaves out (advice,
 * workspace diagnostics, the per-package refs of a `changedSince` run, an
 * opt-in signal that only warns) are not buckets, or a clean run would read as
 * one non-empty bucket and zero issues. Which findings it counts is the
 * findings parser's call, {@link countedArrays}, read here rather than copied
 * so the report and the baseline's keys never disagree. Each bucket carries a
 * couple of sample labels so the finding has a location without the file
 * being opened.
 *
 * The `../qa` barrel is this module's only public surface.
 */

import { asNumberOrNull, asRecord } from '../artifacts/index.js';
import { countedArrays, deadLabel } from '../findings/index.js';

/** Buckets listed; the rest are counted. */
const TOP_BUCKETS = 8;
/** Sample labels per bucket. */
const SAMPLES_PER_BUCKET = 3;

/** One non-empty finding category. */
export type DeadBucket = {
  /** fallow's own key: `unused_exports`, `circular_dependencies`, … */
  name: string;
  count: number;
  /** A few findings, labelled `path:symbol` where the shape allows. */
  samples: string[];
};

export type DeadExtract = {
  /** fallow's authoritative count — the number checkride gates the slot on. */
  totalIssues: number | null;
  entryPoints: number | null;
  buckets: DeadBucket[];
  omittedBuckets: number;
};

/** A finding's display label: what the baseline keys it on, or that it carries nothing to name it by. */
const label = (category: string, item: unknown): string => deadLabel(category, item) ?? '(no location)';

/** Every array holding a finding `total` counts, biggest first. */
function collectBuckets(value: Record<string, unknown>, total: number): DeadBucket[] {
  return countedArrays(value, total)
    .filter(([, items]) => items.length > 0)
    .map(([name, items]) => ({ name, count: items.length, samples: items.slice(0, SAMPLES_PER_BUCKET).map((item) => label(name, item)) }))
    .toSorted((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

/**
 * Fold a parsed `dead.json` into the report model, or `null` when it carries no
 * issue count in either place fallow writes one — a report whose count cannot
 * be read must not be summarized as clean.
 */
export function extractDead(value: Record<string, unknown>): DeadExtract | null {
  const summary = asRecord(value['summary']);
  const totalIssues = asNumberOrNull(summary['total_issues']) ?? asNumberOrNull(value['total_issues']);
  if (totalIssues === null) return null;

  const buckets = collectBuckets(value, totalIssues);
  return {
    totalIssues,
    entryPoints: asNumberOrNull(asRecord(value['entry_points'])['total']),
    buckets: buckets.slice(0, TOP_BUCKETS),
    omittedBuckets: Math.max(0, buckets.length - TOP_BUCKETS),
  };
}
