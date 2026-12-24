/**
 * What a run survives: a check that never ends, one that never stops
 * printing, one that leaves something running, a signal, a kill, and another
 * run at the same time. None of them may hang the run, leave a check behind
 * it, or leave a file half-written.
 *
 * A check here says it's under way by writing a file, so a case waits for
 * that and never for a time. Whatever is left running ends by itself within
 * ninety seconds, and the case that left it running ends it.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, onTestFinished, test } from 'vitest';

import { appears, checks, entryOf, listing, project, read, run, sh, start, summaryOf, until, write } from './runner.js';

/** Shell that starts a process of its own and leaves its id in the file `pid`, whole from the moment it's there. */
const CHILD = 'sleep 90 & echo $! > pid.new; mv pid.new pid';

/**
 * The id of the process a check started, while it runs: `null` once it's gone,
 * or when the check never got as far as starting it. It's asked for by its
 * command as well, so an id the system has given to another process since is
 * never taken for it.
 */
function childOf(dir: string): number | null {
  const file = join(dir, 'pid');
  if (!existsSync(file)) return null;
  const id = readFileSync(file, 'utf8').trim();
  const { stdout } = spawnSync('ps', ['-o', 'command=', '-p', id], { encoding: 'utf8' });
  return stdout.trim() === 'sleep 90' ? Number(id) : null;
}

/** End the process a check left running, when the case ends. */
function endChild(dir: string): void {
  onTestFinished(() => {
    const child = childOf(dir);
    if (child !== null) process.kill(child, 'SIGKILL');
  });
}

/** Wait until the process a check started is gone, however long a busy machine takes to end it. */
async function childGone(dir: string): Promise<void> {
  await expect.poll(() => childOf(dir), { timeout: 45_000, interval: 50 }).toBeNull();
}

describe('a check out of time', () => {
  test('takes everything it started with it', async () => {
    const dir = await project(checks({ slow: sh(`${CHILD}; wait`, { timeout: 2 }) }));
    endChild(dir);
    await run(dir);
    await childGone(dir);
  });

  test("is stopped even when it won't stop by itself", async () => {
    const dir = await project(checks({ stubborn: sh(`trap '' TERM; ${CHILD}; wait; sleep 90`, { timeout: 1 }) }));
    endChild(dir);
    expect((await run(dir)).code).toBe(1);
    expect(entryOf(await summaryOf(dir), 'stubborn').reason).toBe('timed out after 1s');
    await childGone(dir);
  });
});

describe('a check that never stops printing', () => {
  test('is stopped at 128 MB, and the reason says so', async () => {
    const dir = await project(checks({ endless: sh('yes checkride') }));
    expect((await run(dir)).code).toBe(1);
    expect(entryOf(await summaryOf(dir), 'endless')).toMatchObject({ ok: false, exit_code: -1, reason: expect.stringContaining('output exceeded 128 MB') });
  });
});

describe('a check that leaves something running', () => {
  test("doesn't hold the run or change its verdict, and what it left is left alone", async () => {
    const dir = await project(checks({ server: sh(`${CHILD}; echo started`) }));
    endChild(dir);
    expect((await run(dir)).code).toBe(0);
    expect(await read(dir, '.check/server.stdout.txt')).toBe('started\n');
    expect(childOf(dir)).not.toBeNull();
  });
});

describe('a signal', () => {
  test('of any kind ends the run by that signal, and takes every check along', async () => {
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const) {
      const dir = await project(checks({ slow: sh(`${CHILD}; wait`) }));
      endChild(dir);
      const { child, finished } = start(dir);
      await appears(join(dir, 'pid'));
      child.kill(signal);
      expect(await finished).toMatchObject({ code: null, signal });
      await childGone(dir);
    }
  });
});

describe('a run killed outright', () => {
  test('leaves the summary of the run before it, whole', async () => {
    const dir = await project(checks({ slow: sh(`[ -e slowly ] || exit 0; ${CHILD}; wait`) }));
    endChild(dir);
    await run(dir);
    const before = await read(dir, '.check/summary.json');
    await write(dir, 'slowly', '');
    const { child, finished } = start(dir);
    await appears(join(dir, 'pid'));
    child.kill('SIGKILL');
    expect((await finished).signal).toBe('SIGKILL');
    expect(await read(dir, '.check/summary.json')).toBe(before);
  });
});

describe('two runs at once', () => {
  /** A check that says which run it's of, and ends once the other run's check is under way too. */
  const meeting = checks({ meet: sh(`: > "$ME"; ${until('"$OTHER"')}; echo "$ME"`) });
  const ONE = { env: { ME: 'one', OTHER: 'two' } };
  const TWO = { env: { ME: 'two', OTHER: 'one' } };

  test('with a directory each, keep their files apart', async () => {
    const dir = await project(meeting);
    const both = await Promise.all([run(dir, ['--out', 'first'], ONE), run(dir, ['--out', 'second'], TWO)]);
    expect(both.map(({ code }) => code)).toEqual([0, 0]);
    expect(await read(dir, 'first/meet.stdout.txt')).toBe('one\n');
    expect(await read(dir, 'second/meet.stdout.txt')).toBe('two\n');
  });

  test('in one directory, both end well, and the summary there is one of theirs, whole', async () => {
    const dir = await project(meeting);
    const both = await Promise.all([run(dir, ['--json'], ONE), run(dir, ['--json'], TWO)]);
    expect(both.map(({ code }) => code)).toEqual([0, 0]);
    expect(both.map(({ stdout }) => stdout)).toContain(await read(dir, '.check/summary.json'));
    expect(await listing(join(dir, '.check'))).toEqual(['meet.stdout.txt', 'summary.json']);
  });
});
