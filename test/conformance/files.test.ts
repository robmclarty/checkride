/**
 * What a run leaves in its output directory. The raw files are the tools' own
 * bytes, and the summary only points at them, so whoever doubts a verdict can
 * read what the tool said. A file there is always the last run's, and always
 * whole.
 */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, test } from 'vitest';

import { checks, entryOf, listing, project, read, run, sh, summaryOf, write } from './runner.js';

describe('the raw files', () => {
  test("keep a check's stdout byte for byte, blank lines and tabs included", async () => {
    const dir = await project(checks({ talk: sh(`printf '\\n  one\\t\\n\\ntwo\\r\\n  \\n'`) }));
    await run(dir);
    expect(await read(dir, '.check/talk.stdout.txt')).toBe('\n  one\t\n\ntwo\r\n  \n');
  });

  test("keep a check's stderr in a file of its own", async () => {
    const dir = await project(checks({ talk: sh('echo out; echo err >&2') }));
    await run(dir);
    expect(await read(dir, '.check/talk.stdout.txt')).toBe('out\n');
    expect(await read(dir, '.check/talk.stderr.txt')).toBe('err\n');
  });

  test('keep the colour codes a tool printed', async () => {
    const dir = await project(checks({ red: sh(`printf '\\033[31mred\\033[0m\\n'`) }));
    await run(dir);
    expect(await read(dir, '.check/red.stdout.txt')).toBe('\u001B[31mred\u001B[0m\n');
  });

  test('keep megabytes of text whole, with letters of two bytes and more all through them', async () => {
    const text = 'é✓ 日本\n'.repeat(300_000);
    const dir = await project(checks({ loud: { command: process.execPath, args: ['-e', "process.stdout.write('é✓ 日本\\n'.repeat(300_000))"] } }));
    expect((await run(dir)).code).toBe(0);
    // Compared whole, and never printed whole.
    expect((await read(dir, '.check/loud.stdout.txt')) === text).toBe(true);
  });

  // Known defect: each stream is decoded as UTF-8 before it's written, so a
  // byte that isn't lands as the three bytes of U+FFFD.
  test.fails("keep output that isn't UTF-8 byte for byte", async () => {
    const dir = await project(checks({ latin: sh(`printf 'caf\\351\\n'`) }));
    await run(dir);
    expect([...await readFile(join(dir, '.check/latin.stdout.txt'))]).toEqual([0x63, 0x61, 0x66, 0xE9, 0x0A]);
  });

  test("don't break the run when the output isn't UTF-8", async () => {
    const dir = await project(checks({ latin: sh(`printf 'caf\\351 broken\\n'; exit 1`) }));
    const { code, stderr } = await run(dir);
    expect(code).toBe(1);
    expect(stderr).toMatch(/^ +caf.+ broken$/m);
    expect(entryOf(await summaryOf(dir), 'latin').exit_code).toBe(1);
  });

  test("aren't there for a check that printed nothing", async () => {
    const dir = await project(checks({ quiet: sh('true') }));
    await run(dir);
    expect(await listing(join(dir, '.check'))).toEqual(['summary.json']);
  });

  test('of the run before are gone when the check has nothing to say any more', async () => {
    const dir = await project(checks({ talk: sh('[ -e quiet ] || { echo out; echo err >&2; }') }));
    await run(dir);
    expect(await listing(join(dir, '.check'))).toEqual(['summary.json', 'talk.stderr.txt', 'talk.stdout.txt']);
    await write(dir, 'quiet', '');
    await run(dir);
    expect(await listing(join(dir, '.check'))).toEqual(['summary.json']);
  });
});

describe("a check's outputFile", () => {
  test("holds the tool's JSON as it printed it, and the summary names it", async () => {
    const json = '{ "b": 1.0,\n  "a": [ 2 ] }\n';
    const dir = await project(checks({ report: sh(`printf '%s\\n' '{ "b": 1.0,' '  "a": [ 2 ] }'`, { outputFile: 'lint.json' }) }));
    await run(dir);
    expect(await read(dir, '.check/lint.json')).toBe(json);
    expect(entryOf(await summaryOf(dir), 'report').output_file).toBe('lint.json');
  });

  test('holds JSON lines when its name ends in .jsonl', async () => {
    const dir = await project(checks({ report: sh(`printf '%s\\n' '{ "a": 1 }' '{ "a": 2 }'`, { outputFile: 'events.jsonl' }) }));
    await run(dir);
    expect(await read(dir, '.check/events.jsonl')).toBe('{ "a": 1 }\n{ "a": 2 }\n');
    expect(entryOf(await summaryOf(dir), 'report').output_file).toBe('events.jsonl');
  });

  test('starts at the JSON, without what a launcher printed ahead of it', async () => {
    const dir = await project(checks({ report: sh(`echo Already up to date; echo Done in 1s; printf '%s\\n' '{ "a": 1 }'`, { outputFile: 'report.json' }) }));
    await run(dir);
    expect(await read(dir, '.check/report.json')).toBe('{ "a": 1 }\n');
  });

  test("isn't written when the check printed something else, which is kept as text and named by nothing", async () => {
    const dir = await project(checks({ report: sh('echo "Error: no such rule"; exit 2', { outputFile: 'report.json' }) }));
    await run(dir);
    expect(existsSync(join(dir, '.check/report.json'))).toBe(false);
    expect(await read(dir, '.check/report.stdout.txt')).toBe('Error: no such rule\n');
    expect(entryOf(await summaryOf(dir), 'report').output_file).toBeNull();
  });

  test('is null in the summary for a check that declares none, whatever the check printed', async () => {
    const dir = await project(checks({ report: sh(`printf '{ "a": 1 }'`) }));
    await run(dir);
    expect(await read(dir, '.check/report.stdout.txt')).toBe('{ "a": 1 }');
    expect(entryOf(await summaryOf(dir), 'report').output_file).toBeNull();
  });

  // Known defect: nothing makes the folder, so the write fails once the check
  // has run, and the run ends with exit 2 and no summary.
  test.fails("may sit in a folder, as the contract's own `reports/lint.json` does", async () => {
    const dir = await project(checks({ report: sh(`printf '{ "a": 1 }'`, { outputFile: 'reports/lint.json' }) }));
    expect((await run(dir)).code).toBe(0);
    expect(await read(dir, '.check/reports/lint.json')).toBe('{ "a": 1 }');
  });

  // Known defect: each check starts by deleting `<its name>.json`, whether or
  // not another check of the run has just written it.
  test.fails('is still there at the end of the run when a later check has the name of the file', async () => {
    const dir = await project(checks({ audit: sh(`printf '{ "a": 1 }'`, { outputFile: 'licenses.json', order: 1 }), licenses: sh('true', { order: 2 }) }));
    await run(dir);
    const { output_file: named } = entryOf(await summaryOf(dir), 'audit');
    expect(named === null || existsSync(join(dir, '.check', named))).toBe(true);
  });
});

describe('the output directory', () => {
  test('takes everything a run writes, and the rest of the project stays as it was', async () => {
    const dir = await project(checks({ talk: sh('echo out; echo err >&2; exit 1'), report: sh(`printf '{}'`, { outputFile: 'report.json' }) }));
    const before = await listing(dir);
    await run(dir, ['--digest']);
    const after = await listing(dir);
    expect(after.filter((path) => !path.startsWith('.check'))).toEqual(before);
    expect(after.filter((path) => path.startsWith('.check'))).toEqual([
      '.check', '.check/digest.md', '.check/report.json', '.check/summary.json', '.check/talk.stderr.txt', '.check/talk.stdout.txt',
    ]);
  });

  test('is the one --out names, and then there is no .check/', async () => {
    const dir = await project(checks({ talk: sh('echo out') }));
    const { stderr } = await run(dir, ['--out', 'reports/today']);
    expect(await listing(join(dir, 'reports/today'))).toEqual(['summary.json', 'talk.stdout.txt']);
    expect(existsSync(join(dir, '.check'))).toBe(false);
    expect(stderr).toContain('reports/today/summary.json');
  });

  test('keeps what somebody else put in it', async () => {
    const dir = await project(checks({ fine: sh('true') }), { '.check/notes.md': 'mine\n' });
    await run(dir);
    expect(await read(dir, '.check/notes.md')).toBe('mine\n');
  });

  // Known defect: an outputFile that leads out of the directory is refused,
  // and the check's own name, which names its raw files, is not.
  test.fails('takes the files of a check whose name leads out of it, or the config is refused', async () => {
    const dir = await project(checks({ '../notes': sh('echo out') }), { 'notes.json': '{ "mine": true }\n' });
    await run(dir);
    expect(await listing(dir)).not.toContain('notes.stdout.txt');
    expect(await read(dir, 'notes.json')).toBe('{ "mine": true }\n');
  });
});
