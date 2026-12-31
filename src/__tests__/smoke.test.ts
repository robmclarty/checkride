import { execFileSync, spawn as nodeSpawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { checkSmoke, enumerateExports, scanValueExports } from '../smoke.js';
import type { SmokeSpawn } from '../smoke.js';

describe('scanValueExports', () => {
  test('collects declared function/const/class/enum value exports', () => {
    const dts = [
      'export declare function bar(): void;',
      'export declare const foo: number;',
      'export declare class Baz {}',
      'export declare abstract class Qux {}',
      'export declare enum Color { Red, Green }',
    ].join('\n');
    expect(scanValueExports(dts)).toEqual(['Baz', 'Color', 'Qux', 'bar', 'foo']);
  });

  test('excludes type-only exports (type alias, interface, export type)', () => {
    const dts = [
      'export declare const live: number;',
      'export type Alias = string;',
      'export interface Shape { x: number }',
      'export type { OnlyType } from "./types.js";',
    ].join('\n');
    expect(scanValueExports(dts)).toEqual(['live']);
  });

  test('collects aliased and re-exported names, dropping `type` specifiers', () => {
    const dts = [
      'export { foo as bar, plain } from "./impl.js";',
      'export { type TypeOnly, alsoValue } from "./impl.js";',
    ].join('\n');
    expect(scanValueExports(dts)).toEqual(['alsoValue', 'bar', 'plain']);
  });

  test('excludes const enums (no runtime object) and namespace-nested exports', () => {
    const dts = [
      'export declare const enum Inlined { A, B }',
      'export declare namespace NS {',
      '  export const inner: number;',
      '}',
      'export declare const kept: number;',
    ].join('\n');
    expect(scanValueExports(dts)).toEqual(['kept']);
  });

  test('ignores an `export` that appears only inside a comment', () => {
    const dts = ['/** @example export declare function fake(): void; */', 'export declare const real: number;'].join('\n');
    expect(scanValueExports(dts)).toEqual(['real']);
  });
});

describe('enumerateExports', () => {
  test('enumerates literal exports subpaths with self-reference specifiers', () => {
    const { targets, skipped } = enumerateExports({
      name: '@scope/lib',
      exports: {
        '.': { types: './dist/index.d.ts', import: './dist/index.js' },
        './sub': './dist/sub.js',
      },
    });
    expect(skipped).toEqual([]);
    expect(targets.map((t) => [t.subpath, t.specifier])).toEqual([
      ['.', '@scope/lib'],
      ['./sub', '@scope/lib/sub'],
    ]);
    expect(targets[0]?.importFile).toBe('dist/index.js');
    expect(targets[0]?.typesFile).toBe('dist/index.d.ts');
  });

  test('skips and counts wildcard and null subpaths', () => {
    const { targets, skipped } = enumerateExports({
      name: 'lib',
      exports: {
        './features/*': './dist/features/*.js',
        './blocked': null,
        '.': './dist/index.js',
      },
    });
    expect(targets.map((t) => t.subpath)).toEqual(['.']);
    expect(skipped).toEqual([
      { subpath: './features/*', reason: 'wildcard subpath' },
      { subpath: './blocked', reason: 'null (blocked) subpath' },
    ]);
  });

  test('skips and counts a `.json` data subpath (e.g. ./package.json)', () => {
    const { targets, skipped } = enumerateExports({
      name: 'lib',
      exports: {
        '.': './dist/index.js',
        './package.json': './package.json',
      },
    });
    expect(targets.map((t) => t.subpath)).toEqual(['.']);
    expect(skipped).toEqual([{ subpath: './package.json', reason: 'json data subpath' }]);
  });

  test('skips and counts a subpath that leads to no module: a stylesheet, or types alone', () => {
    const { targets, skipped } = enumerateExports({
      name: 'lib',
      exports: {
        '.': './dist/index.js',
        './style.css': './dist/style.css',
        './types': { types: './dist/types.d.ts' },
        './nested': { import: { types: './dist/nested.d.mts' } },
        './declared': './dist/declared.d.ts',
        './native': './build/native.node',
        './bin': './bin/run',
      },
    });
    expect(targets.map((t) => t.subpath)).toEqual(['.', './native', './bin']);
    expect(skipped).toEqual([
      { subpath: './style.css', reason: 'not a JavaScript module' },
      { subpath: './types', reason: 'types-only subpath' },
      { subpath: './nested', reason: 'types-only subpath' },
      { subpath: './declared', reason: 'types-only subpath' },
    ]);
  });

  test('flags a dual package (explicit require condition) for a require probe', () => {
    const { targets } = enumerateExports({
      name: 'lib',
      exports: { '.': { import: './dist/index.js', require: './dist/index.cjs', types: './dist/index.d.ts' } },
    });
    expect(targets[0]?.hasRequire).toBe(true);
    expect(targets[0]?.requireFile).toBe('dist/index.cjs');
  });

  test('a bare-string export is single-format — never require-probed', () => {
    const { targets } = enumerateExports({ name: 'lib', exports: { '.': './dist/index.js' } });
    expect(targets[0]?.hasRequire).toBe(false);
    expect(targets[0]?.requireFile).toBeNull();
  });

  test('falls back to `main` when there is no exports field', () => {
    const { targets } = enumerateExports({ name: 'lib', main: './dist/index.js', types: './dist/index.d.ts' });
    expect(targets).toEqual([
      { subpath: '.', specifier: null, importFile: 'dist/index.js', requireFile: null, typesFile: 'dist/index.d.ts', hasRequire: false },
    ]);
  });

  test('treats a conditions-only exports object as the `.` subpath', () => {
    const { targets } = enumerateExports({ name: 'lib', exports: { import: './dist/index.js', types: './dist/index.d.ts' } });
    expect(targets.map((t) => t.subpath)).toEqual(['.']);
    expect(targets[0]?.specifier).toBe('lib');
  });
});

/** A real `node` spawner, mirroring the orchestrator's `spawnCheck` capture. */
const realSpawn: SmokeSpawn = (command, args, cwd) =>
  new Promise((resolve) => {
    const proc = nodeSpawn(command, args, { cwd, env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' } });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    proc.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    proc.on('error', (err) => resolve({ ok: false, exit_code: -1, stdout, stderr: err.message }));
    proc.on('close', (code) => resolve({ ok: code === 0, exit_code: code ?? -1, stdout, stderr }));
  });

describe('checkSmoke (real subprocess)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'checkride-smoke-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  /** Write a self-referencing ESM fixture package with a dist entry + its `.d.ts`. */
  async function fixture(pkg: Record<string, unknown>, files: Record<string, string>): Promise<void> {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ version: '1.0.0', type: 'module', ...pkg }));
    await Promise.all(
      Object.entries(files).map(async ([rel, content]) => {
        await mkdir(join(dir, rel, '..'), { recursive: true });
        await writeFile(join(dir, rel), content);
      }),
    );
  }

  const healthyExports = { '.': { types: './dist/index.d.ts', import: './dist/index.js' } };

  test('passes when the built module loads and its scanned value exports are live', async () => {
    await fixture(
      { name: 'smoke-ok', exports: healthyExports },
      {
        'dist/index.js': 'export const foo = 1;\nexport function bar() {}\nexport class Baz {}\n',
        'dist/index.d.ts':
          'export declare const foo: number;\nexport declare function bar(): void;\nexport declare class Baz {}\nexport interface Ignored { x: number }\n',
      },
    );
    const outcome = await checkSmoke({ cwd: dir, spawn: realSpawn, scratch: '.check' });
    expect(outcome.ok).toBe(true);
    expect(outcome.exit_code).toBe(0);
    const parsed = JSON.parse(outcome.stdout) as { ok: boolean; results: { subpath: string; ok: boolean }[] };
    expect(parsed.ok).toBe(true);
    expect(parsed.results).toEqual([{ subpath: '.', ok: true, errors: [] }]);
  });

  test('a named suite’s probe sits in its own scratch directory, beside nothing of the default suite’s', async () => {
    await fixture(
      { name: 'smoke-suite', exports: healthyExports },
      { 'dist/index.js': 'export const foo = 1;\n', 'dist/index.d.ts': 'export declare const foo: number;\n' },
    );
    const probes: string[] = [];
    const spy: SmokeSpawn = (command, args, ...rest) => { probes.push(args.at(-1) ?? ''); return realSpawn(command, args, ...rest); };
    expect((await checkSmoke({ cwd: dir, spawn: spy, scratch: '.check/suites/evals' })).ok).toBe(true);
    expect((await checkSmoke({ cwd: dir, spawn: spy, scratch: '.check' })).ok).toBe(true);
    expect(probes).toEqual([join(dir, '.check', 'suites', 'evals', 'smoke-probe.mjs'), join(dir, '.check', 'smoke-probe.mjs')]);
    expect(probes.every((probe) => existsSync(probe))).toBe(true);
  });

  test.each(['.check', '.check/suites', '.check/suites/evals/smoke-probe.mjs'])('refuses a link out of the repo at %s before writing or running a probe', async (linked) => {
    await fixture({ main: 'entry.js' }, { 'entry.js': 'export {};' });
    const elsewhere = await mkdtemp(join(tmpdir(), 'checkride-elsewhere-'));
    try {
      await writeFile(join(elsewhere, 'probe.mjs'), 'kept');
      const path = join(dir, linked);
      await mkdir(join(path, '..'), { recursive: true });
      await symlink(join(elsewhere, linked.endsWith('.mjs') ? 'probe.mjs' : ''), path);
      const spawn: SmokeSpawn = () => { throw new Error(`unexpected probe at ${linked}`); };
      const result = await checkSmoke({ cwd: dir, spawn, scratch: '.check/suites/evals' });
      expect(result).toMatchObject({ ok: false, stderr: expect.stringContaining('symlink') });
      expect(await readFile(join(elsewhere, 'probe.mjs'), 'utf8')).toBe('kept');
      expect(await readdir(elsewhere)).toEqual(['probe.mjs']);
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  test.each(['.check', '.check/suites'])('runs its probe through a link at %s to a directory the repo keeps elsewhere, and none below', async (linked) => {
    await fixture({ main: 'entry.js' }, { 'entry.js': 'export {};', 'kept/note.txt': 'kept' });
    await mkdir(join(dir, linked, '..'), { recursive: true });
    await symlink(join(dir, 'kept'), join(dir, linked));
    const probe = join('evals', 'smoke-probe.mjs');
    const check = (): ReturnType<typeof checkSmoke> => checkSmoke({ cwd: dir, spawn: realSpawn, scratch: '.check/suites/evals' });
    expect(await check()).toMatchObject({ ok: true });
    const at = join(dir, 'kept', linked === '.check' ? 'suites' : '', probe);
    expect(existsSync(at)).toBe(true);
    await rm(at);
    await symlink(join(dir, 'kept', 'note.txt'), at);
    expect(await check()).toMatchObject({ ok: false, stderr: expect.stringContaining('symlink') });
    expect(await readFile(join(dir, 'kept', 'note.txt'), 'utf8')).toBe('kept');
  });

  test.each(['import', 'require'])('resolves %s from the checked package even when scratch sits beside a working copy', async (broken) => {
    const pkg = { name: 'smoke-copy', exports: { '.': { import: './index.mjs', require: './index.cjs' } } };
    await fixture(pkg, {
      'app/package.json': JSON.stringify(pkg),
      'app/index.mjs': broken === 'import' ? 'throw Error("broken import")' : '',
      'app/index.cjs': broken === 'require' ? 'throw Error("broken require")' : '',
      'index.mjs': '',
      'index.cjs': '',
      'build/note': '',
    });
    execFileSync('git', ['init', '-q'], { cwd: dir });
    const cwd = join(dir, 'app');
    await symlink('../build', join(cwd, '.check'));
    const result = await checkSmoke({ cwd, spawn: realSpawn, scratch: '.check' });
    expect(result.ok).toBe(false);
    expect(result.stderr).toContain(`broken ${broken}`);
    await writeFile(join(cwd, broken === 'import' ? 'index.mjs' : 'index.cjs'), '');
    expect((await checkSmoke({ cwd, spawn: realSpawn, scratch: '.check' })).ok).toBe(true);
  });

  test('fails when a module throws on import', async () => {
    await fixture(
      { name: 'smoke-throw', exports: healthyExports },
      { 'dist/index.js': "throw new Error('boom on load');\nexport const foo = 1;\n", 'dist/index.d.ts': 'export declare const foo: number;\n' },
    );
    const outcome = await checkSmoke({ cwd: dir, spawn: realSpawn, scratch: '.check' });
    expect(outcome.ok).toBe(false);
    expect(outcome.exit_code).toBe(1);
    expect(outcome.stderr).toContain('import failed');
    expect(outcome.stderr).toContain('boom on load');
  });

  test('fails when a declared value export is missing at runtime', async () => {
    await fixture(
      { name: 'smoke-missing', exports: healthyExports },
      {
        'dist/index.js': 'export const foo = 1;\n',
        'dist/index.d.ts': 'export declare const foo: number;\nexport declare function gone(): void;\n',
      },
    );
    const outcome = await checkSmoke({ cwd: dir, spawn: realSpawn, scratch: '.check' });
    expect(outcome.ok).toBe(false);
    expect(outcome.stderr).toContain('missing value export(s): gone');
  });

  test('ignores type-only exports (an interface need not exist at runtime)', async () => {
    await fixture(
      { name: 'smoke-types', exports: healthyExports },
      {
        'dist/index.js': 'export const foo = 1;\n',
        'dist/index.d.ts': 'export declare const foo: number;\nexport interface Shape { x: number }\nexport type Alias = string;\n',
      },
    );
    const outcome = await checkSmoke({ cwd: dir, spawn: realSpawn, scratch: '.check' });
    expect(outcome.ok).toBe(true);
  });

  describe('names a .d.ts passes on, as tsc writes them, with nothing to tell a type from a value', () => {
    const index = [
      "export { Options, run as start, gone } from './impl.js';",
      "export { default as main } from './main.js';",
      "export { Elsewhere } from 'another-package';",
      "import { Mode as Mode_1, Level } from './impl.js';",
      'export { Mode_1 as Mode, Level };',
    ].join('\n');
    const declared = {
      'dist/index.d.ts': index,
      'dist/impl.d.ts': [
        "export { Options } from './types.js';",
        'export declare function run(): void;',
        'declare const gone: number;',
        'export { gone };',
        'export type Mode = "a";',
        'export declare const enum Level { Low }',
      ].join('\n'),
      'dist/types.d.ts': 'export interface Options { a: string }\n',
      'dist/main.d.ts': 'declare const _default: { a: string };\nexport default _default;\n',
    };

    test('a type isn’t looked for at run time, wherever it’s declared', async () => {
      await fixture({ name: 'smoke-reexport', exports: healthyExports }, { ...declared, 'dist/index.js': 'export const start = 1, main = 2, gone = 3;\n' });
      expect(JSON.parse((await checkSmoke({ cwd: dir, spawn: realSpawn, scratch: '.check' })).stdout)).toMatchObject({ ok: true });
    });

    test('a value still is, under the name it’s passed on by', async () => {
      await fixture({ name: 'smoke-reexport', exports: healthyExports }, { ...declared, 'dist/index.js': 'export const run = 1;\n' });
      const outcome = await checkSmoke({ cwd: dir, spawn: realSpawn, scratch: '.check' });
      expect(outcome.stderr).toContain('missing value export(s): gone, main, start\n');
    });

    test('a namespace is a value when it holds one, or is a module taken whole', async () => {
      await fixture({ name: 'smoke-namespace', exports: healthyExports }, {
        'dist/index.js': 'export const a = 1;\n',
        'dist/index.d.ts': [
          "import * as whole from 'another-package';",
          'declare namespace full {',
          '    const x: number;',
          '}',
          'declare namespace types {',
          '    interface Shape { x: number }',
          '    const enum Level { Low }',
          '}',
          'export { full, types, whole };',
        ].join('\n'),
      });
      const outcome = await checkSmoke({ cwd: dir, spawn: realSpawn, scratch: '.check' });
      expect(outcome.stderr).toContain('missing value export(s): full, whole\n');
    });
  });

  test('a module that prints as it loads, and one that leaves a timer running, still pass, at once', async () => {
    await fixture({ name: 'smoke-noisy', exports: { '.': './noisy.js', './busy': './busy.js' } }, {
      'noisy.js': "process.stdout.write('loaded, with no newline');\nexport const a = 1;\n",
      'busy.js': 'setInterval(() => {}, 1000);\nexport const b = 1;\n',
    });
    expect(JSON.parse((await checkSmoke({ cwd: dir, spawn: realSpawn, scratch: '.check' })).stdout)).toMatchObject({ ok: true });
  });

  test('a module that ends the process fails, though what it printed reads as a verdict', async () => {
    await fixture({ name: 'smoke-exit', exports: './index.js' }, { 'index.js': 'console.log(JSON.stringify({ ok: true, results: [] }));\nprocess.exit(0);\n' });
    const outcome = await checkSmoke({ cwd: dir, spawn: realSpawn, scratch: '.check' });
    expect(outcome).toMatchObject({ ok: false, exit_code: 1 });
    expect(outcome.stderr).toContain('smoke probe failed (exit 0)');
  });

  test.each(['dist/index', './dist', './dist/'])('a main of %s is found as Node finds it', async (main) => {
    await fixture({ name: 'smoke-main', main, type: 'commonjs' }, { 'dist/index.js': 'exports.a = 1;\n' });
    expect((await checkSmoke({ cwd: dir, spawn: realSpawn, scratch: '.check' })).ok).toBe(true);
  });

  test('a types field that names a directory asserts nothing, and is no crash', async () => {
    await fixture({ name: 'smoke-types-dir', main: 'dist/index.js', types: './dist' }, { 'dist/index.js': 'export const a = 1;\n' });
    expect((await checkSmoke({ cwd: dir, spawn: realSpawn, scratch: '.check' })).ok).toBe(true);
  });

  test('a probe that never finished reports why, as any check does', async () => {
    await fixture({ name: 'smoke-hung', exports: './index.js' }, { 'index.js': 'export const a = 1;\n' });
    const timedOut = { ok: false, exit_code: -1, stdout: '', stderr: 'timed out after 5s\n' };
    expect(await checkSmoke({ cwd: dir, spawn: () => Promise.resolve(timedOut), scratch: '.check' })).toEqual(timedOut);
  });

  test.skipIf(process.getuid?.() === 0)('skips with the scratch reason when .check/ is read-only, and never spawns (F29)', async () => {
    await fixture(
      { name: 'smoke-read-only', exports: healthyExports },
      { 'dist/index.js': 'export const foo = 1;\n', 'dist/index.d.ts': 'export declare const foo: number;\n' },
    );
    await mkdir(join(dir, '.check'), { mode: 0o555 });
    let spawned = false;
    const spy: SmokeSpawn = (...args) => {
      spawned = true;
      return realSpawn(...args);
    };
    try {
      const outcome = await checkSmoke({ cwd: dir, spawn: spy, scratch: '.check' });
      expect(spawned).toBe(false);
      expect(outcome.skip).toBe('needs a writable ./.check for scratch files');
    } finally {
      await chmod(join(dir, '.check'), 0o755);
    }
  });

  test('fails when no entry is a module, naming what each one is', async () => {
    await fixture({ name: 'smoke-none', exports: { './a.css': './a.css', '.': { types: './index.d.ts' } } }, { 'a.css': '', 'index.d.ts': '' });
    const outcome = await checkSmoke({ cwd: dir, spawn: realSpawn, scratch: '.check' });
    expect(outcome).toMatchObject({ ok: false, exit_code: 1 });
    expect(outcome.stderr).toContain('nothing to smoke-test (./a.css: not a JavaScript module, .: types-only subpath)');
    await fixture({ name: 'smoke-bare' }, {});
    expect((await checkSmoke({ cwd: dir, spawn: realSpawn, scratch: '.check' })).stderr).toMatch(/nothing to smoke-test\n$/);
  });

  test('fails with a "did build run?" hint when the dist artifact is absent (never spawns)', async () => {
    await fixture({ name: 'smoke-no-dist', exports: healthyExports }, {});
    let spawned = false;
    const spy: SmokeSpawn = (...args) => {
      spawned = true;
      return realSpawn(...args);
    };
    const outcome = await checkSmoke({ cwd: dir, spawn: spy, scratch: '.check' });
    expect(spawned).toBe(false);
    expect(outcome.ok).toBe(false);
    expect(outcome.stderr).toContain('dist/index.js');
    expect(outcome.stderr).toContain('did `build` run?');
  });
});
