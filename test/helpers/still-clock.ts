/**
 * A clock that stands still, for a test that compares two runs. When a run
 * started and how long each check took are in its report and its summary, so
 * two runs of one repo differ there, and by how much depends on how busy the
 * machine is. With the clock stopped they don't differ, and the test can
 * compare what the runs print and write whole.
 *
 * `performance.now` is stopped on the object, since the orchestrator imports
 * `performance` from `node:perf_hooks` and Vitest's fake timers only replace
 * the global of that name. Timers keep running, so a check's time limit does
 * too.
 */

import { onTestFinished, vi } from 'vitest';

/** Stop `Date` and `performance.now` where they are, until the test that calls this ends. */
export function stopClock(): void {
  vi.useFakeTimers({ toFake: ['Date'] });
  const now = vi.spyOn(performance, 'now').mockReturnValue(0);
  onTestFinished(() => {
    now.mockRestore();
    vi.useRealTimers();
  });
}
