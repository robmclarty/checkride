/**
 * `checkride.baseline.json`, the debt a repository has agreed to live with
 * for now. What it holds doesn't fail a run, anything else does, and it only
 * ever shrinks unless a person asks for more, so it can't be a way round the
 * gate.
 *
 * The check here stands in for a spell checker: it prints the lines of the
 * file `found`, in the form typos has, and fails when there are any.
 */

import { join } from 'node:path';

import { describe, expect, test } from 'vitest';

import { checks, commitAll, entryOf, project, read, run, sh, summaryOf, write } from './runner.js';

const FILE = 'checkride.baseline.json';
const CONFIG = checks({ words: sh('cat found; [ ! -s found ]', { name: 'typos' }), other: sh('true') });

/** What the tool prints for these words, a line each. */
function finds(...words: string[]): string {
  return words.map((word, i) => `./a.txt:${i + 1}:1: error: ${word}\n`).join('');
}

/** A baseline that holds these words. */
function holds(...words: string[]): string {
  return JSON.stringify({ schema_version: 1, slots: { words: words.map((word) => `a.txt::${word}`) } });
}

/** The keys the baseline in `dir` holds for the check. */
async function held(dir: string): Promise<unknown> {
  const { slots }: { slots: Record<string, unknown> } = JSON.parse(await read(dir, FILE));
  return slots['words'];
}

/** A repository whose last commit, `sha`, holds `gone` and `old`, and whose tree holds `new` and `old`. */
async function grown(): Promise<{ dir: string; sha: string }> {
  const dir = await project(CONFIG, { found: '', [FILE]: holds('gone', 'old') });
  const sha = commitAll(dir);
  await write(dir, FILE, holds('new', 'old'));
  return { dir, sha };
}

describe('a baseline', () => {
  test('lets a check pass on what it holds, and the report and the summary say how much that was', async () => {
    const dir = await project(CONFIG, { found: finds('old', 'older'), [FILE]: holds('old', 'older') });
    const { code, stderr } = await run(dir);
    expect(code).toBe(0);
    expect(entryOf(await summaryOf(dir), 'words')).toMatchObject({ ok: true, exit_code: 1, baselined: 2 });
    expect(stderr).toContain('2 baselined (grandfathered)');
  });

  test("fails a check on what it doesn't hold, and names that alone", async () => {
    const dir = await project(CONFIG, { found: finds('old', 'new'), [FILE]: holds('old') });
    const { code, stderr } = await run(dir);
    expect(code).toBe(1);
    expect(entryOf(await summaryOf(dir), 'words')).toMatchObject({ ok: false, baselined: 1, new_count: 1, new: ['a.txt::new'] });
    expect(stderr).toContain('1 new, not in baseline:');
    expect(stderr).toContain('a.txt::new');
    expect(stderr).not.toContain('a.txt::old');
  });

  test('knows a finding again that has moved to another line', async () => {
    const dir = await project(CONFIG, { found: './a.txt:400:17: error: old\n', [FILE]: holds('old') });
    expect((await run(dir)).code).toBe(0);
  });

  test("never lets a check pass that didn't finish, even when all it had said was known", async () => {
    const slow = checks({ words: sh('cat found; sleep 90', { name: 'typos', timeout: 2 }) });
    const dir = await project(slow, { found: finds('old'), [FILE]: holds('old') });
    expect((await run(dir)).code).toBe(1);
    expect(entryOf(await summaryOf(dir), 'words')).toMatchObject({ ok: false, exit_code: -1 });
  });

  test('leaves the raw file as the tool wrote it, with what was let pass still in it', async () => {
    const dir = await project(CONFIG, { found: finds('old', 'new'), [FILE]: holds('old') });
    await run(dir);
    expect(await read(dir, '.check/words.stdout.txt')).toBe(finds('old', 'new'));
  });
});

describe('a baseline shrinks', () => {
  test('by what a run of everything no longer finds, and the run says so', async () => {
    const dir = await project(CONFIG, { found: finds('old'), [FILE]: holds('gone', 'old') });
    const { stderr } = await run(dir);
    expect(await held(dir)).toEqual(['a.txt::old']);
    expect(stderr).toContain(`baseline: ratcheted ${FILE} to 1 grandfathered finding(s)`);
  });

  test('by nothing under --only, --skip, or a config or directory from outside the repository', async () => {
    const outside = await project(null, { 'checks.json': JSON.stringify(CONFIG) });
    const dir = await project(CONFIG, { found: '', [FILE]: holds('gone') });
    for (const args of [['--only', 'words'], ['--skip', 'other'], ['--out', outside], ['--config', join(outside, 'checks.json')]]) {
      expect((await run(dir, args)).code).toBe(0);
      expect(await read(dir, FILE), args.join(' ')).toBe(holds('gone'));
    }
  });

  test('by nothing when the check failed without saying what it found, as one that crashed does', async () => {
    const dir = await project(checks({ words: sh('exit 2', { name: 'typos' }) }), { [FILE]: holds('old') });
    expect((await run(dir)).code).toBe(1);
    expect(await read(dir, FILE)).toBe(holds('old'));
  });
});

describe("a baseline that can't be used", () => {
  test('lets nothing pass, and the run says that it is broken and goes on', async () => {
    const dir = await project(CONFIG, { found: finds('old'), [FILE]: '<<<<<<< HEAD\n' });
    const { code, stderr } = await run(dir);
    expect(code).toBe(1);
    expect(entryOf(await summaryOf(dir), 'other').ok).toBe(true);
    expect(stderr).toContain(`${FILE} is present but unparseable`);
  });

  test('lets nothing pass when a later version wrote it, rather than guess at it', async () => {
    const dir = await project(CONFIG, { found: finds('old'), [FILE]: holds('old').replace('"schema_version":1', '"schema_version":2') });
    expect((await run(dir)).code).toBe(1);
  });
});

describe('`checkride baseline`', () => {
  test('takes in what the checks find now, and the next run is green', async () => {
    const dir = await project(CONFIG, { found: finds('old') });
    expect((await run(dir)).code).toBe(1);
    expect((await run(dir, ['baseline'])).code).toBe(0);
    expect(await held(dir)).toEqual(['a.txt::old']);
    expect((await run(dir)).code).toBe(0);
  });

  test('writes the same bytes for the same findings, in whatever order the tool gave them', async () => {
    const one = await project(CONFIG, { found: finds('a', 'b', 'c') });
    const two = await project(CONFIG, { found: finds('c', 'a', 'b') });
    await run(one, ['baseline']);
    await run(two, ['baseline']);
    expect(await read(one, FILE)).toBe(await read(two, FILE));
    expect(await read(one, FILE)).toMatch(/^\{\n {2}"schema_version": 1,\n.*\}\n$/s);
  });
});

describe('`checkride baseline diff`', () => {
  test('says what the tree lets pass that the commit did not, and what it no longer does', async () => {
    const { dir, sha } = await grown();
    const { code, stdout } = await run(dir, ['baseline', 'diff', '--json']);
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({
      ref: 'HEAD', sha,
      added: { words: ['a.txt::new'] }, removed: { words: ['a.txt::gone'] }, added_count: 1, removed_count: 1,
    });
    expect(await read(dir, FILE)).toBe(holds('new', 'old'));
  });

  test('exits 1 under --fail-on-added when there is more, and 0 when there is only less', async () => {
    const { dir } = await grown();
    expect((await run(dir, ['baseline', 'diff', '--fail-on-added'])).code).toBe(1);
    await write(dir, FILE, holds('old'));
    expect((await run(dir, ['baseline', 'diff', '--fail-on-added'])).code).toBe(0);
  });

  test('exits 2 for a commit there is none of, with nothing on stdout', async () => {
    const { dir } = await grown();
    const { code, stdout } = await run(dir, ['baseline', 'diff', 'no-such-ref', '--json']);
    expect(code).toBe(2);
    expect(stdout).toBe('');
  });
});
