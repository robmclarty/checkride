/**
 * R6.6: a repo runs checkride through its `check` script when it has a
 * `package.json`, through the checkride its root `mise.toml` pins when it has
 * none, and through the one on `PATH` otherwise; a directory in a repo goes by
 * the nearest of each, up to the root; and each entry command renders the full
 * check, a subcommand and the gate's argv its own way.
 */

import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { fakeSea } from '../../../test/helpers/sea.js';
import { MISE_IDS, runtime } from '../../channel.js';

import type { EntryCommand } from '../index.js';
import { asEntry, entryArgv, entryCheckride, entrySpawn, entryText, resolveEntry } from '../index.js';

const mise: EntryCommand = { kind: 'mise' };
const path: EntryCommand = { kind: 'path' };

describe('resolveEntry', () => {
  let repo: string;
  beforeEach(async () => { repo = await mkdtemp(join(tmpdir(), 'checkride-entry-')); });
  afterEach(async () => { await rm(repo, { recursive: true, force: true }); });

  test('a package.json with a check script runs it, a mise pin beside it notwithstanding', async () => {
    await writeFile(join(repo, 'package.json'), JSON.stringify({ scripts: { check: 'checkride' } }));
    await writeFile(join(repo, 'mise.toml'), '[tools]\n"npm:checkride" = "0.14.0"\n');
    expect(resolveEntry(repo, 'npm')).toEqual({ kind: 'script', pm: 'npm' });
  });

  test('a package.json without one keeps the check script, which init wires', async () => {
    await writeFile(join(repo, 'package.json'), '{"name":"x"}');
    expect(resolveEntry(repo, 'pnpm')).toEqual({ kind: 'script', pm: 'pnpm' });
  });

  test.each([
    ['mise.toml', '[tools]\n"npm:checkride" = "0.14.0"\nnode = "22"\n'],
    ['mise.toml', '[tools]\n"github:robmclarty/checkride" = "latest"\n'],
    ['.mise.toml', '[tools]\n"npm:checkride" = { version = "0.14.0" }\n'],
  ])('with no package.json, a root %s that pins checkride runs mise’s copy', async (file, text) => {
    await writeFile(join(repo, file), text);
    expect(resolveEntry(repo, 'pnpm')).toEqual(mise);
  });

  test('with no package.json and no pin, the checkride on PATH runs, unpinned', async () => {
    await writeFile(join(repo, 'mise.toml'), '[tools]\ngo = "1.27"\ncheckride-ish = "1"\n');
    expect(resolveEntry(repo, 'pnpm')).toEqual(path);
  });

  test('reads files through the reader it is given', () => {
    expect(resolveEntry('/nowhere', 'yarn', { read: () => '{"scripts":{"check":"x"}}' })).toEqual({ kind: 'script', pm: 'yarn' });
    expect(resolveEntry('/nowhere', 'yarn', { read: () => null })).toEqual(path);
  });

  describe('in a directory of a repo', () => {
    const script: EntryCommand = { kind: 'script', pm: 'npm' };
    const pin = '[tools]\n"npm:checkride" = "0.14.0"\n';
    let web: string;
    beforeEach(async () => {
      web = join(repo, 'apps', 'web');
      await mkdir(web, { recursive: true });
    });

    test('with no package.json of its own, it runs the repo’s check script, or the checkride the repo pins', async () => {
      await writeFile(join(repo, 'mise.toml'), pin);
      expect(resolveEntry(web, 'npm', { top: repo })).toEqual(mise);
      await writeFile(join(repo, 'package.json'), JSON.stringify({ scripts: { check: 'checkride' } }));
      expect(resolveEntry(web, 'npm', { top: repo })).toEqual(script);
    });

    test('its own package.json is the one its package manager reads, so the repo’s check script isn’t its own', async () => {
      await writeFile(join(repo, 'package.json'), JSON.stringify({ scripts: { check: 'checkride' } }));
      await writeFile(join(repo, 'mise.toml'), pin);
      await writeFile(join(web, 'package.json'), '{"name":"web"}');
      expect(resolveEntry(web, 'npm', { top: repo })).toEqual(mise);
      await writeFile(join(web, 'package.json'), JSON.stringify({ scripts: { check: 'checkride' } }));
      expect(resolveEntry(web, 'npm', { top: repo })).toEqual(script);
    });

    test('nothing above it counts unless the repo’s root is named', async () => {
      await writeFile(join(repo, 'package.json'), JSON.stringify({ scripts: { check: 'checkride' } }));
      await writeFile(join(repo, 'mise.toml'), pin);
      expect(resolveEntry(web, 'npm')).toEqual(path);
      expect(resolveEntry(web, 'npm', { top: join(repo, 'apps') })).toEqual(path);
    });
  });
});

describe('rendering an entry command', () => {
  test('the full check, as a person types it', () => {
    expect(entryText('pnpm')).toBe('pnpm check');
    expect(entryText({ kind: 'script', pm: 'npm' })).toBe('npm run check');
    expect(entryText(mise)).toBe('mise exec -- checkride');
    expect(entryText(path)).toBe('checkride');
  });

  test('a subcommand, through the package manager’s launcher, mise or PATH', () => {
    expect(entryCheckride('npm', ['triage'])).toBe('npx --no-install checkride triage');
    expect(entryCheckride(mise, ['gate', '--harness', 'claude'], { quiet: true })).toBe('mise exec -- checkride gate --harness claude');
    expect(entryCheckride(path, ['triage'])).toBe('checkride triage');
  });

  test('only a caller that parses the output gets the flags that keep it clean', () => {
    expect(entryCheckride('yarn', ['triage'])).toBe('yarn checkride triage');
    expect(entryCheckride('yarn', ['gate'], { quiet: true })).toBe('yarn run --silent checkride gate');
    expect(entryCheckride('pnpm', ['triage'])).toBe('pnpm exec checkride triage');
    expect(entryCheckride('pnpm', ['gate'], { quiet: true })).toBe('pnpm --config.verify-deps-before-run=false exec checkride gate');
  });

  test('the argv that runs the check, npm alone putting -- before its flags', () => {
    expect(entryArgv('npm', ['--strict'])).toEqual(['npm', 'run', 'check', '--', '--strict']);
    expect(entryArgv('npm', [])).toEqual(['npm', 'run', 'check']);
    expect(entryArgv('pnpm', ['--strict'])).toEqual(['pnpm', 'run', 'check', '--strict']);
    expect(entryArgv(mise, ['--strict', '--digest'])).toEqual(['mise', 'exec', '--', 'checkride', '--strict', '--digest']);
    expect(entryArgv(path, [])).toEqual(['checkride']);
  });

  test('a bare package manager reads as its check script', () => {
    expect(asEntry('bun')).toEqual({ kind: 'script', pm: 'bun' });
    expect(asEntry(mise)).toBe(mise);
  });
});

describe('by channel', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  test('from npm, what is spawned is what is shown, for every entry', () => {
    fakeSea(false);
    for (const entry of [path, mise, asEntry('npm')]) expect(entrySpawn(entry, ['--bail'])).toEqual(entryArgv(entry, ['--bail']));
    expect(entrySpawn(path, ['--bail'])).toEqual(['checkride', '--bail']);
  });

  test('the binary runs itself for the checkride on PATH, and still shows `checkride`', () => {
    fakeSea();
    expect(entrySpawn(path, ['--bail'])).toEqual([process.execPath, '--bail']);
    expect(entryArgv(path, ['--bail'])).toEqual(['checkride', '--bail']);
    expect(entryText(path)).toBe('checkride');
    expect(entryCheckride(path, ['triage'])).toBe('checkride triage');
  });

  test('the binary leaves a mise entry and a package-manager entry as they are', () => {
    fakeSea();
    expect(entrySpawn(mise, ['--bail'])).toEqual(['mise', 'exec', '--', 'checkride', '--bail']);
    expect(entrySpawn('npm', ['--bail'])).toEqual(['npm', 'run', 'check', '--', '--bail']);
  });

  test('the pin each channel recommends installs that channel', () => {
    fakeSea(false);
    expect(runtime().pin).toBe("mise use 'npm:checkride[allow_low_downloads=true]@<version>'");
    fakeSea();
    expect(runtime().pin).toBe('mise use github:robmclarty/checkride@<version>');
  });

  test('the binary’s mise id names the repository package.json does, whose releases carry the binaries', () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', '..', 'package.json'), 'utf8')) as { repository: { url: string } };
    const slug = /github\.com\/(.+?)(?:\.git)?$/.exec(pkg.repository.url)?.[1];
    expect(MISE_IDS.binary).toBe(`github:${slug}`);
  });
});
