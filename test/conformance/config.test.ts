/**
 * What checkride makes of a config. A mistake in one stops the run before it
 * starts anything or touches a file, with the check and the key at fault,
 * because a gate that guesses at a config can't be trusted with a verdict.
 */

import { describe, expect, test } from 'vitest';

import { checks, entryOf, listing, project, ranIn, read, run, sh, summaryOf } from './runner.js';

describe('a config with a mistake in it', () => {
  test('stops the run before any check starts, and leaves no file', async () => {
    const dir = await project(checks({ fine: sh(': > ran', { order: 'first' }), odd: sh('true', { order: 'soon' }) }));
    const { code, stderr } = await run(dir);
    expect(code).toBe(2);
    expect(stderr).toMatch(/^checkride: invalid checkride\.config\.json: /);
    expect(await listing(dir)).toEqual(['checkride.config.json', 'package.json']);
  });

  test('is told apart by the check and the key at fault', async () => {
    const wrong = { order: 'soon', optIn: 'yes', note: 7, skipExitCode: 256, outputFile: '../report.json' };
    for (const [key, value] of Object.entries(wrong)) {
      const dir = await project(checks({ odd: sh('true', { [key]: value }) }));
      const { code, stderr } = await run(dir);
      expect(code, key).toBe(2);
      expect(stderr).toContain(`'odd' ${key} must `);
    }
  });

  test('is refused when it is JSON and no object', async () => {
    const dir = await project(null, { 'checkride.config.json': '["lint", "test"]\n' });
    const { code, stderr } = await run(dir);
    expect(code).toBe(2);
    expect(stderr).toContain('invalid checkride.config.json: ');
  });

  test('is only warned about for a key nothing reads, by its name', async () => {
    const dir = await project({ check: {}, ...checks({ fine: sh('true') }) });
    const { code, stderr } = await run(dir);
    expect(code).toBe(0);
    expect(stderr).toContain('checkride.config.json has an unknown top-level key "check"');
  });

  // Known defect: a timeout that isn't a number is taken as it is, "30s" is no
  // number of seconds, and the check runs with no limit at all.
  test.fails("is refused when a timeout isn't a number of seconds, rather than run without one", async () => {
    const dir = await project(checks({ slow: sh('true', { timeout: '30s' }) }));
    expect((await run(dir)).code).toBe(2);
  });

  // Known defect: an entry with neither a tool nor a command is passed over.
  // The check never runs, the summary doesn't list it, and nothing says so.
  test.fails('is noticed when an entry names nothing to run, rather than leave its check out', async () => {
    const dir = await project(checks({ fine: sh('true'), licences: { comand: 'sh', args: ['-c', 'exit 1'] } }));
    const { code, stderr } = await run(dir);
    expect(code === 2 || stderr.includes('licences')).toBe(true);
  });
});

describe('a config that extends another', () => {
  test('takes its checks and lets its own entries win, key by key', async () => {
    const dir = await project(
      { extends: './base.json', checks: { talk: { args: ['-c', 'echo own'] } } },
      { 'base.json': JSON.stringify(checks({ talk: sh('echo base', { description: 'From the base' }), more: sh('true') })) },
    );
    expect((await run(dir)).code).toBe(0);
    const summary = await summaryOf(dir);
    expect(ranIn(summary)).toEqual(['talk', 'more']);
    expect(entryOf(summary, 'talk').description).toBe('From the base');
    expect(await read(dir, '.check/talk.stdout.txt')).toBe('own\n');
  });

  test("is refused when the other isn't there, or extends it back", async () => {
    const missing = await project({ extends: './base.json' });
    const looping = await project({ extends: './base.json' }, { 'base.json': '{ "extends": "./checkride.config.json" }' });
    for (const dir of [missing, looping]) {
      const { code, stderr } = await run(dir);
      expect(code).toBe(2);
      expect(stderr).toContain('invalid checkride.config.json: ');
    }
  });
});

describe('a repository with no config', () => {
  test('has the links in its Markdown checked, which needs no tool', async () => {
    const dir = await project(null, { 'README.md': '# Made up\n\nSee [the guide](docs/guide.md).\n' });
    expect((await run(dir)).code).toBe(1);
    const summary = await summaryOf(dir);
    expect(ranIn(summary)).toEqual(['links']);
    expect(entryOf(summary, 'links')).toMatchObject({ ok: false, origin: 'built-in' });
  });
});
