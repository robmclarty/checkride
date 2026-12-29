/**
 * `.check/summary.json`, which gates, agents and dashboards parse. Its shape
 * is published as a JSON Schema and versioned, a field that doesn't apply is
 * left out, and each check's entry says what ran and what came of it.
 */

import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Ajv } from 'ajv';
import { describe, expect, test } from 'vitest';

import { checks, commitAll, entryOf, project, ranIn, run, sh, summaryOf, write } from './runner.js';

const SCHEMA = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'schema', 'checkride.summary.schema.json');

describe('the summary', () => {
  test('keeps to the schema checkride publishes, with every kind of check in one run', async () => {
    const dir = await project(
      checks({
        fine: sh('true'),
        broken: sh('echo why >&2; exit 3'),
        absent: { command: 'no-such-program' },
        away: sh('echo nothing to do >&2; exit 75', { skipExitCode: 75 }),
        report: sh(`printf '{ "a": 1 }'`, { outputFile: 'report.json' }),
        words: sh('echo "./a.txt:1:1: error: old"; echo "./a.txt:2:1: error: new"; exit 1', { name: 'typos' }),
      }),
      { 'checkride.baseline.json': '{ "schema_version": 1, "slots": { "words": ["a.txt::old"] } }' },
    );
    commitAll(dir);
    await run(dir, ['--digest', '--skip', 'fine']);
    const summary = await summaryOf(dir);
    const validate = new Ajv({ allErrors: true }).compile(JSON.parse(await readFile(SCHEMA, 'utf8')));
    expect(validate(summary), JSON.stringify(validate.errors)).toBe(true);
    // The run did hold every kind the schema has a rule for, or its silence would say nothing.
    expect(entryOf(summary, 'words')).toMatchObject({ baselined: 1, new_count: 1 });
    expect(entryOf(summary, 'away').skipped).toBe(true);
    expect(Object.keys(summary)).toEqual(expect.arrayContaining(['git', 'digest']));
  });

  test('always says its version, when it was written, the verdict, how many checks ran and how long it took', async () => {
    const dir = await project(checks({ fine: sh('true'), broken: sh('exit 1') }));
    await run(dir);
    const summary = await summaryOf(dir);
    expect(summary).toMatchObject({ schema_version: 1, ok: false, checks_run: 2 });
    expect(new Date(summary.timestamp).toISOString()).toBe(summary.timestamp);
    expect(summary.total_duration_ms).toBeGreaterThanOrEqual(0);
  });

  test("leaves out what doesn't apply, and never writes it as null or false", async () => {
    const dir = await project(checks({ fine: sh('true') }));
    await run(dir);
    const summary = await summaryOf(dir);
    expect(Object.keys(summary).toSorted()).toEqual(['checks', 'checks_run', 'ok', 'run', 'schema_version', 'timestamp', 'total_duration_ms']);
    expect(summary.run).toEqual({ partial: false });
    expect(Object.keys(entryOf(summary, 'fine')).toSorted()).toEqual(['adapter', 'argv', 'description', 'duration_ms', 'exit_code', 'name', 'ok', 'origin', 'output_file']);
  });

  test("keeps a check's own exit code beside the verdict on it", async () => {
    const dir = await project(checks({ fine: sh('true'), odd: sh('exit 7') }));
    await run(dir);
    const summary = await summaryOf(dir);
    expect(entryOf(summary, 'fine')).toMatchObject({ ok: true, exit_code: 0 });
    expect(entryOf(summary, 'odd')).toMatchObject({ ok: false, exit_code: 7 });
  });

  test('keeps the command as it ran, so it can be run again by hand', async () => {
    const dir = await project(checks({ spaced: sh(`printf '%s\\n' "two  words" '$HOME'`) }));
    await run(dir);
    expect(entryOf(await summaryOf(dir), 'spaced').argv).toEqual(['sh', '-c', `printf '%s\\n' "two  words" '$HOME'`]);
  });

  test("says what a check is in the config's words, and leaves the maintainers' note out", async () => {
    const dir = await project(checks({ fine: sh('true', { description: 'The door is shut', note: 'ask before changing' }) }));
    const { stderr } = await run(dir);
    const entry = entryOf(await summaryOf(dir), 'fine');
    expect(entry.description).toBe('The door is shut');
    expect(JSON.stringify(entry)).not.toContain('ask before changing');
    expect(stderr).toContain('The door is shut');
    expect(stderr).not.toContain('ask before changing');
  });

  test('lists every check of the config, the ones that sat out with their reason', async () => {
    const dir = await project(checks({ fine: sh('true'), go: sh('true', { detect: ['go.mod'] }), away: sh('exit 75', { skipExitCode: 75 }) }));
    await run(dir);
    const summary = await summaryOf(dir);
    expect(ranIn(summary)).toEqual(['fine']);
    for (const name of ['links', 'go', 'away']) {
      expect(entryOf(summary, name)).toMatchObject({ skipped: true, ok: true, exit_code: null, duration_ms: 0, output_file: null, reason: expect.any(String) });
    }
  });

  test('lists a check that --bail never reached, too', async () => {
    const dir = await project(checks({ broken: sh('exit 1', { order: 1 }), later: sh('true', { order: 2 }) }));
    await run(dir, ['--bail']);
    const summary = await summaryOf(dir);
    expect(ranIn(summary)).toEqual(['broken']);
    expect(entryOf(summary, 'later')).toMatchObject({ skipped: true, ok: true, exit_code: null, output_file: null, reason: 'not reached: --bail stopped at broken' });
  });
});

describe('the summary of a narrowed run', () => {
  test('says it is partial, and what it was narrowed to', async () => {
    const dir = await project(checks({ one: sh('true'), two: sh('true'), three: sh('true') }));
    await run(dir, ['--only', 'one,two', '--skip', 'two']);
    expect((await summaryOf(dir)).run).toEqual({ partial: true, only: ['one', 'two'], skip: ['two'] });
  });

  test('is partial when --bail stopped it, and whole when nothing did', async () => {
    const red = await project(checks({ broken: sh('exit 1', { order: 1 }), later: sh('true', { order: 2 }) }));
    const green = await project(checks({ fine: sh('true'), later: sh('true') }));
    await run(red, ['--bail']);
    await run(green, ['--bail']);
    expect((await summaryOf(red)).run['partial']).toBe(true);
    expect((await summaryOf(green)).run['partial']).toBe(false);
  });

  test('names the config and the output directory the run was given, by absolute path', async () => {
    const dir = await project(null, { 'ci/checks.json': JSON.stringify(checks({ fine: sh('true') })) });
    await run(dir, ['--config', 'ci/checks.json', '--out', 'reports']);
    expect((await summaryOf(dir, 'reports')).run).toEqual({ partial: false, config: join(dir, 'ci/checks.json'), out: join(dir, 'reports') });
  });
});

describe('the summary of a run in a git work tree', () => {
  test('names the commit the checks read, and says whether the tree held anything else', async () => {
    const dir = await project(checks({ fine: sh('true') }), { '.gitignore': '.check/\n' });
    const head = commitAll(dir);
    await run(dir);
    expect((await summaryOf(dir)).git).toEqual({ head, dirty: false });
    await write(dir, 'new.txt', 'not committed\n');
    await run(dir);
    expect((await summaryOf(dir)).git).toEqual({ head, dirty: true });
  });
});
