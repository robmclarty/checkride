/**
 * A configuration may name inputs and artifacts. It cannot grant access
 * outside the work tree or ownership of files in a shared output directory.
 */

import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { runCli } from '../../src/cli.js';
import { loadConfig, resolveChecks } from '../../src/config.js';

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
