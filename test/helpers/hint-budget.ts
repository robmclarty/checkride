/**
 * The red-run hint with no hurry on it, for a test of what the hint says.
 *
 * A red run gives its look through the baseline's history 750 ms, and prints
 * no hint when git takes longer, as git does on a loaded machine. A test that
 * expects a hint then fails, and one that expects none passes with the
 * history unread. `liftHintBudget()` gives the look as long as its test has,
 * and leaves the rest real: the run, the look and git.
 *
 * The budget itself is held by `src/__tests__/baseline-history.test.ts`, on a
 * clock that test controls.
 */

import { onTestFinished, vi } from 'vitest';

import * as baseline from '../../src/baseline/index.js';

/** Longer than any test's time limit, which is then what ends a test whose git never answers. */
const LIFTED_MS = 600_000;

const { historicalHint } = baseline;

/** Let the red-run hint wait for git, until the test that calls this ends. */
export function liftHintBudget(): void {
  const lifted = vi.spyOn(baseline, 'historicalHint');
  lifted.mockImplementation((cwd, newKeys, options) => historicalHint(cwd, newKeys, { ...options, budgetMs: LIFTED_MS }));
  onTestFinished(() => { lifted.mockRestore(); });
}
