import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';

import { describe, expect, test } from 'vitest';

import { killLiveGroups, signalLiveGroups, survivePipeClose, timerDelay, trackGroup } from '../proc.js';

/** A detached child that idles, and a promise for how it ended. */
function idler(): { pid: number; ended: Promise<NodeJS.Signals | null> } {
  const proc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  if (proc.pid === undefined) throw new Error('the idler did not start');
  return { pid: proc.pid, ended: new Promise((resolve) => { proc.on('exit', (_code, signal) => { resolve(signal); }); }) };
}

/** A stand-in for a standard stream: only its `error` event matters here. */
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- an EventEmitter stands in for the stream, whose `on('error')` is all the function touches.
const stream = (): NodeJS.WriteStream => new EventEmitter() as unknown as NodeJS.WriteStream;

describe('timerDelay', () => {
  test('seconds become milliseconds, held to the longest delay a timer takes', () => {
    expect(timerDelay(2)).toBe(2000);
    expect(timerDelay(2_147_483)).toBe(2_147_483_000);
    expect(timerDelay(2_147_484)).toBe(2 ** 31 - 1);
    expect(timerDelay(Number.MAX_SAFE_INTEGER)).toBe(2 ** 31 - 1);
  });
});

describe('the registry of groups in flight', () => {
  test('killLiveGroups ends a tracked group and resolves once its spawner untracks it', async () => {
    const child = idler();
    const untrack = trackGroup(child.pid);
    void child.ended.then(untrack);
    await killLiveGroups();
    expect(await child.ended).toBe('SIGTERM');
  }, 20_000);

  test('an untracked group is left alone', async () => {
    const child = idler();
    trackGroup(child.pid)();
    await killLiveGroups();
    signalLiveGroups('SIGTERM');
    await new Promise((r) => setTimeout(r, 200));
    let alive = true;
    try { process.kill(child.pid, 0); } catch { alive = false; }
    process.kill(-child.pid, 'SIGKILL');
    await child.ended;
    expect(alive).toBe(true);
  }, 20_000);

  test('signalLiveGroups signals a tracked group at once, without waiting', async () => {
    const child = idler();
    const untrack = trackGroup(child.pid);
    signalLiveGroups('SIGTERM');
    expect(await child.ended).toBe('SIGTERM');
    untrack();
  }, 20_000);

  test('a spawn that failed, with no pid, tracks nothing', async () => {
    trackGroup(undefined)();
    await killLiveGroups();
  });
});

describe('survivePipeClose', () => {
  test('a reader that went away is not an error', () => {
    const out = stream();
    survivePipeClose([out]);
    expect(() => out.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }))).not.toThrow();
  });

  test('any other stream error still throws', () => {
    const out = stream();
    survivePipeClose([out]);
    expect(() => out.emit('error', Object.assign(new Error('disk full'), { code: 'ENOSPC' }))).toThrow('disk full');
  });
});
