/**
 * More than one set of checks in a repository: a named suite, which has a
 * config, a baseline and a directory of its own, and a target, one of the
 * packages or programs in a repository, whose checks run from its folder. No
 * set ever writes over another's files.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, test } from 'vitest';

import { checks, entryOf, listing, project, ranIn, read, run, sh, summaryOf, write } from './runner.js';

const FOLDERS = { 'web/package.json': '{ "name": "web" }', 'api/package.json': '{ "name": "api" }' };
const EVALS = { 'checkride.evals.config.json': '{ "checks": { "score": { "command": "echo", "args": ["7"] } } }' };

/** A repository of these targets, each with a check that says where it runs and leaves a report. */
function targets(...names: string[]): Record<string, unknown> {
  const where = sh('pwd');
  const report = sh(`printf '{}'`, { outputFile: 'report.json' });
  return checks({ whole: sh('pwd'), unclaimed: false }, { targets: Object.fromEntries(names.map((name) => [name, { lang: 'ts', root: name, checks: { where, report } }])) });
}

describe('a named suite', () => {
  test('runs what its own config has and nothing else, and keeps its files in a directory of its own', async () => {
    const dir = await project(checks({ fine: sh('true') }), EVALS);
    expect((await run(dir, ['--suite', 'evals'])).code).toBe(0);
    const summary = await summaryOf(dir, '.check/suites/evals');
    expect(summary.suite).toBe('evals');
    expect(ranIn(summary)).toEqual(['score']);
    expect(await listing(join(dir, '.check'))).toEqual(['suites', 'suites/evals', 'suites/evals/score.stdout.txt', 'suites/evals/summary.json']);
  });

  test('is left as it was by a run of the default suite, which has no name in its summary', async () => {
    const dir = await project(checks({ fine: sh('true') }), EVALS);
    await run(dir, ['--suite', 'evals']);
    const before = await read(dir, '.check/suites/evals/summary.json');
    await run(dir);
    expect(await read(dir, '.check/suites/evals/summary.json')).toBe(before);
    expect(await summaryOf(dir)).not.toHaveProperty('suite');
  });

  test('is refused when there is none of that name, with the ones there are', async () => {
    const dir = await project(checks({ fine: sh('true') }), EVALS);
    const { code, stderr } = await run(dir, ['--suite', 'nightly']);
    expect(code).toBe(2);
    expect(stderr).toContain('checkride.nightly.config.json');
    expect(stderr).toContain('evals');
    expect(existsSync(join(dir, '.check'))).toBe(false);
  });

  test('has a baseline of its own, and never reads the default one', async () => {
    const words = checks({ words: sh('echo "./a.txt:1:1: error: old"; exit 1', { name: 'typos' }) });
    const holds = '{ "schema_version": 1, "slots": { "words": ["a.txt::old"] } }';
    const dir = await project(words, { 'checkride.evals.config.json': JSON.stringify(words), 'checkride.evals.baseline.json': holds });
    expect((await run(dir, ['--suite', 'evals'])).code).toBe(0);
    expect((await run(dir)).code).toBe(1);
    const other = await project(words, { 'checkride.evals.config.json': JSON.stringify(words), 'checkride.baseline.json': holds });
    expect((await run(other, ['--suite', 'evals'])).code).toBe(1);
    expect((await run(other)).code).toBe(0);
  });
});

describe('a target', () => {
  test('has its checks run from its own folder, under its name, and the rest run from the top', async () => {
    const dir = await project(targets('web', 'api'), FOLDERS);
    expect((await run(dir)).code).toBe(0);
    const summary = await summaryOf(dir);
    expect(entryOf(summary, 'web:where')).toMatchObject({ target: 'web', slot: 'where', cwd: 'web' });
    expect(await read(dir, '.check/web/where.stdout.txt')).toBe(`${join(dir, 'web')}\n`);
    expect(await read(dir, '.check/api/where.stdout.txt')).toBe(`${join(dir, 'api')}\n`);
    expect(await read(dir, '.check/whole.stdout.txt')).toBe(`${dir}\n`);
  });

  test("keeps its files apart from another's, and the summary says where they are", async () => {
    const dir = await project(targets('web', 'api'), FOLDERS);
    await run(dir);
    const summary = await summaryOf(dir);
    expect(entryOf(summary, 'web:report').output_file).toBe('web/report.json');
    expect(entryOf(summary, 'api:report').output_file).toBe('api/report.json');
    expect(await read(dir, '.check/api/report.json')).toBe('{}');
  });

  test('can be chosen whole, or one check of it', async () => {
    const dir = await project(targets('web', 'api'), FOLDERS);
    await run(dir, ['--only', 'web']);
    expect(ranIn(await summaryOf(dir)).toSorted()).toEqual(['web:report', 'web:where']);
    await run(dir, ['--only', 'api:where']);
    expect(ranIn(await summaryOf(dir))).toEqual(['api:where']);
  });

  test("that the config no longer has takes its files with it, and leaves anybody else's", async () => {
    const dir = await project(targets('web', 'api'), FOLDERS);
    await run(dir);
    await write(dir, '.check/api/mine.md', 'mine\n');
    await write(dir, 'checkride.config.json', JSON.stringify(targets('web')));
    await run(dir);
    expect(await listing(join(dir, '.check/api'))).toEqual(['mine.md']);
    expect(existsSync(join(dir, '.check/web/where.stdout.txt'))).toBe(true);
  });

  // Known defect: only the files right in the target's own folder are deleted.
  // `web/reports/lint.json` stays, and for good, since no later summary lists
  // the target. A repair would delete along a path, so it has to see that no
  // folder on the way is a link, or it deletes outside the output directory.
  test.fails('that the config no longer has takes a file in a folder with it', async () => {
    const report = sh(`printf '{}'`, { outputFile: 'reports/lint.json' });
    const dir = await project(checks({ unclaimed: false }, { targets: { web: { lang: 'ts', root: 'web', checks: { report } } } }), FOLDERS);
    await run(dir);
    await write(dir, 'checkride.config.json', JSON.stringify(targets('api')));
    await run(dir);
    expect(existsSync(join(dir, '.check/web'))).toBe(false);
  });
});
