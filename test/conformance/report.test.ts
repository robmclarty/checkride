/**
 * The report a person reads on stderr: a line for each check, and beneath
 * each red one why it failed and which file holds the rest. It's short
 * whatever the check printed, and never sends a tool's control codes to the
 * terminal.
 */

import { describe, expect, test } from 'vitest';

import { checks, project, run, sh } from './runner.js';

/** The lines the report prints beneath the status line of the check `name`, without their indent. */
function beneath(stderr: string, name: string): string[] {
  const lines = stderr.split('\n');
  const start = lines.findIndex((line) => line.startsWith(`  ✘ ${name} `)) + 1;
  const end = lines.findIndex((line, i) => i >= start && !line.startsWith('    '));
  return lines.slice(start, end).map((line) => line.slice(11));
}

describe('the report', () => {
  test('has a line for each check that ran: its mark, its name, its time and what it is', async () => {
    const dir = await project(checks({ fine: sh('true', { description: 'All is well' }), broken: sh('exit 1', { description: 'Something is not' }) }));
    const { stderr } = await run(dir);
    expect(stderr).toMatch(/^ {2}✔ fine +\d+ms {2}All is well$/m);
    expect(stderr).toMatch(/^ {2}✘ broken +\d+ms {2}Something is not$/m);
  });

  test('has a line for each check that sat out, with the reason', async () => {
    const dir = await project(checks({ go: sh('true', { detect: ['go.mod'] }) }));
    expect((await run(dir)).stderr).toMatch(/^ {2}○ go +skip {2}no detect file present$/m);
  });

  test("doesn't repeat what a passing check printed", async () => {
    const dir = await project(checks({ fine: sh('echo chatter; echo chatter >&2') }));
    expect((await run(dir)).stderr).not.toContain('chatter');
  });
});

describe('beneath a red check, the report', () => {
  test('shows what the check printed, without blank lines, then the file that holds it all', async () => {
    const dir = await project(checks({ broken: sh('echo one; echo; echo "  two"; exit 1') }));
    expect(beneath((await run(dir)).stderr, 'broken')).toEqual(['one', '  two', 'full output: .check/broken.stdout.txt']);
  });

  test('keeps to the last eight lines', async () => {
    const dir = await project(checks({ broken: sh('seq 1 20; exit 1') }));
    expect(beneath((await run(dir)).stderr, 'broken')).toEqual(['13', '14', '15', '16', '17', '18', '19', '20', 'full output: .check/broken.stdout.txt']);
  });

  test('shows both streams under their names when both hold something, four lines each', async () => {
    const dir = await project(checks({ broken: sh('seq 1 9; seq 11 19 >&2; exit 1') }));
    expect(beneath((await run(dir)).stderr, 'broken')).toEqual([
      'stderr:', '  16', '  17', '  18', '  19', 'stdout:', '  6', '  7', '  8', '  9',
      'full output: .check/broken.stdout.txt, .check/broken.stderr.txt',
    ]);
  });

  test('cuts a line at 200 characters', async () => {
    const dir = await project(checks({ broken: sh(`printf '%0300d\\n' 7; exit 1`) }));
    expect(beneath((await run(dir)).stderr, 'broken')[0]).toBe(`${'0'.repeat(199)}…`);
  });

  test('drops colour codes, and takes a carriage return for the end of a line', async () => {
    const dir = await project(checks({ broken: sh(`printf '\\033[31mred\\033[0m\\n10%%\\r20%%\\n'; exit 1`) }));
    const { stderr } = await run(dir);
    expect(beneath(stderr, 'broken').slice(0, 3)).toEqual(['red', '10%', '20%']);
    expect(stderr).not.toContain('\u001B');
  });

  test('never prints a JSON report, and says that it holds nothing checkride reads', async () => {
    const dir = await project(checks({ broken: sh(`printf '{ "problems": [1, 2] }'; exit 3`) }));
    const { stderr } = await run(dir);
    expect(stderr).not.toContain('"problems"');
    expect(beneath(stderr, 'broken')).toEqual(['exit 3, no findings checkride can read in the JSON report', 'full output: .check/broken.stdout.txt']);
  });

  test('lists the findings of a tool checkride reads, each with its place, five of them and how many more', async () => {
    const dir = await project(checks({ words: sh('for i in 1 2 3 4 5 6 7; do echo "./a.txt:$i:2: error: wrong $i"; done; exit 1', { name: 'typos' }) }));
    expect(beneath((await run(dir)).stderr, 'words')).toEqual([
      'a.txt:1:2  wrong 1', 'a.txt:2:2  wrong 2', 'a.txt:3:2  wrong 3', 'a.txt:4:2  wrong 4', 'a.txt:5:2  wrong 5', '… and 2 more',
      'full output: .check/words.stdout.txt',
    ]);
  });

  test('says that the check printed nothing when it did, with its exit code', async () => {
    const dir = await project(checks({ broken: sh('exit 3') }));
    expect(beneath((await run(dir)).stderr, 'broken')).toEqual(['no output captured (exit 3)']);
  });

  test('gives the reason alone when time ran out, with the file that holds what the check had printed', async () => {
    const dir = await project(checks({ slow: sh('echo halfway; sleep 90', { timeout: 2 }) }));
    const { stderr } = await run(dir);
    expect(beneath(stderr, 'slow')[0]).toBe('timed out after 2s');
    expect(stderr).not.toContain('halfway');
    expect(beneath(stderr, 'slow').at(-1)).toMatch(/^full output: \.check\/slow\./);
  });
});
