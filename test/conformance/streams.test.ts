/**
 * What goes to which stream, and the words a person reads last. stdout is for
 * programs: the summary under `--json`, and otherwise nothing, so
 * `checkride --json | jq .` is safe. Everything a person reads goes to stderr,
 * where the last line says whether the run is good.
 */

import { describe, expect, test } from 'vitest';

import { checks, project, read, run, sh, start, summaryOf } from './runner.js';

describe('stdout', () => {
  test('stays empty without --json, on a green run and a red one', async () => {
    const green = await project(checks({ fine: sh('echo said on stdout') }));
    const red = await project(checks({ broken: sh('echo said on stdout; exit 1') }));
    expect((await run(green)).stdout).toBe('');
    expect((await run(red)).stdout).toBe('');
  });

  test('is the summary under --json, byte for byte what summary.json holds', async () => {
    const dir = await project(checks({ fine: sh('true'), broken: sh('echo why; exit 1') }));
    const { code, stdout } = await run(dir, ['--json']);
    expect(code).toBe(1);
    expect(stdout).toBe(await read(dir, '.check/summary.json'));
    expect(JSON.parse(stdout)).toMatchObject({ schema_version: 1, ok: false });
  });

  test('stays empty when the command line is wrong, so a reader never takes half an answer', async () => {
    const dir = await project(checks({ fine: sh('true') }));
    const { stdout, stderr } = await run(dir, ['--json', '--no-such-flag']);
    expect(stdout).toBe('');
    expect(stderr).toMatch(/^checkride: .*--no-such-flag/);
    expect(stderr).toContain('Run `checkride --help` for usage.');
  });

  test('has the version alone for --version', async () => {
    const dir = await project(null);
    const { stdout, stderr } = await run(dir, ['--version']);
    expect(stdout).toMatch(/^\d+\.\d+\.\d+\S*\n$/);
    expect(stderr).toBe('');
  });

  test('has the usage for --help, which names every flag of a run', async () => {
    const dir = await project(null);
    const { stdout, stderr } = await run(dir, ['--help']);
    for (const flag of ['--json', '--strict', '--only', '--skip', '--bail', '--digest', '--config', '--out']) expect(stdout).toContain(flag);
    expect(stderr).toBe('');
  });
});

describe('stderr', () => {
  test('stays empty under --json, on a red run too', async () => {
    const dir = await project(checks({ broken: sh('echo why; echo why >&2; exit 1') }));
    expect((await run(dir, ['--json'])).stderr).toBe('');
  });

  test('takes a warning, so --json still prints one JSON value', async () => {
    const dir = await project(checks({ fine: sh('true') }, { chekcs: {} }));
    const { stdout, stderr } = await run(dir, ['--json']);
    expect(stderr).toContain('unknown top-level key "chekcs"');
    expect(JSON.parse(stdout)).toMatchObject({ ok: true });
  });

  test('says "all checks passed" on a green run', async () => {
    const dir = await project(checks({ fine: sh('true') }));
    expect((await run(dir)).stderr).toMatch(/^✔ all checks passed in \d+ms/m);
  });

  test('says "one or more checks failed" on a red run, and never that all passed', async () => {
    const dir = await project(checks({ fine: sh('true'), broken: sh('exit 1') }));
    const { stderr } = await run(dir);
    expect(stderr).toMatch(/^✘ one or more checks failed in \d+ms/m);
    expect(stderr).not.toContain('all checks passed');
  });

  test('says how many of the checks ran when some sat out, so green is never read as everything', async () => {
    const dir = await project(checks({ fine: sh('true') }));
    const { stderr } = await run(dir);
    const { checks_run: ran, checks: all } = await summaryOf(dir);
    expect(ran).toBeLessThan(all.length);
    expect(stderr).toContain(` — only ${ran} of ${all.length} checks ran, ${all.length - ran} skipped\n`);
  });

  test('says loudly that nothing was verified when no check ran, why each sat out and what would enable it', async () => {
    const dir = await project(checks({}));
    const { stderr } = await run(dir);
    expect(stderr).toContain('⚠ 0 checks ran — nothing was verified. This is not a pass.\n');
    expect(stderr).toContain('  ○ links: disabled in checkride.config.json');
    expect(stderr).toMatch(/^ {2}○ docs: no tool detected for slot — enable with: markdownlint-cli2 /m);
    expect(stderr).toMatch(/^⚠ no checks ran in \d+ms$/m);
    expect(stderr).not.toContain('all checks passed');
  });

  test('names the file with the whole report', async () => {
    const dir = await project(checks({ fine: sh('true') }));
    expect((await run(dir)).stderr).toContain('\nreport: .check/summary.json\n');
  });
});

describe('a reader that goes away', () => {
  test("doesn't end the run, which still leaves its report and its verdict", async () => {
    const dir = await project(checks({ fine: sh('true'), later: sh('true', { order: 'last' }) }));
    const { child, finished } = start(dir);
    child.stdout.destroy();
    child.stderr.destroy();
    expect((await finished).code).toBe(0);
    expect(await summaryOf(dir)).toMatchObject({ ok: true, checks_run: 2 });
  });
});
