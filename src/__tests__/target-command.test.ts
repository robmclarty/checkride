/**
 * `checkride target add` (R7.4, S11): it declares a target, adopting the tools
 * its root configures, converts a repo without targets, rewrites its baseline
 * so the next full run masks exactly what the last one did (F22), prints each
 * change, and under `--dry-run` writes nothing. A change that would break the
 * config exits 2 having written nothing.
 */

import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { runCli } from '../cli.js';
import { loadConfig } from '../config.js';
import type { CheckRunner, Out } from '../orchestrator/index.js';
import { runChecks } from '../orchestrator/index.js';
import { runTargetAdd } from '../target-command.js';

function sink(): { out: Out; text: () => string } {
  let text = '';
  return { out: { write: (chunk: string) => { text += chunk; return true; } }, text: () => text };
}

/** An oxlint `--format=json` payload with one error per `[file, code, message]`. */
function oxlint(findings: [string, string, string][]): string {
  return JSON.stringify({ diagnostics: findings.map(([filename, code, message]) => ({ filename, code, message, severity: 'error' })) });
}

/** A runner whose lint reports one grandfathered finding, and whose every other check passes. */
const lintRunner: CheckRunner = (r) =>
  Promise.resolve(
    r.slot === 'lint' && r.target !== 'scripts'
      ? { ok: false, exit_code: 1, stdout: oxlint([['src/a.ts', 'no-x', 'bad'], ['src/b.ts', 'no-y', 'worse']]), stderr: '' }
      : { ok: true, exit_code: 0, stdout: '', stderr: '' },
  );

describe('runTargetAdd', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-target-add-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const put = async (path: string, content = ''): Promise<void> => {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content);
  };
  const read = (path: string): Promise<string> => readFile(join(dir, path), 'utf8');
  const add = (opts: Partial<Parameters<typeof runTargetAdd>[0]> = {}, out = sink()) =>
    runTargetAdd({ cwd: dir, name: 'scripts', lang: 'bash', root: 'scripts', stdout: out.out, ...opts });

  test.each(['checkride.config.json', 'checkride.baseline.json', 'py/ruff.toml'])('refuses a linked %s before declaring the new target', async (path) => {
    await put('py/setup.py');
    await symlink(join(dir, 'missing'), join(dir, path));
    await expect(add({ name: 'py', lang: 'python', root: 'py', add: ['lint'] })).rejects.toThrow(/symlink/);
    expect(existsSync(join(dir, 'missing'))).toBe(false);
    expect(existsSync(join(dir, 'checkride.config.json'))).toBe(false);
  });

  test('a target root may not escape the repo, by its path or through a symlink', async () => {
    const elsewhere = await mkdtemp(join(tmpdir(), 'checkride-elsewhere-'));
    try {
      await writeFile(join(elsewhere, 'setup.py'), '');
      await symlink(elsewhere, join(dir, 'alias'));
      await expect(add({ root: '../scripts' })).rejects.toThrow(/inside the repo/);
      await expect(add({ name: 'py', lang: 'python', root: 'alias', add: ['lint'] })).rejects.toThrow(/inside the repo/);
      expect(existsSync(join(elsewhere, 'ruff.toml'))).toBe(false);
      expect(existsSync(join(dir, 'checkride.config.json'))).toBe(false);
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  test('the config, the baseline and the scaffold are written through links that stay in the repo, and the links stay', async () => {
    await put('py/setup.py');
    await put('.oxlintrc.json', '{}');
    await put('meta/config.json', JSON.stringify({ checks: { lint: 'oxlint' } }));
    await put('meta/baseline.json', JSON.stringify({ schema_version: 1, slots: { lint: ['src/a.ts:no-x:bad'] } }));
    const links = { alias: 'py', 'checkride.config.json': 'meta/config.json', 'checkride.baseline.json': 'meta/baseline.json' };
    await Promise.all(Object.entries(links).map(([path, target]) => symlink(target, join(dir, path))));
    expect((await add({ name: 'py', lang: 'python', root: 'alias', add: ['lint'] })).exitCode).toBe(0);
    expect(existsSync(join(dir, 'py/ruff.toml'))).toBe(true);
    expect(JSON.parse(await read('meta/config.json'))).toMatchObject({ targets: { app: { lang: 'ts' }, py: { root: 'alias' } } });
    expect(JSON.parse(await read('meta/baseline.json'))).toEqual({ schema_version: 1, slots: { 'app:lint': ['src/a.ts:no-x:bad'] } });
    for (const [path, target] of Object.entries(links)) {
      // oxlint-disable-next-line no-await-in-loop -- three small links, read in turn.
      expect(await readlink(join(dir, path)), path).toBe(target);
    }
  });

  test.each([true, false])('another suite’s alias stops a target conversion before the config write (dry run %s)', async (dryRun) => {
    const config = '{"checks":{"lint":"oxlint"}}';
    const baseline = '{"schema_version":1,"slots":{"lint":["held"]}}';
    await put('checkride.config.json', config);
    await put('checkride.baseline.json', baseline);
    await symlink('checkride.baseline.json', join(dir, 'checkride.evals.baseline.json'));
    await put('scripts/a.sh');
    await expect(add({ dryRun })).rejects.toThrow('the same file as checkride.evals.baseline.json');
    expect(await read('checkride.config.json')).toBe(config);
    expect(await read('checkride.baseline.json')).toBe(baseline);
  });

  test('converting a repo with a baseline keeps every grandfathered finding masked on the next full run (F22)', async () => {
    await put('package.json', '{"name":"x"}');
    await put('scripts/run.sh', '#!/bin/sh\n');
    await put('checkride.config.json', JSON.stringify({ checks: { lint: 'oxlint', links: false } }));
    await put('checkride.baseline.json', JSON.stringify({ schema_version: 1, slots: { lint: ['src/a.ts:no-x:bad', 'src/b.ts:no-y:worse'], spell: ['README.md:teh'] } }));
    const before = await runChecks({ cwd: dir, config: loadConfig(dir), runner: lintRunner, stderr: sink().out });
    expect(before.summary.checks.find((c) => c.name === 'lint')).toMatchObject({ ok: true, baselined: 2 });

    const out = sink();
    const result = await add({}, out);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(await read('checkride.baseline.json'))).toEqual({
      schema_version: 1,
      slots: { 'app:lint': ['src/a.ts:no-x:bad', 'src/b.ts:no-y:worse'], spell: ['README.md:teh'] },
    });
    expect(out.text()).toContain('checkride.baseline.json: lint renamed app:lint (2 keys)');
    expect(out.text()).toContain('checks.lint moved to targets.app.checks.lint');
    expect(out.text()).toContain('wrote checkride.config.json, checkride.baseline.json');

    const after = await runChecks({ cwd: dir, config: loadConfig(dir), runner: lintRunner, stderr: sink().out });
    expect(after.summary.checks.find((c) => c.name === 'app:lint')).toMatchObject({ ok: true, baselined: 2 });
    expect(after.exitCode).toBe(before.exitCode);
    // A full run observed both findings, so the ratchet pruned nothing.
    expect(JSON.parse(await read('checkride.baseline.json')).slots['app:lint']).toHaveLength(2);
  });

  test('a repo whose included files declare its targets gains the one asked for, and no app target', async () => {
    await put('package.json', '{"name":"x"}');
    await put('tools/run.sh', '#!/bin/sh\n');
    await put('services/api/go.mod', 'module x\n');
    await put('services/checkride.config.json', JSON.stringify({ targets: { api: { lang: 'go', root: 'api' } } }));
    await put('checkride.config.json', JSON.stringify({ include: ['services'] }));
    expect((await add({ name: 'tools', root: 'tools' })).exitCode).toBe(0);
    expect(JSON.parse(await read('checkride.config.json'))).toEqual({ include: ['services'], targets: { tools: { lang: 'bash', root: 'tools' } } });
  });

  test('the config keeps the layout it had', async () => {
    await put('scripts/run.sh', '#!/bin/sh\n');
    await put('checkride.config.json', '{\r\n\t"targets": {\r\n\t\t"api": { "lang": "go", "root": "api" }\r\n\t}\r\n}');
    await put('api/go.mod', 'module x\n');
    expect((await add()).exitCode).toBe(0);
    const text = await read('checkride.config.json');
    expect(text.split('\r\n').slice(0, 3)).toEqual(['{', '\t"targets": {', '\t\t"api": {']);
    expect(text.replaceAll('\r\n', '')).not.toContain('\n');
    expect(text.endsWith('}')).toBe(true);
  });

  test('--dry-run prints every change and writes nothing', async () => {
    await put('package.json', '{"name":"x"}');
    await put('scripts/.shellcheckrc');
    await put('checkride.config.json', '{"checks":{"lint":"oxlint"}}');
    await put('checkride.baseline.json', '{"schema_version":1,"slots":{"lint":["a:b:c"]}}');
    const out = sink();
    const result = await add({ dryRun: true }, out);
    expect(result).toMatchObject({ exitCode: 0, written: [] });
    expect(await read('checkride.config.json')).toBe('{"checks":{"lint":"oxlint"}}');
    expect(await read('checkride.baseline.json')).toBe('{"schema_version":1,"slots":{"lint":["a:b:c"]}}');
    expect(out.text()).toContain('targets.scripts.checks.lint: "shellcheck"');
    expect(out.text()).toContain('dry run: nothing written');
  });

  test('creates the config when there is none, naming the schema, and a markerless root that checks nothing becomes no target', async () => {
    await put('scripts/a.sh');
    await add();
    const config = JSON.parse(await read('checkride.config.json')) as Record<string, unknown>;
    expect(config['$schema']).toMatch(/schema\/checkride\.config\.schema\.json$/);
    expect(config['targets']).toEqual({ scripts: { lang: 'bash', root: 'scripts' } });
  });

  test('in a markerless repo, a ts target below the root is declared alone, where a ts target at . would have blocked it', async () => {
    await put('apps/web/package.json', '{"name":"web"}');
    const argv = ['target', 'add', 'web', '--lang', 'ts', '--root', 'apps/web'];
    expect(await runCli(argv, { cwd: dir, stdout: sink().out, stderr: sink().out, env: {} })).toBe(0);
    expect(JSON.parse(await read('checkride.config.json')).targets).toEqual({ web: { lang: 'ts', root: 'apps/web' } });
  });

  test('a markerless root still becomes the ts target app when it configures a tool, or an entry picks one; an entry that only tunes stays put', async () => {
    await put('scripts/a.sh');
    await put('.oxlintrc.json', '{}');
    await add();
    expect(JSON.parse(await read('checkride.config.json')).targets).toEqual({
      app: { lang: 'ts', root: '.' },
      scripts: { lang: 'bash', root: 'scripts' },
    });

    await rm(join(dir, '.oxlintrc.json'));
    await put('checkride.config.json', JSON.stringify({ checks: { lint: 'oxlint', test: { timeout: 30 } } }));
    await add();
    expect(JSON.parse(await read('checkride.config.json')).targets['app']).toEqual({ lang: 'ts', root: '.', checks: { lint: 'oxlint', test: { timeout: 30 } } });

    await put('checkride.config.json', JSON.stringify({ checks: { test: { timeout: 30 }, lint: false } }));
    await add();
    const tuned = JSON.parse(await read('checkride.config.json')) as Record<string, unknown>;
    expect(tuned['targets']).toEqual({ scripts: { lang: 'bash', root: 'scripts' } });
    expect(tuned['checks']).toEqual({ test: { timeout: 30 }, lint: false });
  });

  test('converting a go.mod root names its implicit target a go one, and a go target at . takes it over (R2.1)', async () => {
    await put('go.mod', 'module example.com/m\n');
    await put('scripts/a.sh');
    await add();
    expect(JSON.parse(await read('checkride.config.json')).targets).toEqual({ app: { lang: 'go', root: '.' }, scripts: { lang: 'bash', root: 'scripts' } });

    await rm(join(dir, 'checkride.config.json'));
    await add({ name: 'svc', lang: 'go', root: '.' });
    expect(JSON.parse(await read('checkride.config.json')).targets).toEqual({ svc: { lang: 'go', root: '.', checks: { types: 'go-build', test: 'go-test' } } });
  });

  test('adopts the tools the root configures, and --add names the blessed one and scaffolds a ts target’s config', async () => {
    await put('checkride.config.json', JSON.stringify({ targets: { scripts: { lang: 'bash', root: 'scripts' } } }));
    await put('scripts/a.sh');
    await put('apps/web/vitest.config.ts');
    const out = sink();
    await add({ name: 'web', lang: 'ts', root: './apps/web/', add: ['lint'] }, out);
    expect(JSON.parse(await read('checkride.config.json')).targets.web).toEqual({
      lang: 'ts', root: 'apps/web', checks: { test: 'vitest', lint: 'oxlint' },
    });
    expect(existsSync(join(dir, 'apps/web/.oxlintrc.json'))).toBe(true);
    expect(out.text()).toContain('apps/web/.oxlintrc.json written (--add)');
  });

  test('a ts target’s --add writes no config beside one its tool reads already, and writes one beside another tool’s, since the target names the blessed tool', async () => {
    await put('checkride.config.json', JSON.stringify({ targets: { scripts: { lang: 'bash', root: 'scripts' } } }));
    await put('scripts/a.sh');
    await put('web/vitest.config.mts');
    await put('web/biome.json', '{}');
    const out = sink();
    await add({ name: 'web', lang: 'ts', root: 'web', add: ['test', 'lint'] }, out);
    expect(existsSync(join(dir, 'web/vitest.config.ts'))).toBe(false);
    expect(out.text()).toContain('--add test (vitest.config.mts configures it already)');
    expect(existsSync(join(dir, 'web/.oxlintrc.json'))).toBe(true);
    expect(JSON.parse(await read('checkride.config.json')).targets.web.checks).toMatchObject({ test: 'vitest', lint: 'oxlint' });
  });

  test('a bash target’s --add names its tool and scaffolds nothing', async () => {
    await put('checkride.config.json', JSON.stringify({ targets: { web: { lang: 'ts', root: 'web' } } }));
    await put('web/package.json');
    await put('scripts/a.sh');
    await add({ add: ['lint', 'format'] });
    expect(JSON.parse(await read('checkride.config.json')).targets.scripts.checks).toEqual({ lint: 'shellcheck', format: 'shfmt' });
    expect(existsSync(join(dir, 'scripts/.oxlintrc.json'))).toBe(false);
  });

  test('a python target’s --add lint,types names ruff and mypy and scaffolds the blessed ruff.toml and mypy.ini', async () => {
    await put('py/pyproject.toml', '[project]\nname = "x"\n');
    const out = sink();
    await add({ name: 'py', lang: 'python', root: 'py', add: ['lint', 'types'] }, out);
    expect(JSON.parse(await read('checkride.config.json')).targets.py).toEqual({ lang: 'python', root: 'py', checks: { lint: 'ruff', types: 'mypy' } });
    expect(await read('py/ruff.toml')).toContain('[lint]');
    expect(await read('py/mypy.ini')).toContain('[mypy]');
    expect(out.text()).toContain('py/ruff.toml written (--add)');
    expect(out.text()).toContain('py/mypy.ini written (--add)');
  });

  test('a python target’s --add scaffolds nothing for a tool its pyproject.toml configures, which a new file would hide', async () => {
    await put('py/pyproject.toml', '[tool.ruff]\nline-length = 100\n');
    const out = sink();
    await add({ name: 'py', lang: 'python', root: 'py', add: ['lint', 'format', 'test'] }, out);
    expect(existsSync(join(dir, 'py/ruff.toml'))).toBe(false);
    expect(await read('py/pytest.ini')).toContain('[pytest]');
    expect(out.text()).toContain('--add lint (pyproject.toml: [tool.ruff] configures it already)');
    expect(out.text()).toContain('--add format (pyproject.toml: [tool.ruff] configures it already)');
    expect(JSON.parse(await read('checkride.config.json')).targets.py.checks).toEqual({ lint: 'ruff', format: 'ruff-format', test: 'pytest' });
  });

  test('a python target’s --add lint,format writes the one ruff.toml both read, once', async () => {
    await put('py/setup.py');
    const out = sink();
    const result = await add({ name: 'py', lang: 'python', root: 'py', add: ['lint', 'format'], dryRun: true }, out);
    expect(result.changes.filter((line) => line === 'py/ruff.toml written (--add)')).toHaveLength(1);
    expect(existsSync(join(dir, 'py/ruff.toml'))).toBe(false);
  });

  test('a terraform target adopts validate at a root module, and its --add lint names tflint and scaffolds the blessed .tflint.hcl', async () => {
    await put('infra/main.tf', 'terraform {}\n');
    await put('infra/.terraform.lock.hcl', '');
    const out = sink();
    await add({ name: 'infra', lang: 'terraform', root: 'infra', add: ['lint'] }, out);
    expect(JSON.parse(await read('checkride.config.json')).targets.infra).toEqual({
      lang: 'terraform',
      root: 'infra',
      checks: { types: 'terraform-validate', lint: 'tflint' },
    });
    expect(await read('infra/.tflint.hcl')).toContain('plugin "terraform"');
    expect(out.text()).toContain('infra/.tflint.hcl written (--add)');
  });

  test('a change that breaks the config, a ts target nesting under the converted root, writes nothing', async () => {
    await put('package.json', '{"name":"x"}');
    await put('apps/web/package.json');
    await put('checkride.config.json', '{"checks":{}}');
    await expect(add({ name: 'web', lang: 'ts', root: 'apps/web' })).rejects.toThrow(
      "invalid checkride.config.json: ts target 'web' sits inside 'app' ('apps/web' is under '.'), and two targets of one pack can't nest",
    );
    expect(await read('checkride.config.json')).toBe('{"checks":{}}');
  });

  test('refuses an unknown pack, a slot its pack fills nowhere, and a baseline it can’t follow', async () => {
    await put('scripts/a.sh');
    await expect(add({ lang: 'cobol' })).rejects.toThrow('target add: --lang "cobol" isn\'t a pack (packs: ts, bash, go, rust, python, terraform, odin)');
    await expect(add({ lang: 'repo' })).rejects.toThrow('isn\'t a pack');
    await expect(add({ add: ['types'] })).rejects.toThrow('target add: --add types: bash fills no types slot');
    await expect(add({ add: ['struct'] })).rejects.toThrow('struct is a repo-scope slot; scaffold it with checkride init --add struct');
    await put('checkride.baseline.json', '{not json');
    await expect(add()).rejects.toThrow('checkride.baseline.json can\'t be parsed');
    expect(existsSync(join(dir, 'checkride.config.json'))).toBe(false);
  });

  test('the CLI runs it, and a malformed invocation exits 2', async () => {
    await put('scripts/a.sh');
    const run = (argv: string[]) => runCli(argv, { cwd: dir, stdout: sink().out, stderr: sink().out, env: {} });
    expect(await run(['target'])).toBe(2);
    expect(await run(['target', 'remove', 'scripts'])).toBe(2);
    expect(await run(['target', 'add', 'scripts', '--lang', 'bash'])).toBe(2);
    expect(await run(['target', 'add', '--lang', 'bash', '--root', 'scripts'])).toBe(2);
    expect(await run(['target', 'add', 'doc-snippets', '--lang', 'bash', '--root', 'scripts'])).toBe(2);
    // `.check/suites/` is where named suites write, so no target takes the name.
    expect(await run(['target', 'add', 'suites', '--lang', 'bash', '--root', 'scripts'])).toBe(2);
    expect(existsSync(join(dir, 'checkride.config.json'))).toBe(false);
    // A markerless root that checks nothing becomes no target, so --root-name names nothing.
    expect(await run(['target', 'add', 'scripts', '--lang', 'bash', '--root', 'scripts', '--root-name', 'web'])).toBe(0);
    expect(Object.keys(JSON.parse(await read('checkride.config.json')).targets)).toEqual(['scripts']);
    await rm(join(dir, 'checkride.config.json'));
    await put('package.json', '{"name":"x"}');
    expect(await run(['target', 'add', 'scripts', '--lang', 'bash', '--root', 'scripts', '--root-name', 'web'])).toBe(0);
    expect(Object.keys(JSON.parse(await read('checkride.config.json')).targets)).toEqual(['web', 'scripts']);
  });
});
