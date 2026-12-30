/**
 * What the command line and the environment change. A name or a value
 * checkride can't use is refused, because a run that quietly does something
 * else than it was asked is worse than one that stops.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, test } from 'vitest';

import { checks, entryOf, listing, project, ranIn, read, run, sh, summaryOf } from './runner.js';

const TWO = checks({ one: sh('true'), two: sh('true') });

describe('--only', () => {
  test('runs the checks it names and no other, and the summary lists the ones it left out', async () => {
    const dir = await project(TWO);
    await run(dir, ['--only', 'two']);
    const summary = await summaryOf(dir);
    expect(ranIn(summary)).toEqual(['two']);
    expect(entryOf(summary, 'one')).toMatchObject({ skipped: true, reason: 'not in --only' });
  });

  test('runs a check that waits to be asked for, and so do --include and --all', async () => {
    // --all asks for checkride's own as well. These four run in any project, and one of them asks a registry.
    const own = { security: false, snippets: false, pack: false, smoke: false };
    const dir = await project(checks({ fine: sh('true'), long: sh('true', { optIn: true }), ...own }));
    await run(dir);
    expect(ranIn(await summaryOf(dir))).toEqual(['fine']);
    await run(dir, ['--only', 'long']);
    expect(ranIn(await summaryOf(dir))).toEqual(['long']);
    await run(dir, ['--include', 'long']);
    expect(ranIn(await summaryOf(dir))).toEqual(['fine', 'long']);
    await run(dir, ['--all']);
    expect(ranIn(await summaryOf(dir))).toEqual(expect.arrayContaining(['fine', 'long']));
  });
});

describe('--skip', () => {
  test('runs everything but the checks it names, and the summary lists those', async () => {
    const dir = await project(TWO);
    await run(dir, ['--skip', 'two']);
    const summary = await summaryOf(dir);
    expect(ranIn(summary)).toEqual(['one']);
    expect(entryOf(summary, 'two')).toMatchObject({ skipped: true, reason: 'skipped by --skip' });
  });

  test('narrows --only, so a check both name sits out', async () => {
    const dir = await project(TWO);
    await run(dir, ['--only', 'one,two', '--skip', 'one']);
    expect(ranIn(await summaryOf(dir))).toEqual(['two']);
  });
});

describe('a list of checks', () => {
  test('is refused when it has a name there is none of, with the names there are, and nothing runs', async () => {
    const dir = await project(TWO);
    for (const flag of ['--only', '--skip', '--include']) {
      const { code, stderr } = await run(dir, [flag, 'one,twoo']);
      expect(code, flag).toBe(2);
      expect(stderr).toMatch(new RegExp(`'twoo' in ${flag}.*\\bone\\b.*\\btwo\\b`, 's'));
    }
    expect(existsSync(join(dir, '.check'))).toBe(false);
  });

  test('is refused when it names nothing, rather than run everything or nothing', async () => {
    const dir = await project(TWO);
    expect((await run(dir, ['--only', ''])).code).toBe(2);
    expect((await run(dir, ['--skip', ' , '])).code).toBe(2);
  });

  test('is refused when a space splits it, rather than cut short', async () => {
    const dir = await project(TWO);
    const { code, stderr } = await run(dir, ['--only', 'one', 'two']);
    expect(code).toBe(2);
    expect(stderr).toContain("unexpected argument 'two': a list of checks takes commas and no spaces");
    expect(existsSync(join(dir, '.check'))).toBe(false);
  });
});

describe('a word that belongs to no flag', () => {
  test('is refused by every command that takes none, before it does anything', async () => {
    const dir = await project(TWO);
    const before = await listing(dir);
    for (const args of [['--changed', 'src/a.ts'], ['--bail', 'one'], ['fix', 'one'], ['doctor', 'one'], ['init', 'my-app'], ['agent-setup', 'one'], ['triage', '.', 'one'], ['qa', '.', 'one']]) {
      const { code, stderr } = await run(dir, args);
      expect(code, args.join(' ')).toBe(2);
      expect(stderr, args.join(' ')).toContain(`unexpected argument '${args.at(-1)}'`);
    }
    expect(await listing(dir)).toEqual(before);
  });

  test("is not what a flag after a bare `--` is, as pnpm passes on npm's", async () => {
    const dir = await project(TWO);
    expect((await run(dir, ['--', '--only', 'two'])).code).toBe(0);
    expect(ranIn(await summaryOf(dir))).toEqual(['two']);
    expect((await run(dir, ['--bail', '--', '--suite', 'gone'])).code).toBe(2);
  });
});

describe('a flag and its variable', () => {
  test('mean the same, and the flag wins', async () => {
    const dir = await project(TWO);
    await run(dir, [], { env: { CHECKRIDE_OUT: 'by-variable' } });
    expect(await listing(join(dir, 'by-variable'))).toEqual(['summary.json']);
    await run(dir, ['--out', 'by-flag'], { env: { CHECKRIDE_OUT: 'by-the-other' } });
    expect(await listing(join(dir, 'by-flag'))).toEqual(['summary.json']);
    expect(existsSync(join(dir, 'by-the-other'))).toBe(false);
  });

  test('are as good as absent when the variable is empty', async () => {
    const dir = await project(TWO);
    const { code } = await run(dir, [], { env: { CHECKRIDE_OUT: '', CHECKRIDE_CONFIG: '', CHECKRIDE_SUITE: '', CHECKRIDE_ANNOTATE: '' } });
    expect(code).toBe(0);
    expect(ranIn(await summaryOf(dir))).toEqual(['one', 'two']);
  });

  test("are refused when the config they name isn't there, never swapped for the repository's own", async () => {
    const dir = await project(TWO);
    const byFlag = await run(dir, ['--config', 'gone.json']);
    const byVariable = await run(dir, [], { env: { CHECKRIDE_CONFIG: 'gone.json' } });
    expect([byFlag.code, byVariable.code]).toEqual([2, 2]);
    expect(byFlag.stderr).toContain(`--config names a missing file: ${join(dir, 'gone.json')}`);
    expect(byVariable.stderr).toContain(`CHECKRIDE_CONFIG names a missing file: ${join(dir, 'gone.json')}`);
    expect(existsSync(join(dir, '.check'))).toBe(false);
  });
});

describe("`{out}` in a check's arguments", () => {
  test('is the output directory: `.check`, or by its whole path when the run was given one', async () => {
    const dir = await project(checks({ place: { command: 'sh', args: ['-c', 'echo "$1"', 'sh', '{out}/place.txt'] } }));
    await run(dir);
    expect(await read(dir, '.check/place.stdout.txt')).toBe('.check/place.txt\n');
    await run(dir, ['--out', 'reports']);
    expect(await read(dir, 'reports/place.stdout.txt')).toBe(`${join(dir, 'reports/place.txt')}\n`);
  });
});

describe('a value checkride has no use for', () => {
  test('is refused by name, and nothing runs', async () => {
    const dir = await project(TWO);
    const wrong = { '--concurrency': '0', '--annotate': 'gitlab', '--summary': 'markdown', '--progress': 'board', '--suite': 'Nightly' };
    for (const [flag, value] of Object.entries(wrong)) {
      const { code, stderr } = await run(dir, [flag, value]);
      expect(code, flag).toBe(2);
      expect(stderr, flag).toContain(value);
    }
    expect(existsSync(join(dir, '.check'))).toBe(false);
  });

  test('is a flag of the run given to `fix`, which says why it takes none', async () => {
    const dir = await project(TWO);
    const { code, stderr } = await run(dir, ['fix', '--annotate', 'github']);
    expect(code).toBe(2);
    expect(stderr).toContain("fix doesn't take --annotate: ");
  });
});
