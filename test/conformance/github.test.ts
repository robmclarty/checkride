/**
 * What a run writes for a GitHub job that asks: a line for each finding,
 * which GitHub shows beside the code, and a table on the job's page. Neither
 * changes the verdict, and neither is written unasked.
 */

import { join } from 'node:path';

import { describe, expect, test } from 'vitest';

import { checks, project, read, run, sh } from './runner.js';

const ASKED = ['--annotate', 'github'];

/** The lines of stderr that GitHub would act on. */
function commands(stderr: string): string[] {
  return stderr.split('\n').filter((line) => line.startsWith('::'));
}

describe('--annotate github', () => {
  test('writes a line for each finding, with its file, its place, its check and its rule', async () => {
    const report = JSON.stringify({ comments: [{ file: 'a.sh', line: 3, column: 5, level: 'warning', code: 2086, message: 'Quote this' }] });
    const dir = await project(checks({ scripts: sh(`echo '${report}'; exit 1`, { name: 'shellcheck', outputFile: 'scripts.json' }) }), { 'a.sh': 'echo $1\n' });
    expect(commands((await run(dir, ASKED)).stderr)).toEqual(['::error file=a.sh,line=3,col=5,title=scripts%3A SC2086::Quote this']);
  });

  test('writes one line for a red check with no finding, with its name and what it said', async () => {
    const dir = await project(checks({ broken: sh('echo why; exit 1') }));
    expect(commands((await run(dir, ASKED)).stderr)).toEqual(['::error title=broken::why']);
  });

  test("names no file for a finding whose file isn't there", async () => {
    const dir = await project(checks({ words: sh('echo "./gone.txt:3:5: error: wrong"; exit 1', { name: 'typos' }) }));
    expect(commands((await run(dir, ASKED)).stderr)).toEqual(['::error title=words::wrong']);
  });

  test('keeps to one line a finding, whatever the tool put in its message', async () => {
    const report = JSON.stringify({ comments: [{ file: 'a.sh', line: 1, column: 1, level: 'error', code: 1, message: '100% wrong\n::error::made up' }] });
    const dir = await project(checks({ scripts: sh(`printf '%s' '${report}'; exit 1`, { name: 'shellcheck', outputFile: 'scripts.json' }) }), { 'a.sh': 'echo\n' });
    expect(commands((await run(dir, ASKED)).stderr)).toEqual(['::error file=a.sh,line=1,col=1,title=scripts%3A SC1::100%25 wrong']);
  });

  test('stops at ten, and counts the rest on one more line', async () => {
    const dir = await project(checks({ words: sh('for i in $(seq 1 13); do echo "./a.txt:$i:1: error: wrong $i"; done; exit 1', { name: 'typos' }) }), { 'a.txt': 'words\n' });
    const lines = commands((await run(dir, ASKED)).stderr);
    expect(lines.filter((line) => line.startsWith('::error '))).toHaveLength(10);
    expect(lines.at(-1)).toBe('::notice title=checkride::3 more finding(s) not annotated; see .check/summary.json');
  });

  test('is all there is on stderr under --json', async () => {
    const dir = await project(checks({ broken: sh('echo why; exit 1') }));
    expect((await run(dir, ['--json', ...ASKED])).stderr).toBe('::error title=broken::why\n');
  });

  test('writes nothing on a green run, and nothing unasked, not even in a GitHub job', async () => {
    const green = await project(checks({ fine: sh('echo why') }));
    const red = await project(checks({ broken: sh('echo why; exit 1') }));
    expect(commands((await run(green, ASKED)).stderr)).toEqual([]);
    expect(commands((await run(red, [], { env: { CI: 'true', GITHUB_ACTIONS: 'true' } })).stderr)).toEqual([]);
  });
});

describe('--summary github', () => {
  test("adds a table to the page's file, a row a check, beneath what was there", async () => {
    const dir = await project(checks({ fine: sh('true'), broken: sh('exit 1') }), { 'page.md': '# The job\n\n' });
    const env = { GITHUB_STEP_SUMMARY: join(dir, 'page.md') };
    expect((await run(dir, ['--summary', 'github'], { env })).code).toBe(1);
    const page = await read(dir, 'page.md');
    expect(page).toMatch(/^# The job\n\n### checkride: default suite\n/);
    expect(page).toMatch(/^\| `fine` \| ✔ pass \|/m);
    expect(page).toMatch(/^\| `broken` \| ✘ fail \|/m);
    await run(dir, ['--summary', 'github'], { env });
    expect((await read(dir, 'page.md')).split('### checkride: ')).toHaveLength(3);
  });

  test('warns when GitHub named no file, and the verdict stands', async () => {
    const dir = await project(checks({ fine: sh('true') }));
    const { code, stderr } = await run(dir, ['--summary', 'github']);
    expect(code).toBe(0);
    expect(stderr).toContain('GITHUB_STEP_SUMMARY is not set');
  });
});
