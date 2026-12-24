/**
 * How one check is judged: passed, failed or skipped. Its exit code decides.
 * A check that says it has nothing to do here is skipped, never counted as
 * passed, and one that couldn't start or didn't finish has failed.
 */

import { join } from 'node:path';

import { describe, expect, test } from 'vitest';

import { checks, entryOf, listing, project, ranIn, run, sh, summaryOf, write } from './runner.js';

describe('a check', () => {
  test('is judged by its exit code, never by what it printed', async () => {
    const dir = await project(checks({ gloomy: sh('echo "ERROR: 3 failed" >&2'), cheerful: sh('echo "0 errors"; exit 1') }));
    await run(dir);
    const summary = await summaryOf(dir);
    expect(entryOf(summary, 'gloomy').ok).toBe(true);
    expect(entryOf(summary, 'cheerful').ok).toBe(false);
  });

  test("has failed when its program isn't installed, and the reason names the program", async () => {
    const dir = await project(checks({ absent: { command: 'no-such-program' } }));
    await run(dir);
    expect(entryOf(await summaryOf(dir), 'absent')).toMatchObject({ ok: false, exit_code: -1, reason: expect.stringContaining('no-such-program') });
  });

  test('is skipped when the config turns it off, and the reason says so', async () => {
    const dir = await project(checks({ fine: sh('true') }));
    await run(dir);
    expect(entryOf(await summaryOf(dir), 'links')).toMatchObject({ skipped: true, reason: 'disabled in checkride.config.json' });
  });

  test('is skipped while none of its detect files is there, and runs once one is', async () => {
    const dir = await project(checks({ go: sh('true', { detect: ['go.work', 'go.mod'] }) }));
    await run(dir);
    expect(entryOf(await summaryOf(dir), 'go')).toMatchObject({ skipped: true, reason: 'no detect file present' });
    await write(dir, 'go.mod', 'module made/up\n');
    await run(dir);
    expect(ranIn(await summaryOf(dir))).toEqual(['go']);
  });
});

describe('a check that exits its skipExitCode', () => {
  test('is skipped and not counted as run, with its last line on stderr as the reason', async () => {
    const dir = await project(checks({ fine: sh('true'), docker: sh('echo looking >&2; echo no docker here >&2; exit 75', { skipExitCode: 75 }) }));
    const { code } = await run(dir);
    const summary = await summaryOf(dir);
    expect(code).toBe(0);
    expect(summary.checks_run).toBe(1);
    expect(entryOf(summary, 'docker')).toMatchObject({ skipped: true, exit_code: null, reason: 'no docker here (exit 75)' });
  });

  test('has a reason even when it wrote none', async () => {
    const dir = await project(checks({ docker: sh('exit 75', { skipExitCode: 75 }) }));
    await run(dir);
    expect(entryOf(await summaryOf(dir), 'docker').reason).toBe('skipped itself (exit 75)');
  });

  test('leaves no file, not even the one its last run left', async () => {
    const dir = await project(checks({ docker: sh('echo said; [ ! -e away ] || exit 75', { skipExitCode: 75 }) }));
    await run(dir);
    expect(await listing(join(dir, '.check'))).toEqual(['docker.stdout.txt', 'summary.json']);
    await write(dir, 'away', '');
    await run(dir);
    expect(await listing(join(dir, '.check'))).toEqual(['summary.json']);
  });

  test('has failed like any other when it exits something else', async () => {
    const dir = await project(checks({ docker: sh('exit 1', { skipExitCode: 75 }) }));
    expect((await run(dir)).code).toBe(1);
    expect(entryOf(await summaryOf(dir), 'docker')).toMatchObject({ ok: false, exit_code: 1 });
  });
});

describe("a check that doesn't finish", () => {
  test('has failed once its time is up, and the reason says how long it had', async () => {
    const dir = await project(checks({ slow: sh('printf working >&2; sleep 90', { timeout: 1 }) }));
    expect((await run(dir)).code).toBe(1);
    expect(entryOf(await summaryOf(dir), 'slow')).toMatchObject({ ok: false, exit_code: -1, reason: 'timed out after 1s' });
  });

  test("has the config's timeout, unless it sets its own, where 0 means none", async () => {
    const dir = await project(checks({ slow: sh('sleep 90'), own: sh('sleep 2', { timeout: 300 }), free: sh('sleep 2', { timeout: 0 }) }, { timeout: 1 }));
    await run(dir);
    const summary = await summaryOf(dir);
    expect(entryOf(summary, 'slow').reason).toBe('timed out after 1s');
    expect(entryOf(summary, 'own').ok).toBe(true);
    expect(entryOf(summary, 'free').ok).toBe(true);
  });

  test('has failed when something killed it', async () => {
    const dir = await project(checks({ killed: sh('kill -KILL $$') }));
    expect((await run(dir)).code).toBe(1);
    expect(entryOf(await summaryOf(dir), 'killed')).toMatchObject({ ok: false, exit_code: -1 });
  });

  // Known defect: the signal is dropped, so the entry has no reason, and the
  // report says `no output captured (exit -1)`.
  test.fails('says what stopped it when something killed it', async () => {
    const dir = await project(checks({ killed: sh('kill -KILL $$') }));
    await run(dir);
    expect(entryOf(await summaryOf(dir), 'killed').reason).toMatch(/kill/i);
  });
});
