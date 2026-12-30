/**
 * Whether a process a test started is still there, for the tests that say a
 * stopped check leaves nothing running.
 */

import { expect } from 'vitest';

/**
 * True while `pid` names a process (signal 0 probes without delivering). An
 * empty pid file reads as 0, which names this process's own group, so the
 * SIGKILL that can follow a probe would take the test runner down with it: a
 * pid that isn't positive fails the test instead.
 */
export function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`no pid to probe: read ${pid}`);
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Expect `pid` to be gone within a second. A process that was killed still
 * answers {@link isAlive} until whatever adopted it has read its exit, which
 * takes longer on a busy machine, so one look right after the kill can find a
 * dead process there. One that is still there at the end is killed, so a test
 * that fails leaves no orphan.
 */
export async function expectGone(pid: number): Promise<void> {
  try {
    await expect.poll(() => isAlive(pid), { message: `process ${pid} is still running` }).toBe(false);
  } finally {
    if (isAlive(pid)) process.kill(pid, 'SIGKILL');
  }
}
