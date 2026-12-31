/**
 * Contract: the `.check/summary.json` shape (docs/contract.md §summary.json).
 *
 * Every run's summary must validate against the published schema
 * (`schema/checkride.summary.schema.json`) exactly — `additionalProperties` is
 * false, so adding a field without updating the schema (and the contract doc)
 * fails this build. That is the additive-only discipline made mechanical:
 * fields are added in lockstep with the schema, never renamed, removed, or
 * retyped without a `schema_version` bump.
 *
 * The contract doc's field tables are held to the same schema: each must name
 * exactly the properties of the object it describes, and say "always" for
 * exactly its required ones. A field added to the schema without a row in the
 * doc, or a row left behind for a field the schema dropped, fails here.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Ajv } from 'ajv';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { SCHEMA_VERSION } from '../../src/adapters.js';
import type { Adapter } from '../../src/adapters.js';
import { runCli } from '../../src/cli.js';
import { runChecks } from '../../src/index.js';
import { PACKS } from '../../src/packs/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const schemaPath = join(here, '..', '..', 'schema', 'checkride.summary.schema.json');
const contractPath = join(here, '..', '..', 'docs', 'contract.md');

type ObjectSchema = { properties: Record<string, unknown>; required: string[] };
const schema = JSON.parse(readFileSync(schemaPath, 'utf8')) as ObjectSchema & {
  definitions: Record<'check' | 'run' | 'git' | 'base' | 'target' | 'artifact', ObjectSchema>;
};

const ajv = new Ajv({ allErrors: true });
const validate = ajv.compile(schema);

function sink(): { write: (text: string) => boolean } {
  return { write: () => true };
}

/**
 * The rows of the contract doc's field table that follows `lead`: every
 * backticked name in a row's first cell, with that row's last cell (the
 * presence rule).
 */
function fieldTable(lead: string): { name: string; presence: string }[] {
  const doc = readFileSync(contractPath, 'utf8');
  const at = doc.indexOf(lead);
  expect(at, `no "${lead}" table in docs/contract.md`).toBeGreaterThan(-1);
  const lines = doc.slice(at).split('\n');
  const header = lines.findIndex((l) => l.startsWith('|'));
  const end = lines.findIndex((l, i) => i > header && !l.startsWith('|'));
  // Skip the header row and its `| --- |` separator.
  return lines.slice(header + 2, end === -1 ? undefined : end).flatMap((row) => {
    const cells = row.split('|').slice(1, -1).map((c) => c.trim());
    const presence = cells.at(-1) ?? '';
    return [...(cells[0] ?? '').matchAll(/`([^`]+)`/g)].map((m) => ({ name: m[1] ?? '', presence }));
  });
}

/** A custom check that does nothing for `ms`, on the given wave. */
function sleeper(ms: number, order = 1): Record<string, unknown> {
  return { command: 'node', args: ['-e', `setTimeout(() => {}, ${ms})`], order };
}

/** A custom check that exits with `code`. */
function exits(code: number, order = 1): Record<string, unknown> {
  return { command: 'node', args: ['-e', `process.exit(${code})`], order };
}

/** Run git in `dir` as a fixed identity with signing off, so a commit works on any machine; its trimmed stdout. */
function git(dir: string, ...args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=contract', '-c', 'user.email=contract@example.com', '-c', 'commit.gpgsign=false', ...args],
    { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  ).trim();
}

describe('docs/contract.md lists every summary field', () => {
  const tables = [
    ['top-level', '**Top-level fields.**', schema],
    ['run', '**`run` fields.**', schema.definitions.run],
    ['git', '**`git` fields.**', schema.definitions.git],
    ['git.base', '**`git.base` fields.**', schema.definitions.base],
    ['targets entry', '**`targets` entry fields.**', schema.definitions.target],
    ['artifacts entry', '**`artifacts` entry fields.**', schema.definitions.artifact],
    ['per-check', '**Per-check fields.**', schema.definitions.check],
  ] as const;

  for (const [label, lead, object] of tables) {
    test(`the ${label} table names exactly the schema's properties`, () => {
      const documented = fieldTable(lead).map((f) => f.name);
      expect(documented.toSorted()).toEqual(Object.keys(object.properties).toSorted());
    });

    test(`the ${label} table says "always" for exactly the schema's required fields`, () => {
      const always = fieldTable(lead).filter((f) => f.presence.startsWith('always')).map((f) => f.name);
      expect(always.toSorted()).toEqual(object.required.toSorted());
    });
  }
});

describe('summary.json shape', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-summary-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  /** Run with `env` alone as the environment checkride reads, so an exported `CHECKRIDE_*` can't leak in. */
  async function runAndValidate(argv: string[], env: Record<string, string> = {}): Promise<Record<string, unknown>> {
    await runCli(argv, { cwd: dir, stdout: sink(), stderr: sink(), env });
    const summary = JSON.parse(await readFile(join(dir, env['CHECKRIDE_OUT'] ?? '.check', 'summary.json'), 'utf8')) as Record<string, unknown>;
    const valid = validate(summary);
    expect(validate.errors ?? []).toEqual([]);
    expect(valid).toBe(true);
    return summary;
  }

  test('a green run with executed, skipped, and custom checks validates', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'contract' }));
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({
      checks: {
        probe: { command: 'node', args: ['-e', 'process.exit(0)'] },
      },
    }));
    // The default run here executes `links` (built-in) + `probe`, and records
    // every undetected catalogue slot as skipped — all three entry kinds.
    const summary = await runAndValidate([]);
    expect(summary['schema_version']).toBe(SCHEMA_VERSION);
    expect(summary['checks_run']).toBe(2);
  });

  test('a shared output directory records only the files the run produced, in file order', async () => {
    const probe = { command: process.execPath, args: ['-e', "process.stdout.write('hello');process.exitCode = 1"] };
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ checks: { probe } }));
    const report = await runAndValidate(['--only', 'probe', '--digest'], { CHECKRIDE_OUT: 'reports' });
    expect(report['artifacts']).toEqual([
      { file: 'digest.md', size: expect.any(Number), mtime_ms: expect.any(Number) },
      { file: 'probe.stdout.txt', size: 5, mtime_ms: expect.any(Number) },
    ]);
    const own = await runAndValidate(['--only', 'probe', '--digest']);
    expect(own).not.toHaveProperty('artifacts');
  });

  test('a failing run validates', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'contract' }));
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({
      checks: {
        links: false,
        probe: { command: 'node', args: ['-e', 'process.exit(1)'] },
      },
    }));
    const summary = await runAndValidate([]);
    expect(summary['ok']).toBe(false);
    // Without --digest the summary carries no digest.
    expect(summary).not.toHaveProperty('digest');
  });

  /** Contract: `digest` is present exactly when the run wrote `digest.md`, and holds its text. */
  test('a failing --digest run validates, and its digest is the text of digest.md', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'contract' }));
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({
      checks: {
        links: false,
        probe: { command: 'node', args: ['-e', 'console.log("probe: no"); process.exit(1)'] },
      },
    }));
    const summary = await runAndValidate(['--digest']);
    expect(summary['digest']).toBe(await readFile(join(dir, '.check', 'digest.md'), 'utf8'));
    // The checks come first, so the head of the file still says what ran.
    expect(Object.keys(summary).at(-1)).toBe('digest');
  });

  test('a green --digest run validates, and carries no digest', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'contract' }));
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ checks: { links: false, probe: { command: 'node', args: ['-e', 'process.exit(0)'] } } }));
    expect(await runAndValidate(['--digest'])).not.toHaveProperty('digest');
  });

  /**
   * Contract: `origin` is present exactly when `adapter` isn't null, and
   * `detected_by` exactly when `origin` is `detected` (S21).
   */
  test('each check records why it runs, and a check with no adapter records nothing', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'contract' }));
    await writeFile(join(dir, '.markdownlint-cli2.jsonc'), '{}');
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({
      checks: {
        struct: { command: 'node', args: ['-e', 'process.exit(0)'] },
        probe: { command: 'node', args: ['-e', 'process.exit(0)'] },
      },
    }));
    // Every slot but these sits out unresolved; docs is detected and left out by
    // --skip, so it never needs its tool installed.
    const summary = await runAndValidate(['--skip', 'docs']);
    const checks = summary['checks'] as { name: string; adapter: string | null; origin?: string; detected_by?: string }[];
    const byName = new Map(checks.map((c) => [c.name, c]));
    expect(byName.get('struct')).toMatchObject({ origin: 'config' });
    expect(byName.get('probe')).toMatchObject({ origin: 'custom' });
    expect(byName.get('links')).toMatchObject({ origin: 'built-in' });
    expect(byName.get('docs')).toMatchObject({ skipped: true, origin: 'detected', detected_by: '.markdownlint-cli2.jsonc' });
    for (const c of checks) {
      expect(c.origin !== undefined, c.name).toBe(c.adapter !== null);
      expect(c.detected_by !== undefined, c.name).toBe(c.origin === 'detected');
    }
  });

  /**
   * Contract: a tool a pin declares is detected by that pin, named as
   * `<file>: <key>`, and a bash target with no files skips its checks with
   * `no files matched` (R11.2, F10), spawning nothing.
   */
  test('a pin detects a bash tool, and a bash target with no files skips with no files matched', async () => {
    await mkdir(join(dir, 'scripts'));
    await writeFile(join(dir, 'scripts', 'notes.txt'), 'not a script\n');
    await writeFile(join(dir, 'mise.toml'), '[tools]\nshellcheck = "0.11.0"\n');
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ targets: { scripts: { lang: 'bash', root: 'scripts' } } }));
    const summary = await runAndValidate(['--only', 'scripts:lint']);
    const checks = summary['checks'] as Record<string, unknown>[];
    expect(checks.find((c) => c['name'] === 'scripts:lint')).toMatchObject({
      adapter: 'shellcheck',
      pack: 'bash',
      origin: 'detected',
      detected_by: 'mise.toml: shellcheck',
      skipped: true,
      reason: 'no files matched',
      exit_code: null,
    });
  });

  /**
   * Contract: `output_file` names a `.jsonl` file when a check declares one and
   * prints JSON lines, byte for byte, and a check that declares no
   * `outputFile` keeps the same stream as `<name>.stdout.txt` (R11.1, D45).
   */
  test('a declared .jsonl file takes JSON lines, and a check that declares none keeps them as text', async () => {
    const lines = ['console.log(JSON.stringify({ Action: "start" }))', 'console.log(JSON.stringify({ Action: "pass" }))'].join(';');
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'contract' }));
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({
      checks: {
        links: false,
        events: { command: 'node', args: ['-e', lines], outputFile: 'events.jsonl' },
        plain: { command: 'node', args: ['-e', lines] },
      },
    }));
    const summary = await runAndValidate([]);
    const byName = new Map((summary['checks'] as { name: string }[]).map((c) => [c.name, c]));
    const stream = '{"Action":"start"}\n{"Action":"pass"}\n';
    expect(byName.get('events')).toMatchObject({ ok: true, output_file: 'events.jsonl' });
    expect(await readFile(join(dir, '.check', 'events.jsonl'), 'utf8')).toBe(stream);
    expect(byName.get('plain')).toMatchObject({ ok: true, output_file: null });
    expect(await readFile(join(dir, '.check', 'plain.stdout.txt'), 'utf8')).toBe(stream);
  });

  /**
   * Contract: a Go check narrowed under `--changed` records `narrowed` as
   * `{ units, total }`, and the summary still validates (R10.4).
   */
  test('a narrowed Go check records the patterns it ran and the workspace module count', async () => {
    git(dir, 'init', '-q', '-b', 'main');
    await mkdir(join(dir, 'ws', 'a'), { recursive: true });
    await mkdir(join(dir, 'ws', 'b'), { recursive: true });
    await writeFile(join(dir, 'ws', 'go.work'), 'go 1.24\n\nuse (\n\t./a\n\t./b\n)\n');
    await writeFile(join(dir, 'ws', 'a', 'go.mod'), 'module example.com/a\n\ngo 1.24\n');
    await writeFile(join(dir, 'ws', 'b', 'go.mod'), 'module example.com/b\n\ngo 1.24\n');
    await writeFile(join(dir, '.gitignore'), '.check/\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'base');
    await writeFile(join(dir, 'ws', 'b', 'b.go'), 'package b\n');
    await runChecks({
      cwd: dir, config: { targets: { ws: { lang: 'go', root: 'ws', checks: { test: 'go-test' } } } }, changed: true,
      base: { ref: 'main', from: '--base' }, only: ['ws:test'], json: true, stdout: sink(), stderr: sink(),
      runner: () => Promise.resolve({ ok: true, exit_code: 0, stdout: '', stderr: '' }),
    });
    const summary = JSON.parse(await readFile(join(dir, '.check', 'summary.json'), 'utf8')) as { checks: { name: string }[] };
    const valid = validate(summary);
    expect(validate.errors ?? []).toEqual([]);
    expect(valid).toBe(true);
    expect(summary.checks.find((c) => c.name === 'ws:test')).toMatchObject({ narrowed: { units: ['./b/...'], total: 2 } });
  });

  /**
   * Contract: an adapter that declares `failOnOutput` fails on stdout behind
   * a clean exit, keeping `exit_code: 0` and recording `reason` (R8.3).
   */
  test('a failOnOutput adapter that exits 0 with stdout records ok false, exit_code 0 and a reason', async () => {
    const gofmt: Adapter = {
      name: 'gofmt', slot: 'format', description: 'Go formatting', detect: [], command: 'gofmt', args: ['-l', '.'],
      outputFile: null, failOnOutput: true, devDeps: {},
    };
    await runChecks({
      cwd: dir, slots: [{ name: 'format' }], adapters: [gofmt], json: true, stdout: sink(), stderr: sink(),
      runner: () => Promise.resolve({ ok: true, exit_code: 0, stdout: 'main.go\n', stderr: '' }),
    });
    const summary = JSON.parse(await readFile(join(dir, '.check', 'summary.json'), 'utf8')) as { checks: unknown[] };
    const valid = validate(summary);
    expect(validate.errors ?? []).toEqual([]);
    expect(valid).toBe(true);
    expect(summary.checks[0]).toMatchObject({
      name: 'format', ok: false, reason: 'gofmt exited 0 but reported findings on stdout', exit_code: 0, output_file: null,
    });
  });

  /**
   * Contract: clippy's report is its verdict under `-W warnings`, so a lint
   * fails it behind a clean exit, as printing fails a `failOnOutput` adapter,
   * and a run that printed no report can't pass.
   */
  test('a clippy run that exits 0 with a lint, or with no report, records ok false, exit_code 0 and a reason', async () => {
    const clippy: Adapter = {
      name: 'clippy', slot: 'lint', description: 'Rust lints', detect: [], command: 'cargo', args: ['clippy', '--message-format=json', '--', '-W', 'warnings'],
      outputFile: 'lint.jsonl', devDeps: {},
    };
    const finished = '{"reason":"build-finished","success":true}\n';
    const lint = JSON.stringify({ reason: 'compiler-message', message: { level: 'warning', message: 'unused variable: `x`', code: { code: 'unused_variables' }, spans: [] } });
    const run = async (stdout: string): Promise<unknown> => {
      await runChecks({
        cwd: dir, slots: [{ name: 'lint' }], adapters: [clippy], json: true, stdout: sink(), stderr: sink(),
        runner: () => Promise.resolve({ ok: true, exit_code: 0, stdout, stderr: '' }),
      });
      const summary = JSON.parse(await readFile(join(dir, '.check', 'summary.json'), 'utf8')) as { checks: unknown[] };
      const valid = validate(summary);
      expect(validate.errors ?? []).toEqual([]);
      expect(valid).toBe(true);
      return summary.checks[0];
    };
    expect(await run(`${lint}\n${finished}`)).toMatchObject({ ok: false, exit_code: 0, reason: 'clippy exited 0 but reported findings on stdout', output_file: 'lint.jsonl' });
    expect(await run('')).toMatchObject({ ok: false, exit_code: 0, reason: 'clippy exited 0 but printed no report checkride can read' });
    const clean = await run(finished);
    expect(clean).toMatchObject({ ok: true, exit_code: 0 });
    expect(clean).not.toHaveProperty('reason');
  });

  /**
   * Contract: a check refused before it spawns, failed with exit 1, records
   * why as `reason`, the one-line form of what its stderr holds. A `prose`
   * entry whose `exemplars` directory is missing is refused with no tool
   * installed.
   */
  test('a check refused before it spawns records ok false, exit_code 1 and the refusal as its reason', async () => {
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ checks: { prose: { use: 'vale', exemplars: 'docs/voice' } } }));
    const summary = await runAndValidate(['--only', 'prose']);
    expect((summary['checks'] as unknown[])[0]).toMatchObject({
      name: 'prose', ok: false, exit_code: 1, output_file: null,
      reason: 'the `prose` slot names `docs/voice` as its voice exemplars, and that path does not exist',
    });
  });

  /**
   * Contract: `argv` is present exactly when the check spawned its own tool,
   * as spawned, and absent on built-ins and on every skipped entry, a custom
   * check that skipped itself included (R8.2).
   */
  test('a check that spawned its tool records its argv, and built-ins and skipped checks record none', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'contract' }));
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({
      checks: {
        probe: { command: 'node', args: ['-e', 'process.exit(0)', 'two words'] },
        licenses: { command: 'node', args: ['-e', 'process.exit(77)'], skipExitCode: 77 },
      },
    }));
    const summary = await runAndValidate([]);
    const checks = summary['checks'] as { name: string; skipped?: boolean; argv?: string[] }[];
    const byName = new Map(checks.map((c) => [c.name, c]));
    expect(byName.get('probe')?.argv).toEqual(['node', '-e', 'process.exit(0)', 'two words']);
    expect(byName.get('links')).not.toHaveProperty('argv');
    expect(byName.get('licenses')).toMatchObject({ skipped: true });
    for (const c of checks.filter((check) => check.skipped === true)) expect(c, c.name).not.toHaveProperty('argv');
  });

  test('argv is the spawned form, after package-manager translation', async () => {
    // The build adapter's canonical `pnpm run build` spawns as `npm run build`
    // in a repo whose lockfile says npm.
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'contract', scripts: { build: 'node -e ""' } }));
    await writeFile(join(dir, 'package-lock.json'), '{}');
    const summary = await runAndValidate(['--only', 'build']);
    const build = (summary['checks'] as { name: string; argv?: string[] }[]).find((c) => c.name === 'build');
    expect(build).toMatchObject({ ok: true, argv: ['npm', 'run', 'build'] });
  }, 30_000);

  /**
   * Contract: a check of a pack that names a toolchain records the release
   * its tool ran on as `toolchain_version`, and a check held back for a
   * toolchain on another minor line carries the record with it as
   * `baseline_captured_with`. Both validate against the published schema.
   */
  test("a go check's toolchain release, and a baseline record that names one, validate", async () => {
    await writeFile(join(dir, 'go.mod'), 'module example.com/m\n\ngo 1.25\n');
    await writeFile(join(dir, '.golangci.yml'), 'version: "2"\n');
    const issues = JSON.stringify({ Issues: [{ FromLinter: 'unused', Text: 'var a is unused', Pos: { Filename: 'm.go', Line: 3 } }] });
    await runChecks({
      cwd: dir, config: null, json: true, stdout: sink(), stderr: sink(),
      baseline: { schema_version: 1, slots: { lint: ['m.go:unused:var a is unused'] }, captured_with: { lint: { pin_source: 'path', toolchain_version: '1.25.3' } } },
      runner: (r) => Promise.resolve(r.slot === 'lint'
        ? { ok: false, exit_code: 1, stdout: issues, stderr: '', argv: ['golangci-lint', 'run'], pin_source: 'path', toolchain_version: '1.26.1' }
        : { ok: true, exit_code: 0, stdout: '', stderr: '' }),
    });
    const summary = JSON.parse(await readFile(join(dir, '.check', 'summary.json'), 'utf8')) as Record<string, unknown>;
    expect(validate(summary), JSON.stringify(validate.errors)).toBe(true);
    const lint = (summary['checks'] as Record<string, unknown>[]).find((c) => c['name'] === 'lint');
    expect(lint).toMatchObject({ ok: true, pin_source: 'path', toolchain_version: '1.26.1', baseline_captured_with: { pin_source: 'path', toolchain_version: '1.25.3' } });
  });

  /**
   * Contract: `pin_source` names the pin source a spawned tool resolved
   * through, and `tool_version` its version when a file read finds one. A
   * command spawned as written, a built-in and a skipped check have neither
   * (R8.2, R6.3).
   */
  test('a tool that resolved through a pin source records it, with the version its install names', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'contract', scripts: { noop: 'node -e ""' } }));
    await writeFile(join(dir, 'package-lock.json'), '{}');
    await mkdir(join(dir, 'node_modules', '.bin'), { recursive: true });
    await mkdir(join(dir, 'node_modules', 'typescript'), { recursive: true });
    await writeFile(join(dir, 'node_modules', '.bin', 'tsc'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    await writeFile(join(dir, 'node_modules', 'typescript', 'package.json'), JSON.stringify({ name: 'typescript', version: '5.0.0-contract' }));
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({
      checks: {
        compile: { command: 'pnpm', args: ['exec', 'tsc', '--noEmit'] },
        script: { command: 'pnpm', args: ['run', 'noop'] },
        probe: exits(0),
      },
    }));
    const summary = await runAndValidate([]);
    const byName = new Map((summary['checks'] as Record<string, unknown>[]).map((c) => [c['name'], c]));
    expect(byName.get('compile')).toMatchObject({
      ok: true,
      argv: ['npx', '--no-install', 'tsc', '--noEmit'],
      pin_source: 'js-lockfile',
      tool_version: '5.0.0-contract',
    });
    expect(byName.get('script')).toMatchObject({ ok: true, argv: ['npm', 'run', 'noop'], pin_source: 'js-lockfile' });
    expect(byName.get('script')).not.toHaveProperty('tool_version');
    expect(byName.get('probe')).toHaveProperty('argv');
    for (const name of ['probe', 'links']) {
      expect(byName.get(name), name).not.toHaveProperty('pin_source');
      expect(byName.get(name), name).not.toHaveProperty('tool_version');
    }
    for (const c of byName.values()) {
      if (c['skipped'] === true) expect(c, String(c['name'])).not.toHaveProperty('pin_source');
    }
  }, 30_000);

  /**
   * Contract: a multi-target run lists its targets in config order, and every
   * check carries its `slot` and `pack`; a target's check is `<target>:<slot>`
   * with its `target`, and its `cwd` when its root isn't the repo's. A check of
   * the repo as a whole runs from the root, so it has neither (R8.1, R8.2).
   */
  test('a multi-target run records its targets, and each check its target, slot, pack and cwd', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'contract' }));
    for (const root of ['apps/web', 'apps/api']) await mkdir(join(dir, root), { recursive: true });
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({
      targets: { web: { lang: 'ts', root: 'apps/web' }, api: { lang: 'ts', root: './apps/api/' } },
      packs: { ts: { checks: { probe: exits(0) } } },
      checks: { licenses: exits(0) },
    }));
    const summary = await runAndValidate([]);
    expect(summary['targets']).toEqual([{ name: 'web', pack: 'ts', root: 'apps/web' }, { name: 'api', pack: 'ts', root: 'apps/api' }]);
    const checks = summary['checks'] as Record<string, unknown>[];
    const byName = new Map(checks.map((c) => [c['name'], c]));
    expect(byName.get('web:probe')).toMatchObject({ target: 'web', slot: 'probe', pack: 'ts', cwd: 'apps/web', ok: true });
    expect(byName.get('api:types')).toMatchObject({ target: 'api', slot: 'types', pack: 'ts', cwd: 'apps/api', skipped: true });
    for (const name of ['links', 'licenses']) {
      expect(byName.get(name)).toMatchObject({ slot: name, pack: 'repo' });
      expect(byName.get(name)).not.toHaveProperty('target');
      expect(byName.get(name)).not.toHaveProperty('cwd');
    }
    // A row a narrowed run keeps out still says whose it is.
    const narrowed = await runAndValidate(['--only', 'web']);
    expect((narrowed['checks'] as Record<string, unknown>[]).find((c) => c['name'] === 'api:probe')).toMatchObject({
      target: 'api',
      slot: 'probe',
      skipped: true,
      reason: 'not in --only',
    });
  });

  test('a target rooted at the repo root records no cwd, and a run without targets records none of the four', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'contract' }));
    const config = join(dir, 'checkride.config.json');
    await writeFile(config, JSON.stringify({ targets: { app: { lang: 'ts', root: '.', checks: { probe: exits(0) } } } }));
    const probe = (await runAndValidate([]))['checks'] as Record<string, unknown>[];
    expect(probe.find((c) => c['name'] === 'app:probe')).toMatchObject({ target: 'app', slot: 'probe', pack: 'ts' });
    expect(probe.find((c) => c['name'] === 'app:probe')).not.toHaveProperty('cwd');

    await writeFile(config, JSON.stringify({ checks: { probe: exits(0) } }));
    const implicit = await runAndValidate([]);
    expect(implicit).not.toHaveProperty('targets');
    for (const c of implicit['checks'] as Record<string, unknown>[]) {
      for (const field of ['target', 'slot', 'pack', 'cwd']) expect(c, `${String(c['name'])}.${field}`).not.toHaveProperty(field);
    }
  });

  /**
   * Contract: a run without targets at a root that marks a pack other than ts
   * names each check by its slot alone, records no target, slot or cwd, and
   * records on every check the pack that fills it (R2.1, R8.2, D66).
   */
  test('a run without targets at a Go module root records each check by its bare name, with its pack', async () => {
    await writeFile(join(dir, 'go.mod'), 'module example.com/m\n\ngo 1.24\n');
    await runChecks({
      cwd: dir, json: true, stdout: sink(), stderr: sink(),
      runner: () => Promise.resolve({ ok: true, exit_code: 0, stdout: '', stderr: '' }),
    });
    const summary = JSON.parse(await readFile(join(dir, '.check', 'summary.json'), 'utf8')) as Record<string, unknown>;
    const valid = validate(summary);
    expect(validate.errors ?? []).toEqual([]);
    expect(valid).toBe(true);
    expect(summary).not.toHaveProperty('targets');
    const checks = summary['checks'] as Record<string, unknown>[];
    expect(checks.find((c) => c['name'] === 'types')).toMatchObject({ pack: 'go', adapter: 'go-build' });
    expect(checks.find((c) => c['name'] === 'links')).toMatchObject({ pack: 'repo' });
    for (const c of checks) {
      expect(c, String(c['name'])).toHaveProperty('pack');
      for (const field of ['target', 'slot', 'cwd']) expect(c, `${String(c['name'])}.${field}`).not.toHaveProperty(field);
    }
  });

  test('a vacuous (zero-run) summary validates and says so', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'contract' }));
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ checks: { links: false } }));
    const summary = await runAndValidate([]);
    expect(summary).toMatchObject({ ok: true, checks_run: 0 });
  });

  /**
   * Contract: `run` records each selection flag the run was given and nothing
   * for one it wasn't, with `partial` true when one narrowed the run (R8.1).
   * The orchestrator suite holds `partial` equal to the ratchet's own test.
   */
  test.each([
    { argv: [], run: { partial: false } },
    { argv: ['--only', 'probe'], run: { partial: true, only: ['probe'] } },
    { argv: ['--skip', 'links'], run: { partial: true, skip: ['links'] } },
    { argv: ['--include', 'format'], run: { partial: false, include: ['format'] } },
    { argv: ['--changed'], run: { partial: true, changed: true } },
  ])('a run given $argv records run as $run, and no git outside a work tree', async ({ argv, run }) => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'contract' }));
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ checks: { probe: exits(0) } }));
    const summary = await runAndValidate(argv);
    expect(summary['run']).toEqual(run);
    expect(summary['git']).toBeUndefined();
  });

  test('run records the config file the flag or the variable named, as an absolute path', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'contract' }));
    await writeFile(join(dir, 'ci.json'), JSON.stringify({ checks: { probe: exits(0) } }));
    const config = join(dir, 'ci.json');
    expect((await runAndValidate(['--config', 'ci.json']))['run']).toEqual({ partial: false, config });
    expect((await runAndValidate([], { CHECKRIDE_CONFIG: 'ci.json' }))['run']).toEqual({ partial: false, config });
  });

  test('a --bail run is partial when it stops at a failure, and whole when nothing fails', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'contract' }));
    const config = join(dir, 'checkride.config.json');
    await writeFile(config, JSON.stringify({ checks: { links: false, first: exits(1, 1), second: exits(0, 2) } }));
    expect((await runAndValidate(['--bail']))['run']).toEqual({ partial: true });
    await writeFile(config, JSON.stringify({ checks: { links: false, first: exits(0, 1), second: exits(0, 2) } }));
    expect((await runAndValidate(['--bail']))['run']).toEqual({ partial: false });
  });

  /** A repo with one commit, `.check/` ignored as `init` writes it; its head sha. */
  async function committedRepo(): Promise<string> {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'contract' }));
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ checks: { links: false, probe: exits(0) } }));
    await writeFile(join(dir, '.gitignore'), '.check/\n');
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '--no-verify', '-m', 'contract');
    return git(dir, 'rev-parse', 'HEAD');
  }

  /** Contract: a run in a git work tree records the commit it read and whether the tree held changes (R8.1). */
  test('a run in a git work tree records its head, and dirty once the tree holds a change', async () => {
    const head = await committedRepo();
    expect((await runAndValidate([]))['git']).toEqual({ head, dirty: false });
    await writeFile(join(dir, 'new.ts'), 'export const x = 1;\n');
    expect((await runAndValidate([]))['git']).toEqual({ head, dirty: true });
  });

  test('under --changed, git records the base the run measured from', async () => {
    const head = await committedRepo();
    const summary = await runAndValidate(['--changed', '--base', 'HEAD']);
    expect(summary['git']).toEqual({ head, dirty: false, base: { ref: 'HEAD', sha: head } });
  });

  test('a bare repository has no work tree, so it records no git, even when --changed resolves a base', async () => {
    await committedRepo();
    git(dir, 'clone', '-q', '--bare', '.', 'bare.git');
    const bare = join(dir, 'bare.git');
    await runCli(['--changed', '--base', 'HEAD'], { cwd: bare, stdout: sink(), stderr: sink(), env: {} });
    const summary = JSON.parse(await readFile(join(bare, '.check', 'summary.json'), 'utf8')) as Record<string, unknown>;
    expect(validate(summary)).toBe(true);
    expect(summary['run']).toEqual({ partial: true, changed: true });
    expect(summary['git']).toBeUndefined();
  });

  test('a repository with no commit yet records no git', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'contract' }));
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ checks: { probe: exits(0) } }));
    git(dir, 'init', '-q', '-b', 'main');
    const summary = await runAndValidate([]);
    expect(summary['run']).toEqual({ partial: false });
    expect(summary['git']).toBeUndefined();
  });

  test('the schema version constant is 1', () => {
    expect(SCHEMA_VERSION).toBe(1);
  });

  /**
   * Contract: `pin_source` takes every source a run can record, and no other:
   * each one a pack's chain names, `override` for a `--pins` copy, and the
   * `nix` the `path` step records for a Nix dev shell's copy. A source added
   * to a chain without the schema, or left in the schema after the last chain
   * drops it, fails here.
   */
  test("pin_source's values are every chain's sources, override and nix", () => {
    const pinSource = schema.definitions.check.properties['pin_source'] as { enum: string[] };
    const recorded = new Set(['override', 'nix', ...Object.values(PACKS).flatMap((p) => p.pins)]);
    expect([...pinSource.enum].toSorted()).toEqual([...recorded].toSorted());
  });

  /**
   * Contract: `total_duration_ms` is the run's **wall-clock** span, not the sum
   * of the per-check durations. Consumers derive the run's start from it
   * (`timestamp - total_duration_ms`) to judge whether a `.check/` artifact
   * belongs to this run — checkride's own readers included, in
   * `src/artifacts/freshness.ts`. Under sum semantics that window opens far too
   * early and stale artifacts read as fresh.
   *
   * ajv can only validate the *shape*, so nothing caught the published schema
   * describing this field as a sum for several releases while the code and
   * docs/contract.md said wall-clock. This pins the semantics: revert to a sum
   * and the description is no longer the only thing that has to change.
   */
  test('total_duration_ms is wall-clock, not the sum of per-check durations', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'contract' }));
    // Three sleepers in one wave. Run concurrently the wall-clock is ~one
    // sleep; summed it is ~three.
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({
      checks: { links: false, a: sleeper(600), b: sleeper(600), c: sleeper(600) },
    }));

    await runCli(['--concurrency', '3'], { cwd: dir, stdout: sink(), stderr: sink() });
    const summary = JSON.parse(await readFile(join(dir, '.check', 'summary.json'), 'utf8')) as {
      total_duration_ms: number;
      checks: { name: string; duration_ms: number; skipped?: boolean }[];
    };

    const ran = summary.checks.filter((c) => c.skipped !== true);
    const summed = ran.reduce((n, c) => n + c.duration_ms, 0);
    expect(ran).toHaveLength(3);
    expect(summed).toBeGreaterThan(1500); // the three really did sleep
    expect(summary.total_duration_ms).toBeLessThan(summed);
  }, 30_000);

  test('total_duration_ms equals the summed durations when execution is sequential', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'contract' }));
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({
      checks: { links: false, a: sleeper(150, 1), b: sleeper(150, 2) },
    }));
    await runCli(['--concurrency', '1'], { cwd: dir, stdout: sink(), stderr: sink() });
    const summary = JSON.parse(await readFile(join(dir, '.check', 'summary.json'), 'utf8')) as {
      total_duration_ms: number;
      checks: { duration_ms: number; skipped?: boolean }[];
    };
    const summed = summary.checks
      .filter((c) => c.skipped !== true)
      .reduce((n, c) => n + c.duration_ms, 0);
    // Equal but for the scheduling overhead between the two waves.
    expect(summary.total_duration_ms).toBeGreaterThanOrEqual(summed);
    expect(summary.total_duration_ms - summed).toBeLessThan(250);
  }, 30_000);
});
