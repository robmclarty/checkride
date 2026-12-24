/**
 * The exit code, the one thing every caller reads: 0 when every check that
 * ran passed, 1 when one failed, and 2 when checkride couldn't do its work. A
 * gate, a CI job and an agent each act on it alone, and 1 and 2 ask for
 * different people: one for whoever wrote the code, the other for whoever set
 * checkride up.
 */

import { describe, expect, test } from 'vitest';

import { checks, project, ranIn, run, sh, summaryOf } from './runner.js';

describe('the exit code', () => {
  test('is 0 when every check passed', async () => {
    const dir = await project(checks({ one: sh('true'), two: sh('true') }));
    expect((await run(dir)).code).toBe(0);
  });

  test('is 1 when a check failed, whatever code the check failed with', async () => {
    const dir = await project(checks({ odd: sh('exit 7') }));
    expect((await run(dir)).code).toBe(1);
  });

  test('is 1 when one check of several failed, and the others ran all the same', async () => {
    const dir = await project(checks({ bad: sh('exit 1', { order: 1 }), good: sh('true', { order: 2 }) }));
    expect((await run(dir)).code).toBe(1);
    expect(ranIn(await summaryOf(dir))).toEqual(['bad', 'good']);
  });

  test("is 1 when a check's program isn't installed, since a check that can't run hasn't passed", async () => {
    const dir = await project(checks({ absent: { command: 'no-such-program' } }));
    expect((await run(dir)).code).toBe(1);
  });

  test('is 0 when no check ran, so a new repository can look around', async () => {
    const dir = await project(checks({}));
    expect((await run(dir)).code).toBe(0);
    expect((await summaryOf(dir)).checks_run).toBe(0);
  });

  test('is 2 under --strict when no check ran, so a gate never passes on nothing', async () => {
    const dir = await project(checks({}));
    expect((await run(dir, ['--strict'])).code).toBe(2);
  });

  test('is 2 under --strict when the only check there skipped itself', async () => {
    const dir = await project(checks({ away: sh('exit 75', { skipExitCode: 75 }) }));
    expect((await run(dir, ['--strict'])).code).toBe(2);
  });

  test('is 0 under --strict once one check ran and passed', async () => {
    const dir = await project(checks({ fine: sh('true') }));
    expect((await run(dir, ['--strict'])).code).toBe(0);
  });

  test("is 2 when the config isn't JSON", async () => {
    const dir = await project(null, { 'checkride.config.json': '{ "checks": ' });
    expect((await run(dir)).code).toBe(2);
  });

  test('is 2 for a command there is none of', async () => {
    const dir = await project(checks({ fine: sh('true') }));
    expect((await run(dir, ['chekc'])).code).toBe(2);
  });

  // Known defect: the name is looked up in a plain object, which finds what
  // every object inherits, and the run dies on it with a stack trace and 1.
  test.fails('is 2 for a command there is none of that every JavaScript object has', async () => {
    const dir = await project(checks({ fine: sh('true') }));
    expect((await run(dir, ['constructor'])).code).toBe(2);
  });

  test('is 2 for a flag there is none of', async () => {
    const dir = await project(checks({ fine: sh('true') }));
    expect((await run(dir, ['--no-such-flag'])).code).toBe(2);
  });

  test("is 2 when checkride can't write its files, whatever the checks would have said", async () => {
    const dir = await project(checks({ fine: sh('true') }), { '.check': 'a file where the directory goes\n' });
    expect((await run(dir)).code).toBe(2);
  });

  test('is 0 for --version and --help, which check nothing', async () => {
    const dir = await project(checks({ broken: sh('exit 1') }));
    expect((await run(dir, ['--version'])).code).toBe(0);
    expect((await run(dir, ['--help'])).code).toBe(0);
  });
});
