import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import type { CheckOutcome } from '../links.js';
import { checkPack, deriveRequired, evaluatePack, packInvocation } from '../pack.js';
import type { PackSpawn } from '../pack.js';

/** A fake spawner that returns a canned `pack --dry-run --json` file list. */
function fakePack(files: readonly string[]): PackSpawn {
  return () =>
    Promise.resolve({
      ok: true,
      exit_code: 0,
      stdout: JSON.stringify([{ files: files.map((path) => ({ path })) }]),
      stderr: '',
    });
}

/** Rejects `--dry-run` like an old pnpm, then fails the fallback pack too. */
const doubleFailSpawn: PackSpawn = (_command, args) =>
  args.includes('--dry-run')
    ? Promise.resolve({ ok: false, exit_code: 1, stdout: '', stderr: "Unknown option: 'dry-run'" })
    : Promise.resolve({ ok: false, exit_code: 1, stdout: '', stderr: 'ERR_PNPM_REGISTRY_DOWN' });

/** The pack subprocess itself fails to launch, rather than reporting a bad tarball. */
const brokenSpawn: PackSpawn = () =>
  Promise.resolve({ ok: false, exit_code: 1, stdout: '', stderr: 'ENOENT' } satisfies CheckOutcome);

/** Really spawns the package manager, for the cases that must exercise a live pack. */
const realSpawn: PackSpawn = (command, args, cwd) =>
  new Promise((resolve) => {
    const proc = nodeSpawn(command, args, {
      cwd,
      env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' },
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    proc.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    proc.on('error', (err) => resolve({ ok: false, exit_code: -1, stdout, stderr: err.message }));
    proc.on('close', (code) => resolve({ ok: code === 0, exit_code: code ?? -1, stdout, stderr }));
  });

describe('deriveRequired', () => {
  test('collects exports/main/types/bin targets plus README.md', () => {
    const required = deriveRequired({
      main: './dist/index.js',
      types: './dist/index.d.ts',
      exports: {
        '.': { import: './dist/index.js', types: './dist/index.d.ts' },
        './sub': './dist/sub.js',
      },
      bin: { cli: './dist/cli.js' },
    });
    expect([...required].toSorted()).toEqual(
      ['README.md', 'dist/cli.js', 'dist/index.d.ts', 'dist/index.js', 'dist/sub.js'].toSorted(),
    );
  });

  test('skips wildcard and null export entries', () => {
    const required = deriveRequired({
      exports: {
        './features/*': './dist/features/*.js',
        './blocked': null,
        '.': './dist/index.js',
      },
    });
    expect([...required].toSorted()).toEqual(['README.md', 'dist/index.js']);
  });

  test.each([
    ['dist/index', 'dist/index.js'],
    ['./dist', 'dist/index.js'],
    ['./dist/', 'dist/index.js'],
    ['dist/data', 'dist/data.json'],
    ['dist/index.js', 'dist/index.js'],
    ['dist/gone', 'dist/gone'],
  ])('a main of %s is the file Node loads for it, %s', (main, file) => {
    expect(deriveRequired({ main }, new Set(['dist/index.js', 'dist/index.d.ts', 'dist/data.json']))).toContain(file);
  });

  test('a main is never completed to a declaration file, nor a types to a module, so each is missing', () => {
    expect(deriveRequired({ main: 'dist/index' }, new Set(['dist/index.d.ts']))).toEqual(new Set(['dist/index', 'README.md']));
    expect(deriveRequired({ types: 'dist/index', typings: 'dist' }, new Set(['dist/index.js']))).toEqual(new Set(['dist/index', 'dist', 'README.md']));
  });

  test('a types without its extension is the declaration file, and an exports target or a bin is read exactly', () => {
    const packed = new Set(['dist/index.js', 'dist/index.d.ts']);
    expect(deriveRequired({ types: 'dist/index', typings: 'dist' }, packed)).toEqual(new Set(['dist/index.d.ts', 'README.md']));
    expect(deriveRequired({ exports: './dist/index', bin: 'dist' }, packed)).toEqual(new Set(['dist/index', 'dist', 'README.md']));
  });
});

describe('evaluatePack', () => {
  test('required file present, nothing forbidden → clean', () => {
    const required = new Set(['dist/index.js', 'README.md']);
    const { missing, forbidden } = evaluatePack(['dist/index.js', 'README.md', 'package.json'], required);
    expect(missing).toEqual([]);
    expect(forbidden).toEqual([]);
  });

  test('a dist declaration file is exempt from the .ts deny rule (Q8 carve-out)', () => {
    const required = new Set(['README.md']);
    const files = ['README.md', 'dist/internal.d.ts', 'dist/internal.d.ts.map', 'dist/sub.d.mts'];
    expect(evaluatePack(files, required).forbidden).toEqual([]);
  });

  test('a required path is never reported forbidden even if a deny rule would match it', () => {
    // exports pointing at source (misconfigured, but the require must win).
    const required = new Set(['src/index.ts', 'README.md']);
    expect(evaluatePack(['src/index.ts', 'README.md'], required).forbidden).toEqual([]);
  });

  test('a declaration file outside the built directory is forbidden', () => {
    expect(evaluatePack(['lib/extra.d.ts'], new Set()).forbidden).toMatchObject([{ path: 'lib/extra.d.ts' }]);
    expect(evaluatePack(['lib/extra.d.ts'], new Set(), 'lib/').forbidden).toEqual([]);
    expect(evaluatePack(['lib/extra.d.ts'], new Set(), '').forbidden).toEqual([]);
  });
});

describe('checkPack', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'checkride-pack-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function manifest(pkg: Record<string, unknown>): Promise<void> {
    await writeFile(join(dir, 'package.json'), JSON.stringify(pkg));
  }

  /** The verdict on `files` under `pm`, as the package manager lists them. */
  async function verdict(pm: 'npm' | 'pnpm', files: readonly string[]): Promise<unknown> {
    return JSON.parse((await checkPack({ cwd: dir, pm, spawn: fakePack(files) })).stdout);
  }

  test('passes when every required file is present and nothing is forbidden', async () => {
    await manifest({ name: 'lib', exports: './dist/index.js', types: './dist/index.d.ts' });
    const files = ['package.json', 'README.md', 'dist/index.js', 'dist/index.d.ts', 'dist/index.d.ts.map'];
    const outcome = await checkPack({ cwd: dir, pm: 'npm', spawn: fakePack(files) });
    expect(outcome.ok).toBe(true);
    expect(outcome.exit_code).toBe(0);
    const parsed = JSON.parse(outcome.stdout) as { ok: boolean; files: string[] };
    expect(parsed).toEqual({ ok: true, files });
  });

  test('fails and names a missing required file', async () => {
    await manifest({ name: 'lib', exports: './dist/index.js' });
    const outcome = await checkPack({ cwd: dir, pm: 'pnpm', spawn: fakePack(['package.json', 'README.md']) });
    expect(outcome.ok).toBe(false);
    expect(outcome.exit_code).toBe(1);
    const parsed = JSON.parse(outcome.stdout) as { ok: boolean; missing: string[]; forbidden: unknown[] };
    expect(parsed.missing).toContain('dist/index.js');
    expect(outcome.stderr).toContain('missing required file: dist/index.js');
  });

  test('fails on a forbidden path and names the matched pattern', async () => {
    await manifest({ name: 'lib', exports: './dist/index.js' });
    const files = ['package.json', 'README.md', 'dist/index.js', 'src/index.ts'];
    const outcome = await checkPack({ cwd: dir, pm: 'npm', spawn: fakePack(files) });
    expect(outcome.ok).toBe(false);
    const parsed = JSON.parse(outcome.stdout) as { forbidden: { path: string; pattern: string }[] };
    const hit = parsed.forbidden.find((f) => f.path === 'src/index.ts');
    expect(hit).toBeDefined();
    expect(hit?.pattern).toBeTruthy();
    expect(outcome.stderr).toContain('forbidden path src/index.ts');
    expect(outcome.stderr).toContain(`/${hit?.pattern ?? ''}/`);
  });

  test('honors the dist declaration carve-out end-to-end', async () => {
    await manifest({ name: 'lib', exports: './dist/index.js', types: './dist/index.d.ts' });
    // A dist .d.ts that no field requires must still not be flagged (Q8).
    const files = ['package.json', 'README.md', 'dist/index.js', 'dist/index.d.ts', 'dist/extra.d.ts'];
    const outcome = await checkPack({ cwd: dir, pm: 'pnpm', spawn: fakePack(files) });
    expect(outcome.ok).toBe(true);
  });

  describe('publishConfig', () => {
    test('pnpm publishes the fields it gives in place of the manifest’s own, and npm the manifest’s', async () => {
      await manifest({ name: 'lib', exports: './src/index.ts', types: './src/index.ts', publishConfig: { exports: './dist/index.js', types: './dist/index.d.ts' } });
      const built = ['package.json', 'README.md', 'dist/index.js', 'dist/index.d.ts'];
      expect(await verdict('pnpm', built)).toEqual({ ok: true, files: built });
      expect(await verdict('npm', built)).toMatchObject({ ok: false, missing: ['src/index.ts'] });
      expect(await verdict('pnpm', ['package.json', 'README.md', 'src/index.ts'])).toMatchObject({
        ok: false,
        missing: ['dist/index.js', 'dist/index.d.ts'],
        forbidden: [{ path: 'src/index.ts' }],
      });
    });

    test('pnpm packs its directory, with the manifest there, and each file is named from the package', async () => {
      await manifest({ name: 'lib', exports: './build/index.js', publishConfig: { directory: './build/' } });
      await mkdir(join(dir, 'build'));
      await writeFile(join(dir, 'build', 'package.json'), JSON.stringify({ name: 'lib', exports: './index.js' }));
      expect(await verdict('pnpm', ['package.json', 'README.md', 'index.js', 'extra.d.ts'])).toEqual({
        ok: true,
        files: ['build/package.json', 'build/README.md', 'build/index.js', 'build/extra.d.ts'],
      });
      expect(await verdict('pnpm', ['package.json', 'README.md'])).toMatchObject({ ok: false, missing: ['build/index.js'] });
    });

    test('a directory called src or docs forbids nothing it holds, and a src in it is still forbidden', async () => {
      await manifest({ name: 'lib', publishConfig: { directory: 'packages/docs/src' } });
      await mkdir(join(dir, 'packages', 'docs', 'src'), { recursive: true });
      await writeFile(join(dir, 'packages', 'docs', 'src', 'package.json'), JSON.stringify({ name: 'lib', main: './index.js' }));
      expect(await verdict('pnpm', ['package.json', 'README.md', 'index.js', 'util.js'])).toMatchObject({ ok: true });
      expect(await verdict('pnpm', ['package.json', 'README.md', 'index.js', 'src/util.js'])).toMatchObject({
        ok: false,
        missing: [],
        forbidden: [{ path: 'packages/docs/src/src/util.js' }],
      });
    });

    test('a directory that leads out of the repository is refused, and never read', async () => {
      const outside = await mkdtemp(join(tmpdir(), 'checkride-pack-outside-'));
      try {
        await writeFile(join(outside, 'package.json'), JSON.stringify({ exports: './secret.js' }));
        await symlink(outside, join(dir, 'linked'));
        await manifest({ name: 'lib', publishConfig: { directory: 'linked' } });
        const outcome = await checkPack({ cwd: dir, pm: 'pnpm', spawn: fakePack(['package.json']) });
        expect(outcome.stderr).toContain('publishConfig.directory "linked" leads outside the repository');
        expect(outcome.stdout + outcome.stderr).not.toContain('secret');
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });

    test('a package may publish from a directory at the top of its git repo', async () => {
      await mkdir(join(dir, '.git'));
      for (const [file, pkg] of [['packages/a', { publishConfig: { directory: '../../dist/a' } }], ['dist/a', { exports: './index.js' }]] as const) {
        await mkdir(join(dir, file), { recursive: true });
        await writeFile(join(dir, file, 'package.json'), JSON.stringify(pkg));
      }
      const outcome = await checkPack({ cwd: join(dir, 'packages', 'a'), pm: 'pnpm', spawn: fakePack(['README.md', 'index.js']) });
      expect(JSON.parse(outcome.stdout)).toEqual({ ok: true, files: ['../../dist/a/README.md', '../../dist/a/index.js'] });
    });
  });

  test('a pack that never finished reports why, as any check does', async () => {
    await manifest({ name: 'lib' });
    const timedOut: CheckOutcome = { ok: false, exit_code: -1, stdout: '', stderr: 'timed out after 5s\n' };
    expect(await checkPack({ cwd: dir, pm: 'pnpm', spawn: () => Promise.resolve(timedOut) })).toEqual(timedOut);
  });

  test('fails when the pack subprocess itself exits non-zero', async () => {
    await manifest({ name: 'lib' });
    const outcome = await checkPack({ cwd: dir, pm: 'npm', spawn: brokenSpawn });
    expect(outcome.ok).toBe(false);
    expect(outcome.stderr).toContain('pack exited 1');
  });

  test('falls back to a real pack when pnpm rejects --dry-run (pnpm < 10.26)', async () => {
    await manifest({ name: 'lib', exports: './dist/index.js' });
    const calls: string[][] = [];
    const files = ['package.json', 'README.md', 'dist/index.js'];
    const spawn: PackSpawn = (command, args) => {
      calls.push([command, ...args]);
      if (args.includes('--dry-run')) {
        return Promise.resolve({
          ok: false,
          exit_code: 1,
          stdout: '',
          stderr: " ERROR  Unknown option: 'dry-run'\nFor help, run: pnpm help pack",
        });
      }
      // Real pnpm emits a single object (not npm's array); both must parse.
      return Promise.resolve({
        ok: true,
        exit_code: 0,
        stdout: JSON.stringify({
          name: 'lib',
          version: '1.0.0',
          filename: 'lib-1.0.0.tgz',
          files: files.map((path) => ({ path })),
        }),
        stderr: '',
      });
    };
    const outcome = await checkPack({ cwd: dir, pm: 'pnpm', spawn });
    expect(outcome.ok).toBe(true);
    expect(calls).toHaveLength(2);
    const fallback = calls[1] ?? [];
    expect(fallback).toContain('--pack-destination');
    expect(fallback).toContain('--config.ignore-scripts=true');
    expect(fallback).not.toContain('--dry-run');
  });

  test('the fallback is pnpm-only: the same rejection under npm stays a plain failure', async () => {
    await manifest({ name: 'lib' });
    let calls = 0;
    const spawn: PackSpawn = () => {
      calls += 1;
      return Promise.resolve({ ok: false, exit_code: 1, stdout: '', stderr: "Unknown option: 'dry-run'" });
    };
    const outcome = await checkPack({ cwd: dir, pm: 'npm', spawn });
    expect(outcome.ok).toBe(false);
    expect(calls).toBe(1);
  });

  test('a failing fallback still fails the check, surfacing its error', async () => {
    await manifest({ name: 'lib' });
    const outcome = await checkPack({ cwd: dir, pm: 'pnpm', spawn: doubleFailSpawn });
    expect(outcome.ok).toBe(false);
    expect(outcome.stderr).toContain('ERR_PNPM_REGISTRY_DOWN');
  });
});

describe('packInvocation', () => {
  test('npm suppresses scripts with --ignore-scripts', () => {
    expect(packInvocation('npm')).toEqual({
      command: 'npm',
      args: ['pack', '--dry-run', '--json', '--ignore-scripts'],
    });
  });

  test('pnpm suppresses scripts with --config.ignore-scripts=true (it rejects the bare flag)', () => {
    expect(packInvocation('pnpm')).toEqual({
      command: 'pnpm',
      args: ['pack', '--dry-run', '--json', '--config.ignore-scripts=true'],
    });
  });

  test('yarn and bun are unavailable-until-adapter (D10)', () => {
    expect(packInvocation('yarn')).toBeNull();
    expect(packInvocation('bun')).toBeNull();
  });
});

describe('checkPack under an unsupported PM', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'checkride-pack-'));
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'lib' }));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test('never spawns and reports unavailable (defensive guard for yarn/bun)', async () => {
    let spawned = false;
    const spy: PackSpawn = () => {
      spawned = true;
      return Promise.resolve({ ok: true, exit_code: 0, stdout: '[]', stderr: '' });
    };
    const outcome = await checkPack({ cwd: dir, pm: 'yarn', spawn: spy });
    expect(spawned).toBe(false);
    expect(outcome.ok).toBe(false);
    expect(outcome.stderr).toContain('unsupported under yarn');
  });
});

describe('checkPack (real subprocess)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'checkride-pack-real-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test('runs a real `npm pack --dry-run`, parses its output, and --ignore-scripts suppresses prepack', async () => {
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({
        name: 'pack-fixture',
        version: '1.0.0',
        main: './index.js',
        exports: './index.js',
        files: ['index.js'],
        // A prepack that, if it ran, would leave a sentinel behind (Q7/D10).
        scripts: { prepack: `node -e "require('fs').writeFileSync('${join(dir, 'SENTINEL').replace(/\\/g, '\\\\')}','1')"` },
      }),
    );
    await writeFile(join(dir, 'index.js'), 'module.exports = {}\n');
    await writeFile(join(dir, 'README.md'), '# pack fixture\n');

    const outcome = await checkPack({ cwd: dir, pm: 'npm', spawn: realSpawn });

    expect(outcome.ok).toBe(true);
    const parsed = JSON.parse(outcome.stdout) as { ok: boolean; files: string[] };
    expect(parsed.files).toContain('index.js');
    expect(parsed.files).toContain('README.md');
    // The prepack script must not have run — else it would rewrite artifacts mid-run.
    expect(existsSync(join(dir, 'SENTINEL'))).toBe(false);
  });
});
