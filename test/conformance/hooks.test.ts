/**
 * The two commands a coding agent's harness calls: `gate`, as the agent is
 * about to stop, and `protect`, before each edit. Each answers in the
 * harness's own protocol, so its exit code isn't the run's, and what it
 * prints on stdout is read by a machine.
 *
 * The projects here have no package.json, so the gate starts the `checkride`
 * on `PATH`, which is the executable under test.
 */

import { existsSync } from 'node:fs';
import { chmod, rm, symlink } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';

import { describe, expect, test } from 'vitest';

import { checks, executable, project, run, sh, write } from './runner.js';

/** A project whose one check runs `script`, and a gate in it that finds the executable under test as `checkride`. */
async function gated(script: string): Promise<{ dir: string; gate: (harness: string, env?: Record<string, string>) => ReturnType<typeof run> }> {
  const dir = await project(checks({ only: sh(script) }));
  await rm(join(dir, 'package.json'));
  await write(dir, 'bin/checkride', `#!/bin/sh\nexec ${executable().map((word) => `'${word}'`).join(' ')} "$@"\n`);
  await chmod(join(dir, 'bin/checkride'), 0o755);
  const path = [join(dir, 'bin'), dirname(process.execPath), process.env['PATH'] ?? ''].join(delimiter);
  return { dir, gate: (harness, env = {}) => run(dir, ['gate', '--harness', harness], { env: { PATH: path, ...env } }) };
}

/** What Cursor sends as its agent is about to write the file `path`. */
function edit(path: string): string {
  return JSON.stringify({ hook_event_name: 'preToolUse', tool_name: 'Write', tool_input: { file_path: path } });
}

/** What Cursor sends as its agent is about to run `command`. */
function shell(command: string): string {
  return JSON.stringify({ hook_event_name: 'beforeShellExecution', command });
}

/** What `protect` answers to a call, sent as Cursor sends it. */
async function answer(call: string): ReturnType<typeof run> {
  const dir = await project(checks({}));
  return run(dir, ['protect', '--harness', 'cursor'], { stdin: call, env: { CURSOR_PROJECT_DIR: dir } });
}

describe('`gate --harness claude`', () => {
  test('exits 2 while a check is red, and tells the agent what failed in one JSON object', async () => {
    const { gate } = await gated('echo this is why; exit 1');
    const { code, stdout } = await gate('claude');
    expect(code).toBe(2);
    const { reason }: { reason: string } = JSON.parse(stdout);
    expect(JSON.parse(stdout)).toMatchObject({ decision: 'block', systemMessage: expect.stringContaining('red') });
    expect(reason).toContain('## only');
    expect(reason).toContain('this is why');
  });

  test('exits 0 once all is green, and blocks nothing', async () => {
    const { gate } = await gated('true');
    const { code, stdout } = await gate('claude');
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ systemMessage: expect.stringContaining('green') });
  });

  test('is red when no check ran, since nothing was verified', async () => {
    const { dir, gate } = await gated('true');
    await write(dir, 'checkride.config.json', JSON.stringify(checks({})));
    expect((await gate('claude')).code).toBe(2);
  });

  test("runs the repository's own checks, whatever the variables of its shell say", async () => {
    const { dir, gate } = await gated('exit 1');
    await write(dir, 'easy.json', JSON.stringify(checks({ fine: sh('true') })));
    expect((await gate('claude', { CHECKRIDE_CONFIG: 'easy.json', CHECKRIDE_OUT: 'elsewhere' })).code).toBe(2);
    expect(existsSync(join(dir, 'elsewhere'))).toBe(false);
  });
});

describe('`gate --harness cursor`', () => {
  test('exits 0 either way, asks for more work while a check is red, and is silent once all is green', async () => {
    const red = await (await gated('echo this is why; exit 1')).gate('cursor');
    expect(red.code).toBe(0);
    expect(JSON.parse(red.stdout)).toEqual({ followup_message: expect.stringContaining('this is why') });
    const green = await (await gated('true')).gate('cursor');
    expect(green.code).toBe(0);
    expect(green.stdout).toBe('');
  });
});

describe('`protect --harness cursor`', () => {
  test("denies an agent's change to a baseline or to a run's files, by an edit or by the shell, and says why", async () => {
    const calls = [edit('checkride.baseline.json'), edit('web/checkride.baseline.json'), edit('checkride.evals.baseline.json'), edit('.check/summary.json'), shell('rm -rf .check')];
    for (const call of calls) {
      const { code, stdout } = await answer(call);
      expect(code).toBe(0);
      expect(JSON.parse(stdout), call).toEqual({ permission: 'deny', user_message: expect.any(String), agent_message: expect.any(String) });
    }
  });

  test("denies a change that reaches either one through a symlink, and one to the file the repository's own baseline leads to", async () => {
    const dir = await project(checks({}), { 'config/quality.json': '{}', 'build/check/summary.json': '{}' });
    await symlink('config/quality.json', join(dir, 'checkride.baseline.json'));
    await symlink('build/check', join(dir, '.check'));
    for (const file of ['checkride.baseline.json', 'config/quality.json', '.check/summary.json']) {
      const { code, stdout } = await run(dir, ['protect', '--harness', 'cursor'], { stdin: edit(file), env: { CURSOR_PROJECT_DIR: dir } });
      expect(code).toBe(0);
      expect(JSON.parse(stdout), file).toMatchObject({ permission: 'deny', agent_message: expect.stringContaining(file) });
    }
  });

  test('lets every other call through without a word, reading those files included', async () => {
    for (const call of [edit('src/a.ts'), edit('checkride.config.json'), edit('docs/baseline.json'), shell('cat .check/summary.json')]) {
      expect(await answer(call), call).toMatchObject({ code: 0, stdout: '' });
    }
  });

  test("lets a call through that it can't read, since a guard that fails must not stop all work", async () => {
    for (const call of ['', 'not JSON', '[]', '{ "tool_input": 7 }']) {
      expect(await answer(call), call).toMatchObject({ code: 0, stdout: '' });
    }
  });
});
