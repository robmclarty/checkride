/**
 * A configuration may name inputs and artifacts. It cannot grant access
 * outside the work tree or ownership of files in a shared output directory.
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { ADAPTERS, SLOTS } from '../../src/adapters.js';
import { runCli } from '../../src/cli.js';
import { loadConfig, resolveChecks } from '../../src/config.js';
import type { Summary } from '../../src/orchestrator/index.js';

let tree: string;
let cwd: string;
let outside: string;

beforeEach(async () => {
  tree = await mkdtemp(join(tmpdir(), 'checkride-boundary-'));
  cwd = join(tree, 'repo');
  outside = join(tree, 'other');
  await Promise.all([mkdir(cwd), mkdir(outside)]);
});
afterEach(async () => { await rm(tree, { force: true, recursive: true }); });

function config(value: unknown, name = 'checkride.config.json'): Promise<void> {
  return writeFile(join(cwd, name), JSON.stringify(value));
}

async function run(...flags: string[]): Promise<{ code: number; error: string }> {
  let error = '';
  const code = await runCli(['run', '--json', ...flags], {
    cwd, env: {}, stdout: { write: () => true }, stderr: { write: (text) => { error += text; return true; } },
  });
  return { code, error };
}

/** Run git in the repo under test. */
function git(...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'pipe' });
}

/** A harmless check that records whether it ran, and has both JSON output and stderr. */
const probe = {
  command: process.execPath,
  args: ['-e', "require('node:fs').writeFileSync('ran', 'yes'); console.log('{}'); console.error('checked')"],
};

describe('the tree a config reads', () => {
  test('a linked root config is refused even before static selection', async () => {
    await writeFile(join(outside, 'root.json'), '{}');
    await symlink(join(outside, 'root.json'), join(cwd, 'checkride.config.json'));
    expect(await run('--static-only')).toMatchObject({ code: 2, error: expect.stringContaining('outside the repository') });
    expect(existsSync(join(cwd, '.check'))).toBe(false);
  });

  test.each(['--config', '--defaults', '--pins'])('%s refuses an in-tree redirect before checking whether the destination exists', async (flag) => {
    await symlink(join(outside, 'data'), join(cwd, 'link'));
    const missing = await run(flag, 'link');
    await writeFile(join(outside, 'data'), '{}');
    expect(missing).toMatchObject({ code: 2, error: expect.stringContaining('outside the repository') });
    expect(await run(flag, 'link')).toEqual(missing);
  });

  test.each(['../other/base.json', './linked/base.json', './local.json'])('a preset chain cannot escape through %s', async (spec) => {
    await config({ extends: spec });
    await config({ extends: '../other/base.json' }, 'local.json');
    await symlink(outside, join(cwd, 'linked'));
    const missing = await run('--static-only');
    await writeFile(join(outside, 'base.json'), 'private contents');
    expect(missing).toMatchObject({ code: 2, error: expect.stringContaining('outside the repository') });
    expect(await run('--static-only')).toEqual(missing);
    expect(existsSync(join(cwd, '.check'))).toBe(false);
  });

  test.each(['--config', '--defaults'])('%s can read a preset in the caller’s own directory', async (flag) => {
    await writeFile(join(outside, 'base.json'), JSON.stringify({ checks: { probe } }));
    await writeFile(join(outside, 'chosen.json'), JSON.stringify({ extends: './base' }));
    expect(await run(flag, join(outside, 'chosen.json'), '--only', 'probe')).toMatchObject({ code: 0 });
    expect(existsSync(join(cwd, 'ran'))).toBe(true);
  });

  test('an installed preset resolves its main and exported subpaths within the tree', async () => {
    const pkg = 'node_modules/@org/preset';
    await mkdir(join(cwd, pkg, 'configs'), { recursive: true });
    await config({ extends: ['@org/preset', '@org/preset/strict', '@org/preset/style'] });
    await config({ exports: { '.': { require: './base.json' }, './strict': './strict.json', './*': './configs/*.json' } }, `${pkg}/package.json`);
    await config({ checks: { lint: 'oxlint' } }, `${pkg}/base.json`);
    await config({ checks: { spell: false } }, `${pkg}/strict.json`);
    await config({ checks: { docs: false } }, `${pkg}/configs/style.json`);
    expect(loadConfig(cwd)).toEqual({ checks: { lint: 'oxlint', spell: false, docs: false } });
  });

  test('a relative directory preset and its JSON index stay available', async () => {
    await mkdir(join(cwd, 'presets'));
    await config({ extends: './presets' });
    await config({ checks: { docs: false } }, 'presets/index.json');
    expect(loadConfig(cwd)).toEqual({ checks: { docs: false } });
  });

  test.each(['package.json', 'entry.json'])('an installed preset cannot redirect %s out of the tree', async (name) => {
    const pkg = 'node_modules/preset';
    await mkdir(join(cwd, pkg), { recursive: true });
    await config({ extends: 'preset' });
    if (name === 'entry.json') await config({ main: 'entry.json' }, `${pkg}/package.json`);
    await symlink(join(outside, name), join(cwd, pkg, name));
    const missing = await run('--static-only');
    await writeFile(join(outside, name), 'private contents');
    expect(missing).toMatchObject({ code: 2, error: expect.stringContaining('outside the repository') });
    expect(await run('--static-only')).toEqual(missing);
  });

  test('an injected config cannot send target detection outside the repository', async () => {
    await symlink(outside, join(cwd, 'web'));
    const targets = { web: { lang: 'ts', root: 'web' } } as const;
    expect(() => resolveChecks({ cwd, config: { targets }, slots: [], adapters: [] })).toThrow('inside the repository');
  });

  test.each(['../other/marker', 'linked/marker'])('a detect path through %s gives the same error for present and absent files', async (detect) => {
    await config({ checks: { probe: { ...probe, detect: [detect] } } });
    await symlink(outside, join(cwd, 'linked'));
    const missing = await run('--only', 'probe', '--static-only');
    await writeFile(join(outside, 'marker'), '');
    expect(missing).toMatchObject({ code: 2, error: expect.stringContaining('detect file') });
    expect(await run('--only', 'probe', '--static-only')).toEqual(missing);
    expect(existsSync(join(cwd, '.check'))).toBe(false);
  });
});

describe('the files a run can replace', () => {
  test.each(['vitest', 'jest'])('a %s run in a different slot writes only the JSON reserved for that slot', (use) => {
    const checks = resolveChecks({ cwd, config: { checks: { lint: use } }, slots: SLOTS, adapters: ADAPTERS });
    expect(checks.find((check) => check.slot === 'lint')?.adapter?.args).toContain('--outputFile={out}/lint.json');
  });

  test.each(['summary.json', 'digest.md', '.dirty', 'suites/other/summary.json', 'doc-snippets/tsconfig.json'])('a custom output cannot claim %s', async (outputFile) => {
    await config({ checks: { probe: { ...probe, outputFile } } });
    expect(await run('--only', 'probe')).toMatchObject({ code: 2, error: expect.stringContaining('refusing to use') });
    expect(existsSync(join(cwd, 'ran'))).toBe(false);
    expect(existsSync(join(cwd, '.check'))).toBe(false);
  });

  test('a check called package cannot clear package.json in --out .', async () => {
    await config({ checks: { package: probe } });
    await config({ private: true }, 'package.json');
    expect(await run('--only', 'package', '--out', '.')).toMatchObject({ code: 2, error: expect.stringContaining('package.json') });
    expect(await readFile(join(cwd, 'package.json'), 'utf8')).toBe('{"private":true}');
    expect(existsSync(join(cwd, 'ran'))).toBe(false);
  });

  test('a link several directories above an external --out cannot redirect even directory creation', async () => {
    await config({ checks: { probe } });
    await symlink(outside, join(tree, 'redirect'));
    const out = join(tree, 'redirect', 'build', 'reports');
    expect(await run('--only', 'probe', '--out', out)).toMatchObject({ code: 2, error: expect.stringContaining('symlink') });
    expect(existsSync(join(outside, 'build'))).toBe(false);
    expect(existsSync(join(cwd, 'ran'))).toBe(false);
  });

  test.each(['summary.json', 'digest.md', 'probe.stderr.txt', 'reports/data.json'])('a collision with %s stops the whole run before a check starts', async (file) => {
    await config({ checks: { first: probe, probe: { ...probe, outputFile: 'reports/data.json' } } });
    await mkdir(join(cwd, 'reports'));
    await writeFile(join(cwd, file), 'mine');
    const result = await run('--out', '.', '--only', 'first,probe', '--digest', '--bail');
    expect(result).toMatchObject({ code: 2, error: expect.stringContaining('dedicated --out') });
    expect(await readFile(join(cwd, file), 'utf8')).toBe('mine');
    expect(existsSync(join(cwd, 'ran'))).toBe(false);
  });

  test.each(['.check', '.check/reports', '.check/reports/data.json', '.check/summary.json'])('a link at %s cannot redirect a write or a cleanup', async (file) => {
    await config({ checks: { probe: { ...probe, outputFile: 'reports/data.json' } } });
    await writeFile(join(outside, 'data.json'), 'mine');
    await mkdir(dirname(join(cwd, file)), { recursive: true });
    await symlink(file.endsWith('.json') ? join(outside, 'data.json') : outside, join(cwd, file));
    expect(await run('--only', 'probe')).toMatchObject({ code: 2, error: expect.stringContaining('symlink') });
    expect(await readFile(join(outside, 'data.json'), 'utf8')).toBe('mine');
    expect(existsSync(join(cwd, 'ran'))).toBe(false);
  });

  test.each([
    ['the output directory', '.check', []],
    ['a directory on the way to it', 'reports', ['--out', 'reports/ci']],
  ])('%s can be a link to a directory of the repo, and stays one from run to run', async (_, link, out) => {
    await config({ checks: { probe: { ...probe, outputFile: 'data/probe.json' } } });
    await mkdir(join(cwd, 'build/checks'), { recursive: true });
    await symlink('build/checks', join(cwd, link));
    for (const attempt of ['first', 'second']) {
      // oxlint-disable-next-line no-await-in-loop -- the second run clears what the first one left.
      expect(await run('--only', 'probe', ...out), attempt).toEqual({ code: 0, error: '' });
    }
    expect(await readlink(join(cwd, link))).toBe('build/checks');
    const kept = join(cwd, 'build/checks', ...(out.length === 0 ? [] : ['ci']));
    expect((await readdir(kept)).toSorted()).toEqual(['data', 'probe.stderr.txt', 'summary.json']);
  });

  describe('where .check links to a directory that holds files of the repo’s own', () => {
    beforeEach(async () => {
      await config({ checks: { probe: { ...probe, outputFile: 'Data.json' } } });
      await mkdir(join(cwd, 'src'));
      await symlink('src', join(cwd, '.check'));
      git('init', '-q');
    });
    afterEach(() => { vi.unstubAllEnvs(); });

    test.each([
      ['a report it writes', 'probe.stderr.txt'],
      ['a report it only clears', 'probe.json'],
      ['a report the config names', 'Data.json'],
      ['a report whose case differs', 'Probe.JSON'],
      ['the summary', 'summary.json'],
      ['the digest', 'digest.md'],
    ])('a run stops before it replaces a file git tracks, until git doesn’t: %s', async (_, file) => {
      await writeFile(join(cwd, 'src', file), 'mine');
      git('add', 'src');
      expect(await run('--only', 'probe', '--digest')).toMatchObject({ code: 2, error: expect.stringContaining(`git tracks src/${file}.`) });
      expect(await readdir(join(cwd, 'src'))).toEqual([file]);
      expect(await readFile(join(cwd, 'src', file), 'utf8')).toBe('mine');
      expect(existsSync(join(cwd, 'ran'))).toBe(false);
      git('rm', '--cached', `src/${file}`);
      expect(await run('--only', 'probe', '--digest')).toEqual({ code: 0, error: '' });
    });

    test('so does a named suite’s, in a package below the top, from a git hook that names the repository', async () => {
      await config({ checks: { probe } }, 'checkride.evals.config.json');
      await rm(join(cwd, '.git'), { recursive: true });
      const report = join(cwd, 'src/suites/evals/probe.json');
      await mkdir(dirname(report), { recursive: true });
      await writeFile(report, 'mine');
      git('-C', tree, 'init', '-q');
      git('add', 'src');
      vi.stubEnv('GIT_DIR', join(tree, '.git'));
      expect(await run('--suite', 'evals')).toMatchObject({ code: 2, error: expect.stringContaining('git tracks src/suites/evals/probe.json.') });
      expect(await readFile(report, 'utf8')).toBe('mine');
    });

    test.each([0, 42])('a check that redirects .check before exiting %i cannot redirect the run’s writes', async (status) => {
      await mkdir(join(cwd, 'after'));
      await writeFile(join(cwd, 'after/summary.json'), 'mine');
      await writeFile(join(cwd, 'after/probe.stdout.txt'), 'also mine');
      git('add', 'after');
      const rotate = `const fs = require('node:fs'); fs.unlinkSync('.check'); fs.symlinkSync('after', '.check'); console.log('done'); process.exitCode = ${status};`;
      await config({ checks: { probe: { ...probe, args: ['-e', rotate], skipExitCode: 42 } } });
      expect(await run('--only', 'probe')).toMatchObject({ code: 2, error: expect.stringContaining('output directory changed') });
      expect(await readFile(join(cwd, 'after/summary.json'), 'utf8')).toBe('mine');
      expect(await readFile(join(cwd, 'after/probe.stdout.txt'), 'utf8')).toBe('also mine');
    });

    test('a nested repository under the linked directory keeps its own tracked files', async () => {
      const file = 'child/probe.json';
      await config({ checks: { probe: { ...probe, outputFile: file } } });
      git('init', '-q', 'src/child');
      await writeFile(join(cwd, 'src', file), 'mine');
      git('-C', 'src/child', 'add', 'probe.json');
      expect(await run('--only', 'probe')).toMatchObject({ code: 2, error: expect.stringContaining('nested repository') });
      expect(await readFile(join(cwd, 'src', file), 'utf8')).toBe('mine');
      expect(existsSync(join(cwd, 'ran'))).toBe(false);
    });

    test('a linked smoke probe keeps a tracked file even when --out sends the reports elsewhere', async () => {
      await config({ checks: { smoke: 'smoke' } });
      await config({ name: 'probe', main: './index.js' }, 'package.json');
      await writeFile(join(cwd, 'index.js'), 'module.exports = 1;');
      const file = 'src/smoke-probe.mjs';
      await writeFile(join(cwd, file), 'mine');
      git('add', file);
      expect(await run('--only', 'smoke', '--out', 'reports')).toMatchObject({ code: 1 });
      expect(await readFile(join(cwd, 'reports/smoke.stderr.txt'), 'utf8')).toContain(`git tracks ${file}`);
      expect(await readFile(join(cwd, file), 'utf8')).toBe('mine');
    });

    test.each(['a repository', 'none'])('it replaces what git doesn’t track, so a run that was killed can’t stop the next one (%s)', async (kind) => {
      await writeFile(join(cwd, 'src/main.ts'), 'mine');
      git('add', 'src');
      if (kind === 'none') await rm(join(cwd, '.git'), { recursive: true });
      await writeFile(join(cwd, 'src/probe.stderr.txt'), 'half a li');
      expect(await run('--only', 'probe')).toEqual({ code: 0, error: '' });
      expect(await readFile(join(cwd, 'src/probe.stderr.txt'), 'utf8')).toBe('checked\n');
      expect(await readFile(join(cwd, 'src/main.ts'), 'utf8')).toBe('mine');
    });

    test.each(['git can’t read the repository', 'the directory is another repository’s'])('where %s, a run goes by the inventory of the last one', async (why) => {
      const mine = join(cwd, 'src/probe.json');
      await writeFile(mine, 'mine');
      if (why.startsWith('git')) {
        await rm(join(cwd, '.git'), { recursive: true });
        await writeFile(join(cwd, '.git'), 'gitdir: /nowhere\n');
      } else {
        git('-C', 'src', 'init', '-q');
        git('-C', 'src', 'add', '.');
      }
      expect(await run('--only', 'probe')).toMatchObject({ code: 2, error: expect.stringContaining('remove the file') });
      expect(await readFile(mine, 'utf8')).toBe('mine');
      await rm(mine);
      expect(await run('--only', 'probe')).toEqual({ code: 0, error: '' });
      expect(await run('--only', 'probe')).toEqual({ code: 0, error: '' });
    });

    test('a .check that is a directory is checkride’s alone, whatever git tracks in it', async () => {
      await rm(join(cwd, '.check'));
      await mkdir(join(cwd, '.check'));
      await writeFile(join(cwd, '.check/probe.stderr.txt'), 'an old report');
      git('add', '.check');
      expect(await run('--only', 'probe')).toEqual({ code: 0, error: '' });
      expect(await readFile(join(cwd, '.check/probe.stderr.txt'), 'utf8')).toBe('checked\n');
    });
  });

  test('a shared directory keeps track of unchanged reports through partial runs and refuses to overwrite an edit', async () => {
    await config({ checks: { one: { ...probe, outputFile: 'data/one.json' }, two: probe } });
    const out = join(cwd, 'reports');
    const only = (name: string) => run('--only', name, '--out', out);
    expect(await only('one')).toMatchObject({ code: 0 });
    expect(await only('two')).toMatchObject({ code: 0 });
    const summary = JSON.parse(await readFile(join(out, 'summary.json'), 'utf8')) as Summary;
    expect(summary.artifacts?.map((entry) => entry.file)).toEqual(['data/one.json', 'one.stderr.txt', 'two.stderr.txt', 'two.stdout.txt']);
    expect(await only('one')).toMatchObject({ code: 0 });
    await writeFile(join(out, 'data/one.json'), 'hand edited');
    expect(await only('one')).toMatchObject({ code: 2, error: expect.stringContaining('one.json') });
    expect(await readFile(join(out, 'data/one.json'), 'utf8')).toBe('hand edited');
  });

  test.each([0, 1])('a file created by an earlier command belongs to no later check, even under --bail (exit %i)', async (exit) => {
    const first = {
      command: process.execPath,
      args: ['-e', `require('node:fs').writeFileSync('reports/later.json','mine');process.exit(${exit})`],
    };
    await config({ checks: { first, later: probe } });
    const result = await run('--only', 'first,later', '--out', 'reports', '--bail');
    expect(result.code).toBe(exit === 0 ? 2 : 1);
    expect(existsSync(join(cwd, 'ran'))).toBe(false);
    expect(await run('--only', 'later', '--out', 'reports')).toMatchObject({ code: 2, error: expect.stringContaining('later.json') });
    expect(await readFile(join(cwd, 'reports/later.json'), 'utf8')).toBe('mine');
  });

  test('a report changed while its check sat out loses its inventory entry', async () => {
    const edit = {
      command: process.execPath,
      args: ['-e', "require('node:fs').writeFileSync('reports/probe.stderr.txt','my replacement')"],
    };
    await config({ checks: { probe, edit } });
    expect((await run('--only', 'probe', '--out', 'reports')).code).toBe(0);
    expect((await run('--only', 'edit', '--out', 'reports')).code).toBe(0);
    expect(await run('--only', 'probe', '--out', 'reports')).toMatchObject({ code: 2, error: expect.stringContaining('probe.stderr.txt') });
    expect(await readFile(join(cwd, 'reports/probe.stderr.txt'), 'utf8')).toBe('my replacement');
  });
});
