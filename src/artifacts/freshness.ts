/**
 * The freshness window — which `.check/` files belong to the run that wrote the
 * summary sitting beside them.
 *
 * The window is `[timestamp - total_duration_ms, ∞)`: the run's *start*, not
 * its end, because `timestamp` is stamped once every check has finished (see
 * `buildSummary` in `../orchestrator/report.ts`) and every artifact the run just wrote
 * is therefore older than it. Anything outside the window is labelled with its
 * age, never silently dropped.
 *
 * Why a window at all, and why this derivation is contract-legal:
 * `docs/plugin.md` §How the readers decide an artifact is stale.
 *
 * The `../artifacts` barrel is this module's only public surface.
 */

import type { Summary } from '../orchestrator/index.js';

/** An artifact's standing relative to the run that wrote the summary. */
export type Freshness = {
  /** `unknown` when the summary's `timestamp` could not be parsed. */
  state: 'fresh' | 'stale' | 'unknown';
  /** How long before the run started the file was written; `null` unless stale. */
  ageMs: number | null;
};

const FRESH: Freshness = { state: 'fresh', ageMs: null };
const UNKNOWN: Freshness = { state: 'unknown', ageMs: null };

/**
 * Epoch milliseconds at which the run began, or `null` when `timestamp` is not
 * a parseable date. Callers treat `null` as "cannot judge freshness" rather
 * than guessing in either direction.
 */
export function runWindowStart(summary: Summary): number | null {
  const stamped = Date.parse(summary.timestamp);
  if (Number.isNaN(stamped)) return null;
  return stamped - summary.total_duration_ms;
}

/**
 * Tolerance for a file written moments after a clock reading. File mtimes come
 * from the kernel's coarse (timer-tick) clock on Linux while `Date.now()` does
 * not, so a summary written *after* the reading routinely lands a few
 * milliseconds behind it: measured at ~47% of writes on overlayfs, and never
 * once on APFS.
 */
const MTIME_TOLERANCE_MS = 1000;

/** The earliest mtime a file written by a run started at `startedMs` can carry. */
export function writtenFrom(startedMs: number): number {
  return startedMs - MTIME_TOLERANCE_MS;
}

/** Classify one artifact's mtime against the window from {@link runWindowStart}. */
export function classifyFreshness(mtimeMs: number, windowStart: number | null): Freshness {
  if (windowStart === null) return UNKNOWN;
  if (mtimeMs >= windowStart) return FRESH;
  return { state: 'stale', ageMs: windowStart - mtimeMs };
}
