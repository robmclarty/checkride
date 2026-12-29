import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { liftHintBudget } from '../../../test/helpers/hint-budget.js';
import { ADAPTERS, SLOTS } from '../../adapters.js';
import type { Adapter, Order } from '../../adapters.js';
import type { Baseline } from '../../baseline/index.js';
import { resolveChecks } from '../../config.js';
import type { ResolvedCheck } from '../../config.js';
import { detectPackageManager } from '../../launch/index.js';
import type { SpawnedOutcome } from '../../links.js';
import { PACKS } from '../../packs/index.js';
import type { Target } from '../../targets/index.js';
import { resolveRunContext } from '../context.js';
import { executeChecks, waveIndexes } from '../execute.js';
import { fixInvocation } from '../fix.js';
import type { CheckRunner, Out, RunFlags, RunOptions, RunResult, Summary, SummaryCheck } from '../index.js';
import { enableEntry, runChecks, runFix, selectChecks } from '../index.js';
import { formatStatusLine } from '../report.js';
import { longestPreviousCheck } from '../run.js';
import { defaultConcurrency, defaultRunner, missingExemplarsOutcome, runtimeArgs } from '../spawn.js';

/** One `go test -json` event of a test in package `example.com/a`. */
function goTestEvent(action: string, name: string): string {
  return JSON.stringify({ Action: action, Package: 'example.com/a', Test: name });
}

function mkResolved(slot: string, optIn = false): ResolvedCheck {
  return { slot, optIn, adapter: null, skip: null };
}

function fakeAdapter(over: Partial<Adapter> & { name: string; slot: string }): Adapter {
  return { description: over.name, detect: [], command: 'node', args: [], outputFile: null, devDeps: {}, ...over };
}

function sink(): { out: Out; lines: string[] } {
  const lines: string[] = [];
  return { lines, out: { write: (text: string) => { lines.push(text); return true; } } };
}

/**
 * True while `pid` names a live process (signal 0 probes without delivering).
 * An empty pid file reads as 0, which names this process's own group, so the
 * SIGKILL safety net after a probe would take the test runner down with it:
 * a pid that isn't positive fails the test instead.
 */
function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`no pid to probe: read ${pid}`);
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const failLint: CheckRunner = (r) =>
  Promise.resolve({ ok: r.slot !== 'lint', exit_code: r.slot === 'lint' ? 1 : 0, stdout: '', stderr: '' });

const okRunner: CheckRunner = () => Promise.resolve({ ok: true, exit_code: 0, stdout: '', stderr: '' });

/** A runner that reports `types` as a pinned npm tool with its version, and every other check as a tool from PATH. */
const pinned: CheckRunner = (r) => Promise.resolve({
  ok: true, exit_code: 0, stdout: '', stderr: '',
  ...(r.slot === 'types' ? { argv: ['tsc'], pin_source: 'js-lockfile' as const, tool_version: '5.9.3' } : { argv: ['oxlint'], pin_source: 'path' as const }),
});

/** A runner that reports `[<slot>, '--flag']` as the argv it spawned, and exits 77 for `licenses`. */
const argvRunner: CheckRunner = (r) => {
  const exit_code = r.slot === 'licenses' ? 77 : 0;
  return Promise.resolve({ ok: exit_code === 0, exit_code, stdout: '', stderr: '', argv: [r.slot, '--flag'] });
};

/** A runner that writes its own `.check/test.json`, the way vitest/jest do via `--outputFile`. */
const toolWrites: CheckRunner = async (_r, ctx) => {
  await writeFile(join(ctx.cwd, '.check', 'test.json'), JSON.stringify({ fresh: true }));
  return { ok: true, exit_code: 0, stdout: '', stderr: '' };
};

/**
 * A fresh orchestrator module graph per test. `runChecks` clears the interrupt
 * latch on entry, so a latched instance no longer poisons later tests, but each
 * signal test still wants its own registry of live groups — an in-flight check
 * from another test would otherwise be reaped by this one's `killLiveChecks`.
 * Both live in `spawn.ts`; `vi.resetModules()` drops every cached module, so
 * importing the barrel re-evaluates the whole `orchestrator/` graph and the
 * returned `runChecks`/`killLiveChecks` share one new `spawn.ts` instance.
 */
async function freshOrchestrator(): Promise<typeof import('../index.js')> {
  vi.resetModules();
  return import('../index.js');
}

/** Poll until `path` exists (the spawned check has started) or fail loudly. */
async function waitFor(path: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!existsSync(path) && Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- poll loop: the await is the intentional delay between existence checks.
    await new Promise((r) => setTimeout(r, 25));
  }
  expect(existsSync(path)).toBe(true);
}

/** A runner that emits a small JSON payload on stdout (for output-capture tests). */
const jsonRunner: CheckRunner = () =>
  Promise.resolve({ ok: true, exit_code: 0, stdout: JSON.stringify({ analysis: { types: true } }), stderr: '' });

/** {@link jsonRunner} for the `audit` slot, and for every other one a check that prints nothing. */
const auditRunner: CheckRunner = (r, ctx) => (r.slot === 'audit' ? jsonRunner(r, ctx) : okRunner(r, ctx));

/** A runner that emits non-JSON text on stdout (persisted as `<slot>.stdout.txt`). */
const textRunner: CheckRunner = () =>
  Promise.resolve({ ok: true, exit_code: 0, stdout: 'not json output', stderr: '' });

/**
 * A runner whose JSON arrives behind pnpm's dependency-check narration — the
 * shape a direct `node dist/cli.js` sees when no outer pnpm process has run.
 */
const preambleRunner: CheckRunner = () =>
  Promise.resolve({
    ok: true,
    exit_code: 0,
    stdout: `Already up to date\nDone in 210ms using pnpm v11.1.2\n${JSON.stringify({ analysis: { types: true } })}`,
    stderr: '',
  });

const KEY_A = 'a.ts:no-x:bad';
const KEY_B = 'b.ts:no-y:worse';

/** Build an oxlint `--format=json` payload from `[file, code, message]` triples. */
function oxlint(findings: [string, string, string][]): string {
  return JSON.stringify({
    diagnostics: findings.map(([filename, code, message]) => ({ filename, code, message })),
  });
}

/** A lint runner emitting the given findings; it fails when any are present. */
function lintRunner(findings: [string, string, string][]): CheckRunner {
  const stdout = oxlint(findings);
  const ok = findings.length === 0;
  return (r) =>
    Promise.resolve(
      r.slot === 'lint'
        ? { ok, exit_code: ok ? 0 : 1, stdout, stderr: '' }
        : { ok: true, exit_code: 0, stdout: '', stderr: '' },
    );
}

/**
 * A runner that records `start:<slot>` / `end:<slot>` in call order and tracks
 * the peak number of checks in flight at once — the seam the scheduler tests
 * observe. Each check yields on a real timer between start and end so genuine
 * siblings overlap; slots named in `fail` resolve non-ok (for `--bail`).
 */
function schedulingRunner(opts: { delayMs?: number; fail?: string[] } = {}): {
  runner: CheckRunner;
  events: string[];
  maxInFlight: () => number;
} {
  const delayMs = opts.delayMs ?? 10;
  const fail = new Set(opts.fail ?? []);
  const events: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const runner: CheckRunner = async (r) => {
    events.push(`start:${r.slot}`);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((res) => setTimeout(res, delayMs));
    inFlight -= 1;
    events.push(`end:${r.slot}`);
    const ok = !fail.has(r.slot);
    return { ok, exit_code: ok ? 0 : 1, stdout: '', stderr: '' };
  };
  return { runner, events, maxInFlight: () => maxInFlight };
}

/**
 * A runner under which each check finishes only once the check after it in
 * `names` has, recording completion order. Completion then runs exactly in
 * reverse whatever the machine's load, where timers spaced a few
 * milliseconds apart could swap; it needs every check in flight at once.
 */
function reversedRunner(names: readonly string[]): { runner: CheckRunner; endOrder: string[] } {
  const endOrder: string[] = [];
  const finished = new Map(names.map((name) => [name, Promise.withResolvers<void>()]));
  const runner: CheckRunner = async (r) => {
    const next = names[names.indexOf(r.slot) + 1];
    if (next !== undefined) await finished.get(next)?.promise;
    endOrder.push(r.slot);
    finished.get(r.slot)?.resolve();
    return { ok: true, exit_code: 0, stdout: '', stderr: '' };
  };
  return { runner, endOrder };
}

/**
 * The fake spawner the lock tests observe: each check holds for its mapped
 * time (10ms when unmapped) and records its interval as `start:<name>` and
 * `end:<name>` events, in the order they happened, where `<name>` is
 * `<target>:<slot>` for a target's check.
 */
function intervalRunner(holdMs: Record<string, number> = {}): { runner: CheckRunner; events: string[] } {
  const events: string[] = [];
  const runner: CheckRunner = async (r) => {
    const name = r.target === undefined ? r.slot : `${r.target}:${r.slot}`;
    events.push(`start:${name}`);
    await new Promise((res) => setTimeout(res, holdMs[name] ?? 10));
    events.push(`end:${name}`);
    return { ok: true, exit_code: 0, stdout: '', stderr: '' };
  };
  return { runner, events };
}

/** True when an {@link intervalRunner}'s events show checks `a` and `b` in flight at once. */
function overlapped(events: readonly string[], a: string, b: string): boolean {
  const at = (event: string): number => {
    const i = events.indexOf(event);
    expect(i, `${event} was recorded`).toBeGreaterThan(-1);
    return i;
  };
  return at(`start:${a}`) < at(`end:${b}`) && at(`start:${b}`) < at(`end:${a}`);
}

/** `target`'s check filled by `adapter`, as multi-target resolution makes one. */
function targetCheck(target: Target, adapter: Adapter): ResolvedCheck {
  return { slot: adapter.slot, optIn: false, adapter, skip: null, target: target.name, root: target.root, pack: target.pack };
}

describe('longestPreviousCheck', () => {
  const lint = { ...mkResolved('lint'), adapter: fakeAdapter({ name: 'oxlint', slot: 'lint' }) };

  test('only matching checks that ran last time and are in scope now set the scale', () => {
    const selected = [{ ...lint, target: 'web' }, { ...lint, target: 'api', skip: 'no changes' }, lint];
    expect(longestPreviousCheck(selected, [
      { name: 'web:lint', duration_ms: 1400 },
      { name: 'lint', duration_ms: 600 },
      { name: 'api:lint', duration_ms: 6000 },
      { name: 'other:lint', duration_ms: 9000 },
      { name: 'test', duration_ms: 30_000 },
    ])).toBe(1400);
  });

  test('no history, skipped checks and invalid durations leave the initial scale unset', () => {
    expect(longestPreviousCheck([lint], [])).toBe(0);
    expect(longestPreviousCheck([lint], [{ name: 'lint', skipped: true, duration_ms: 6000 }])).toBe(0);
    for (const ms of [-1, 0, 1.25, Number.MAX_SAFE_INTEGER + 1, Infinity]) {
      expect(longestPreviousCheck([lint], [{ name: 'lint', duration_ms: ms }])).toBe(0);
    }
  });
});

describe('selectChecks', () => {
  const resolved = [mkResolved('types'), mkResolved('lint'), mkResolved('mutation', true)];

  test('default run excludes opt-in slots', () => {
    expect(selectChecks(resolved, {}).map((r) => r.slot)).toEqual(['types', 'lint']);
  });

  test('--all includes opt-in slots', () => {
    expect(selectChecks(resolved, { all: true }).map((r) => r.slot)).toContain('mutation');
  });

  test('--include adds a specific opt-in slot', () => {
    expect(selectChecks(resolved, { include: ['mutation'] }).map((r) => r.slot)).toContain('mutation');
  });

  test('an explicitly-configured opt-in slot runs without --include (naming opts in)', () => {
    const withFormat = [...resolved, { slot: 'format', optIn: true, adapter: null, skip: null, explicit: true }];
    expect(selectChecks(withFormat, {}).map((r) => r.slot)).toContain('format');
    // ...but an opt-in slot that was only detected (not named) still stays out.
    expect(selectChecks(resolved, {}).map((r) => r.slot)).not.toContain('mutation');
  });

  test('optIn:true keeps a named slot out of the default run but reachable by --all/--include', () => {
    // `explicit: false` is what config `optIn: true` resolves to: named, but not auto-included.
    const withAttw = [...resolved, { slot: 'attw', optIn: true, adapter: null, skip: null, explicit: false }];
    expect(selectChecks(withAttw, {}).map((r) => r.slot)).not.toContain('attw');
    expect(selectChecks(withAttw, { all: true }).map((r) => r.slot)).toContain('attw');
    expect(selectChecks(withAttw, { include: ['attw'] }).map((r) => r.slot)).toContain('attw');
  });

  test('--only restricts to the named slots', () => {
    expect(selectChecks(resolved, { only: ['lint'] }).map((r) => r.slot)).toEqual(['lint']);
  });

  test('--skip removes a slot entirely', () => {
    expect(selectChecks(resolved, { skip: ['lint'] }).map((r) => r.slot)).toEqual(['types']);
  });
});

describe('library-publishing slots (publint, attw)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-pub-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  test('publint and attw stay out of the default run, opted in by --include/--all', () => {
    const resolved = resolveChecks({ slots: SLOTS, adapters: ADAPTERS, config: null, cwd: dir });
    const slotsFor = (flags: RunFlags): string[] => selectChecks(resolved, flags).map((r) => r.slot);
    expect(slotsFor({})).not.toContain('publint');
    expect(slotsFor({})).not.toContain('attw');
    expect(slotsFor({ include: ['publint', 'attw'] })).toEqual(expect.arrayContaining(['publint', 'attw']));
    expect(slotsFor({ all: true })).toEqual(expect.arrayContaining(['publint', 'attw']));
  });

  test('captures the attw slot JSON output to .check/attw.json', async () => {
    const attw = ADAPTERS.find((a) => a.name === 'attw');
    if (!attw) throw new Error('attw adapter missing from registry');
    const result = await runChecks({
      // Name attw in config so it resolves without the tool's dep on disk
      // (naming bypasses the detectDeps gate — an explicit ask to run it).
      cwd: dir, slots: [{ name: 'attw', optIn: true }], adapters: [attw], config: { checks: { attw: { use: 'attw' } } },
      include: ['attw'], runner: jsonRunner, json: true, stdout: sink().out, stderr: sink().out,
    });
    expect(result.summary.checks.find((c) => c.name === 'attw')).toMatchObject({ ok: true, output_file: 'attw.json' });
    expect(JSON.parse(await readFile(join(dir, '.check', 'attw.json'), 'utf8'))).toMatchObject({
      analysis: { types: true },
    });
  });

  /** Run the attw slot with a given runner; it is the simplest JSON-declaring slot. */
  async function runAttw(runner: CheckRunner) {
    const attw = ADAPTERS.find((a) => a.name === 'attw');
    if (!attw) throw new Error('attw adapter missing from registry');
    return runChecks({
      cwd: dir, slots: [{ name: 'attw', optIn: true }], adapters: [attw], config: { checks: { attw: { use: 'attw' } } },
      include: ['attw'], runner, json: true, stdout: sink().out, stderr: sink().out,
    });
  }

  test('output_file is null when the declared JSON file was never written', async () => {
    const result = await runAttw(textRunner);
    // The adapter *declares* attw.json; this run emitted text, so nothing wrote
    // it. Naming it anyway sends every consumer to an ENOENT.
    expect(result.summary.checks.find((c) => c.name === 'attw')?.output_file).toBeNull();
    await expect(readFile(join(dir, '.check', 'attw.json'), 'utf8')).rejects.toThrow();
    expect(await readFile(join(dir, '.check', 'attw.stdout.txt'), 'utf8')).toBe('not json output');
  });

  test('a launcher preamble does not cost the slot its JSON artifact', async () => {
    const result = await runAttw(preambleRunner);
    expect(result.summary.checks.find((c) => c.name === 'attw')).toMatchObject({ ok: true, output_file: 'attw.json' });
    // The artifact must parse on its own — the preamble is not the tool's bytes.
    const written = await readFile(join(dir, '.check', 'attw.json'), 'utf8');
    expect(written.startsWith('Already up to date')).toBe(false);
    expect(JSON.parse(written)).toMatchObject({ analysis: { types: true } });
  });
});

describe('runtimeArgs', () => {
  const withChanged = fakeAdapter({ name: 'vitest', slot: 'test', args: ['run'], changedArgs: ['--changed', 'main'] });
  const withBase = fakeAdapter({ name: 'vitest', slot: 'test', args: ['run'], changedArgs: ['--changed', '{base}', '--since={base}'] });
  const noChanged = fakeAdapter({ name: 'tsc', slot: 'types', args: ['--build'] });

  test('appends changedArgs under --changed', () => {
    expect(runtimeArgs(withChanged, 'origin/main')).toEqual(['run', '--changed', 'main']);
  });
  test('expands {base} in every changedArg, inside one too', () => {
    expect(runtimeArgs(withBase, 'origin/develop')).toEqual(['run', '--changed', 'origin/develop', '--since=origin/develop']);
  });
  test('leaves args untouched without --changed', () => {
    expect(runtimeArgs(withChanged, null)).toEqual(['run']);
    expect(runtimeArgs(withBase, null)).toEqual(['run']);
  });
  test('adapters with no changedArgs are unaffected', () => {
    expect(runtimeArgs(noChanged, 'origin/main')).toEqual(['--build']);
  });
  test('the vitest and jest rows say {base} where 0.13 said origin/main', () => {
    expect(ADAPTERS.find((a) => a.name === 'vitest')?.changedArgs).toEqual(['--changed', '{base}']);
    expect(ADAPTERS.find((a) => a.name === 'jest')?.changedArgs).toEqual(['--changedSince', '{base}']);
  });
  test('expands {out} to .check in args and changedArgs, on --changed or off it', () => {
    const withOut = fakeAdapter({ name: 'vitest', slot: 'test', args: ['run', '--outputFile={out}/test.json'], changedArgs: ['--cache={out}/{base}'] });
    expect(runtimeArgs(withOut, null)).toEqual(['run', '--outputFile=.check/test.json']);
    expect(runtimeArgs(withOut, 'main')).toEqual(['run', '--outputFile=.check/test.json', '--cache=.check/main']);
  });
  test('expands {out} to the directory a run passes, which a run given --out makes absolute', () => {
    const withOut = fakeAdapter({ name: 'vitest', slot: 'test', args: ['run', '--outputFile={out}/test.json'] });
    expect(runtimeArgs(withOut, null, '/tmp/agent-out')).toEqual(['run', '--outputFile=/tmp/agent-out/test.json']);
  });
  test('the vitest and jest rows write their report through {out}', () => {
    for (const name of ['vitest', 'jest']) {
      const adapter = ADAPTERS.find((a) => a.name === name);
      expect(adapter?.args).toContain('--outputFile={out}/test.json');
      if (adapter) expect(runtimeArgs(adapter, null)).toContain('--outputFile=.check/test.json');
    }
  });
});

describe('runChecks (injected runner)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-orc-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const slots = [{ name: 'types' }, { name: 'lint' }];
  const adapters = [fakeAdapter({ name: 'tsc', slot: 'types' }), fakeAdapter({ name: 'oxlint', slot: 'lint' })];

  test('reports per-check results and overall failure', async () => {
    const std = sink();
    const result = await runChecks({
      cwd: dir, slots, adapters, config: null, runner: failLint, json: true,
      stdout: std.out, stderr: sink().out,
    });
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.summary.schema_version).toBe(1);
    expect(result.summary.checks.map((c) => c.name)).toEqual(['types', 'lint']);
    const lint = result.summary.checks.find((c) => c.name === 'lint');
    expect(lint).toMatchObject({ ok: false, exit_code: 1, adapter: 'oxlint' });
    const written = JSON.parse(await readFile(join(dir, '.check', 'summary.json'), 'utf8')) as Summary;
    expect(written.checks).toHaveLength(2);
  });

  test('a red check whose output names a missing piece of its setup prints what to do beneath its status line', async () => {
    const stderr = 'Failed to find tsgolint executable. You may need to add the `oxlint-tsgolint` package to your project?\n';
    const runner: CheckRunner = (r) =>
      Promise.resolve(r.slot === 'lint' ? { ok: false, exit_code: 1, stdout: '', stderr } : { ok: true, exit_code: 0, stdout: '', stderr: '' });
    const human = sink();
    await runChecks({ cwd: dir, slots, adapters, config: null, runner, stdout: sink().out, stderr: human.out });
    expect(human.lines.join('')).toContain("oxlint's type-aware rules need the oxlint-tsgolint package: install it, or turn type-aware linting off");
    const json = { stdout: sink(), stderr: sink() };
    await runChecks({ cwd: dir, slots, adapters, config: null, runner, json: true, stdout: json.stdout.out, stderr: json.stderr.out });
    expect([...json.stdout.lines, ...json.stderr.lines].join('')).not.toContain('oxlint-tsgolint package: install it');
  });

  test("a runner's argv rides into the entry as given, and a check that skipped itself records none", async () => {
    const config = { checks: { licenses: { command: 'node', skipExitCode: 77 } } };
    const result = await runChecks({
      cwd: dir, slots, adapters, config, runner: argvRunner, json: true, stdout: sink().out, stderr: sink().out,
    });
    const byName = new Map(result.summary.checks.map((c) => [c.name, c]));
    expect(byName.get('types')?.argv).toEqual(['types', '--flag']);
    expect(byName.get('lint')?.argv).toEqual(['lint', '--flag']);
    expect(byName.get('licenses')).toMatchObject({ skipped: true });
    expect(byName.get('licenses')).not.toHaveProperty('argv');
    // A runner that reports no argv leaves every entry without one.
    const plain = await runChecks({
      cwd: dir, slots, adapters, config: null, runner: okRunner, json: true, stdout: sink().out, stderr: sink().out,
    });
    for (const c of plain.summary.checks) expect(c, c.name).not.toHaveProperty('argv');
  });

  test("a runner's pin_source and tool_version ride into the entry beside its argv", async () => {
    const result = await runChecks({ cwd: dir, slots, adapters, config: null, runner: pinned, json: true, stdout: sink().out, stderr: sink().out });
    const byName = new Map(result.summary.checks.map((c) => [c.name, c]));
    expect(byName.get('types')).toMatchObject({ argv: ['tsc'], pin_source: 'js-lockfile', tool_version: '5.9.3' });
    expect(byName.get('lint')).toMatchObject({ argv: ['oxlint'], pin_source: 'path' });
    expect(byName.get('lint')).not.toHaveProperty('tool_version');
  });

  test("the runner gets the repo root, the check's pin chain and the config's requirePins", async () => {
    const seen: Parameters<CheckRunner>[1][] = [];
    const capture: CheckRunner = (_r, ctx) => { seen.push(ctx); return Promise.resolve({ ok: true, exit_code: 0, stdout: '', stderr: '' }); };
    await runChecks({ cwd: dir, slots: [{ name: 'lint' }], adapters, config: { requirePins: true }, runner: capture, json: true, stdout: sink().out, stderr: sink().out });
    expect(seen).toMatchObject([{ cwd: dir, repo: dir, pins: ['js-lockfile'], requirePins: true }]);
    seen.length = 0;
    await runChecks({ cwd: dir, slots: [{ name: 'lint' }], adapters, config: null, runner: capture, json: true, stdout: sink().out, stderr: sink().out });
    expect(seen).toMatchObject([{ requirePins: false }]);
  });

  test('--bail stops after the first failure', async () => {
    const failFirst = [{ name: 'lint' }, { name: 'types' }];
    const result = await runChecks({
      cwd: dir, slots: failFirst, adapters, config: null, runner: failLint, bail: true, json: true,
      stdout: sink().out, stderr: sink().out,
    });
    expect(result.summary.checks_run).toBe(1);
    expect(result.summary.checks).toMatchObject([
      { name: 'lint', ok: false },
      { name: 'types', ok: true, skipped: true, reason: 'not reached: --bail stopped at lint', output_file: null },
    ]);
  });

  /**
   * A narrowed run's summary must state its own narrowing: a consumer reading
   * `.check/summary.json` after a gate profile or an `--only` iteration loop
   * has no other way to tell the subset from the whole.
   */
  test('slots deselected by --skip and --only ride the summary as skipped rows', async () => {
    const skipped = await runChecks({
      cwd: dir, slots, adapters, config: null, runner: okRunner, skip: ['types'], json: true,
      stdout: sink().out, stderr: sink().out,
    });
    expect(skipped.summary.checks_run).toBe(1);
    expect(skipped.summary.checks.find((c) => c.name === 'types')).toMatchObject({
      skipped: true, ok: true, reason: 'skipped by --skip',
    });
    const only = await runChecks({
      cwd: dir, slots, adapters, config: null, runner: okRunner, only: ['lint'], json: true,
      stdout: sink().out, stderr: sink().out,
    });
    expect(only.summary.checks_run).toBe(1);
    expect(only.summary.checks.find((c) => c.name === 'types')).toMatchObject({
      skipped: true, reason: 'not in --only',
    });
  });

  test('records a disabled slot as skipped and prints human output', async () => {
    const std = sink();
    const result = await runChecks({
      cwd: dir, slots, adapters, config: { checks: { types: false } }, runner: okRunner, json: false,
      stdout: sink().out, stderr: std.out,
    });
    const types = result.summary.checks.find((c) => c.name === 'types');
    expect(types?.skipped).toBe(true);
    expect(types?.reason).toBe('disabled in checkride.config.json');
    expect(result.ok).toBe(true);
    expect(std.lines.join('')).toContain('all checks passed');
  });

  /**
   * The CLI rejects `--only ,` when it parses, but a programmatic caller can
   * hand `runChecks` an array it computed. `[]` is truthy, so `selectChecks`
   * reads it as "match nothing" — a run that verifies nothing and reports ok.
   */
  test('an empty selection array is a usage error, not a zero-check pass', async () => {
    for (const flag of ['only', 'skip', 'include'] as const) {
      await expect(runChecks({
        cwd: dir, slots, adapters, config: null, runner: okRunner, json: true,
        stdout: sink().out, stderr: sink().out, [flag]: [],
      })).rejects.toThrow(`--${flag}`);
    }
    // Rejected before any side effect: no `.check/` directory was created.
    expect(existsSync(join(dir, '.check'))).toBe(false);
  });

  /** R8.1: `run` names each selection or mode flag given, and leaves out each one that wasn't. */
  test('the summary records each flag the run was given, and nothing for one it wasn’t', async () => {
    const plain = await runChecks({
      cwd: dir, slots, adapters, config: null, runner: okRunner, json: true, stdout: sink().out, stderr: sink().out,
    });
    expect(plain.summary.run).toEqual({ partial: false });

    const configPath = join(dir, 'ci.json');
    const flagged = await runChecks({
      cwd: dir, slots, adapters, config: {}, configPath, runner: okRunner,
      all: true, include: ['lint'], skip: ['types'], changed: true,
      json: true, stdout: sink().out, stderr: sink().out,
    });
    expect(flagged.summary.run).toEqual({
      partial: true, skip: ['types'], include: ['lint'], all: true, changed: true, config: configPath,
    });
  });
});

/** Slots + matching fake adapters from `[name, order]` pairs (order optional). */
function waveFixture(specs: [string, Order?][]): { slots: { name: string; order?: Order }[]; adapters: Adapter[] } {
  const slots = specs.map(([name, order]) => (order === undefined ? { name } : { name, order }));
  const adapters = specs.map(([name]) => fakeAdapter({ name, slot: name }));
  return { slots, adapters };
}

describe('runChecks (wave scheduler)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-wave-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  test('equal-order checks in one wave overlap (intra-group concurrency)', async () => {
    const { slots, adapters } = waveFixture([['a'], ['b']]); // both default 'any' → one wave
    const rec = schedulingRunner();
    await runChecks({
      cwd: dir, slots, adapters, config: null, concurrency: 2, runner: rec.runner, json: true,
      stdout: sink().out, stderr: sink().out,
    });
    expect(rec.maxInFlight()).toBe(2); // both were in flight at once
  });

  test('concurrency: 1 serializes an otherwise-concurrent wave', async () => {
    const { slots, adapters } = waveFixture([['a'], ['b']]);
    const rec = schedulingRunner();
    await runChecks({
      cwd: dir, slots, adapters, config: null, concurrency: 1, runner: rec.runner, json: true,
      stdout: sink().out, stderr: sink().out,
    });
    expect(rec.maxInFlight()).toBe(1);
    expect(rec.events).toEqual(['start:a', 'end:a', 'start:b', 'end:b']);
  });

  test('a barrier sits between distinct numeric values', async () => {
    const { slots, adapters } = waveFixture([['a', 1], ['b', 2]]);
    const rec = schedulingRunner();
    await runChecks({
      cwd: dir, slots, adapters, config: null, concurrency: 4, runner: rec.runner, json: true,
      stdout: sink().out, stderr: sink().out,
    });
    // Even with room to overlap, wave 2 waits for wave 1 to fully drain.
    expect(rec.maxInFlight()).toBe(1);
    expect(rec.events).toEqual(['start:a', 'end:a', 'start:b', 'end:b']);
  });

  test('decimal steps within a wave run sequentially (1 → 1.1 → 1.2)', async () => {
    const { slots, adapters } = waveFixture([['c', 1.2], ['a', 1], ['b', 1.1]]); // deliberately unsorted
    const rec = schedulingRunner();
    await runChecks({
      cwd: dir, slots, adapters, config: null, concurrency: 4, runner: rec.runner, json: true,
      stdout: sink().out, stderr: sink().out,
    });
    expect(rec.maxInFlight()).toBe(1);
    expect(rec.events).toEqual(['start:a', 'end:a', 'start:b', 'end:b', 'start:c', 'end:c']);
  });

  test("a 'single' runs with nothing else in flight, after the numeric line", async () => {
    const { slots, adapters } = waveFixture([['a'], ['b'], ['m', 'single']]);
    const rec = schedulingRunner();
    await runChecks({
      cwd: dir, slots, adapters, config: null, concurrency: 4, runner: rec.runner, json: true,
      stdout: sink().out, stderr: sink().out,
    });
    // The single is the final wave; its start/end bracket the tail with nothing between.
    expect(rec.events.slice(-2)).toEqual(['start:m', 'end:m']);
    expect(rec.events.indexOf('start:m')).toBeGreaterThan(rec.events.indexOf('end:a'));
    expect(rec.events.indexOf('start:m')).toBeGreaterThan(rec.events.indexOf('end:b'));
  });

  test('two singles run one at a time, in catalogue order', async () => {
    const { slots, adapters } = waveFixture([['m1', 'single'], ['m2', 'single']]);
    const rec = schedulingRunner();
    await runChecks({
      cwd: dir, slots, adapters, config: null, concurrency: 4, runner: rec.runner, json: true,
      stdout: sink().out, stderr: sink().out,
    });
    expect(rec.maxInFlight()).toBe(1);
    expect(rec.events).toEqual(['start:m1', 'end:m1', 'start:m2', 'end:m2']);
  });

  test('summary array order is deterministic under randomized completion', async () => {
    const { slots, adapters } = waveFixture([['a'], ['b'], ['c'], ['d']]); // one 'any' wave
    // Completion order is the reverse of selection order (d finishes first).
    const rec = reversedRunner(['a', 'b', 'c', 'd']);
    const result = await runChecks({
      cwd: dir, slots, adapters, config: null, concurrency: 4, runner: rec.runner, json: true,
      stdout: sink().out, stderr: sink().out,
    });
    expect(rec.endOrder).toEqual(['d', 'c', 'b', 'a']); // they really did finish reversed
    expect(result.summary.checks.map((c) => c.name)).toEqual(['a', 'b', 'c', 'd']); // report stays in order
  });

  test('--bail runs fail-fast and sequential, stopping at the first failure', async () => {
    const { slots, adapters } = waveFixture([['a'], ['b'], ['c']]); // all 'any'
    const rec = schedulingRunner({ fail: ['b'] });
    const result = await runChecks({
      cwd: dir, slots, adapters, config: null, bail: true, concurrency: 4, runner: rec.runner, json: true,
      stdout: sink().out, stderr: sink().out,
    });
    expect(rec.maxInFlight()).toBe(1); // never overlapped despite --concurrency 4
    expect(rec.events).toEqual(['start:a', 'end:a', 'start:b', 'end:b']); // c never started
    expect(result.summary.checks.filter((c) => !c.skipped).map((c) => c.name)).toEqual(['a', 'b']);
  });

  test('--bail with --concurrency > 1 notes that concurrency was ignored', async () => {
    const { slots, adapters } = waveFixture([['a']]);
    const std = sink();
    await runChecks({
      cwd: dir, slots, adapters, config: null, bail: true, concurrency: 4, runner: okRunner, json: false,
      stdout: sink().out, stderr: std.out,
    });
    expect(std.lines.join('')).toContain('--concurrency ignored under --bail');
  });

  test('firsts precede, and lasts follow, the numeric line', async () => {
    const { slots, adapters } = waveFixture([['n', 10], ['z', 'last'], ['a', 'first']]);
    const rec = schedulingRunner();
    const result = await runChecks({
      cwd: dir, slots, adapters, config: null, concurrency: 4, runner: rec.runner, json: true,
      stdout: sink().out, stderr: sink().out,
    });
    expect(rec.events).toEqual(['start:a', 'end:a', 'start:n', 'end:n', 'start:z', 'end:z']);
    expect(result.summary.checks.map((c) => c.name)).toEqual(['a', 'n', 'z']);
  });
});

/**
 * The rust pack's row named `name` as these scheduling cases need it: its
 * real lock key kept, detected anywhere, and run as a plain command, since
 * implicit mode's pin chain can't provide `cargo-clippy` and detection there
 * never picks a tool it can't run.
 */
function rustRow(name: string): Adapter {
  const row = PACKS.rust.adapters.find((a) => a.name === name);
  if (row === undefined) throw new Error(`the rust pack has no ${name} row`);
  return fakeAdapter({ name: row.name, slot: row.slot, ...(row.lock !== undefined ? { lock: row.lock } : {}) });
}

describe('runChecks (lock keys)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-lock-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const cargoCheck = rustRow('cargo-check');
  const clippy = rustRow('clippy');
  const rumdl = fakeAdapter({ name: 'rumdl', slot: 'docs' });

  /** Run `adapters` in implicit mode as one `'any'` wave, in the order given, through `runner`. */
  const run = (adapters: Adapter[], runner: CheckRunner, extra: Partial<RunOptions> = {}): Promise<RunResult> =>
    runChecks({
      cwd: dir, slots: adapters.map((a) => ({ name: a.slot })), adapters, config: null, concurrency: 4, runner,
      json: true, stdout: sink().out, stderr: sink().out, ...extra,
    });

  /** Hand `selected` straight to the scheduler, as a multi-target run does. */
  const executeTargets = (targets: Target[], selected: ResolvedCheck[], runner: CheckRunner): Promise<unknown> => {
    const ctx = resolveRunContext({
      cwd: dir, config: null, runner, pm: 'pnpm', baseline: null, concurrency: 4, json: true,
      stdout: sink().out, stderr: sink().out,
    });
    return executeChecks(selected, { ...ctx, targets });
  };

  test('two cargo checks for one target in one wave never overlap, while an unlocked check runs beside them (F4)', async () => {
    const rec = intervalRunner({ types: 50, lint: 50, docs: 50 });
    await run([cargoCheck, clippy, rumdl], rec.runner);
    expect(overlapped(rec.events, 'types', 'lint')).toBe(false);
    // The lock held back clippy alone: rumdl ran while cargo-check held it.
    expect(overlapped(rec.events, 'types', 'docs')).toBe(true);
  });

  test('a check waiting on a lock is not started, so the wait never counts against its timeout (F4)', async () => {
    const rec = intervalRunner({ types: 300, lint: 0 });
    const err = sink();
    const result = await run([cargoCheck, { ...clippy, timeout: 0.2 }], rec.runner, { json: false, stderr: err.out });
    expect(rec.events).toEqual(['start:types', 'end:types', 'start:lint', 'end:lint']);
    // clippy waited out cargo-check's run, longer than its own 0.2s timeout,
    // yet its timed run, the window that timeout caps, opened only once the
    // lock came free.
    const [types, lint] = result.summary.checks;
    expect(types?.duration_ms).toBeGreaterThan(200);
    expect(lint?.duration_ms).toBeLessThan(200);
    // Nor did it report itself started while it waited.
    const lines = err.lines.join('').split('\n').map((l) => l.trim());
    const at = (prefix: string): number => lines.findIndex((l) => l.startsWith(prefix));
    expect(at('✔ types')).toBeGreaterThan(-1);
    expect(at('▸ lint')).toBeGreaterThan(at('✔ types'));
  });

  test('under --concurrency 1 a lock changes nothing, and the checks keep their selection order', async () => {
    const rec = intervalRunner();
    await run([cargoCheck, rumdl, clippy], rec.runner, { concurrency: 1 });
    expect(rec.events).toEqual(['start:types', 'end:types', 'start:docs', 'end:docs', 'start:lint', 'end:lint']);
  });

  test('two go targets each running golangci-lint never overlap (F5)', async () => {
    const golangci = PACKS.go.adapters.find((a) => a.name === 'golangci-lint');
    if (golangci === undefined) throw new Error('the go pack has no golangci-lint row');
    const api = { name: 'api', pack: 'go', root: 'services/api' };
    const worker = { name: 'worker', pack: 'go', root: 'services/worker' };
    const rec = intervalRunner({ 'api:lint': 50, 'worker:lint': 50 });
    await executeTargets([api, worker], [targetCheck(api, golangci), targetCheck(worker, golangci)], rec.runner);
    expect(overlapped(rec.events, 'api:lint', 'worker:lint')).toBe(false);
  });

  test("cargo:{root} keeps each target's cargo checks apart, while two targets' run side by side", async () => {
    const core = { name: 'core', pack: 'rust', root: 'crates/core' };
    const cli = { name: 'cli', pack: 'rust', root: 'crates/cli' };
    const rec = intervalRunner({ 'core:types': 50, 'cli:types': 50, 'core:lint': 50, 'cli:lint': 50 });
    // R8.4's order: each slot, in target order.
    const selected = [targetCheck(core, cargoCheck), targetCheck(cli, cargoCheck), targetCheck(core, clippy), targetCheck(cli, clippy)];
    await executeTargets([core, cli], selected, rec.runner);
    expect(overlapped(rec.events, 'core:types', 'core:lint')).toBe(false);
    expect(overlapped(rec.events, 'cli:types', 'cli:lint')).toBe(false);
    expect(overlapped(rec.events, 'core:types', 'cli:types')).toBe(true);
  });
});

describe('runChecks (stale output cleanup)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-stale-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const slots = [{ name: 'lint' }];

  test("clears a slot's stale stdout.txt when a later run emits nothing", async () => {
    const adapters = [fakeAdapter({ name: 'oxlint', slot: 'lint' })];
    await runChecks({ cwd: dir, slots, adapters, config: null, runner: textRunner, json: true, stdout: sink().out, stderr: sink().out });
    expect(existsSync(join(dir, '.check', 'lint.stdout.txt'))).toBe(true);

    await runChecks({ cwd: dir, slots, adapters, config: null, runner: okRunner, json: true, stdout: sink().out, stderr: sink().out });
    expect(existsSync(join(dir, '.check', 'lint.stdout.txt'))).toBe(false);
  });

  test("clears a slot's stale JSON output file when a later run emits nothing", async () => {
    const adapters = [fakeAdapter({ name: 'oxlint', slot: 'lint', outputFile: 'lint.json' })];
    await runChecks({ cwd: dir, slots, adapters, config: null, runner: jsonRunner, json: true, stdout: sink().out, stderr: sink().out });
    expect(existsSync(join(dir, '.check', 'lint.json'))).toBe(true);

    await runChecks({ cwd: dir, slots, adapters, config: null, runner: okRunner, json: true, stdout: sink().out, stderr: sink().out });
    expect(existsSync(join(dir, '.check', 'lint.json'))).toBe(false);
  });

  describe('a file an earlier check of the run declares as its outputFile', () => {
    const audit = fakeAdapter({ name: 'audit', slot: 'audit', outputFile: 'licenses.json' });

    /** Run `audit`, which writes `licenses.json`, then `licenses`, which prints nothing. */
    const runBoth = (licenses: Partial<Adapter>, flags: Partial<RunOptions> = {}): Promise<RunResult> => runChecks({
      cwd: dir, slots: [{ name: 'audit', order: 1 }, { name: 'licenses', order: 2 }], adapters: [audit, fakeAdapter({ name: 'licenses', slot: 'licenses', ...licenses })],
      config: null, runner: auditRunner, json: true, stdout: sink().out, stderr: sink().out, ...flags,
    });

    const later: [string, Partial<Adapter>, Partial<RunOptions>][] = [
      ['a later check of that name', {}, {}],
      ['a later check of that name under --bail', {}, { bail: true }],
      ['a later check that declares it too', { outputFile: 'licenses.json' }, {}],
    ];
    test.each(later)('is left by %s', async (_check, licenses, flags) => {
      const result = await runBoth(licenses, flags);
      expect(result.summary.checks[0]).toMatchObject({ name: 'audit', output_file: 'licenses.json' });
      expect(existsSync(join(dir, '.check', 'licenses.json'))).toBe(true);
    });

    test('is cleared as before by a run without that check', async () => {
      await runBoth({});
      const result = await runBoth({}, { only: ['licenses'] });
      expect(result.summary.checks.find((c) => c.name === 'audit')).toMatchObject({ skipped: true, output_file: null });
      expect(existsSync(join(dir, '.check', 'licenses.json'))).toBe(false);
    });
  });

  test('does not clobber a .check/<slot>.json the tool writes during the run', async () => {
    // The real vitest/jest adapter has `outputFile: null` and writes
    // `.check/test.json` itself via `--outputFile`. The clear must run *before*
    // the runner, so this run's own artifact survives (it would be deleted if the
    // clear lived in persistOutput, which fires after the check).
    const adapters = [fakeAdapter({ name: 'vitest', slot: 'test' })];
    await runChecks({
      cwd: dir, slots: [{ name: 'test' }], adapters, config: null, runner: toolWrites, json: true,
      stdout: sink().out, stderr: sink().out,
    });
    expect(JSON.parse(await readFile(join(dir, '.check', 'test.json'), 'utf8'))).toEqual({ fresh: true });
  });
});

describe('runChecks (package manager)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-pm-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const audit = fakeAdapter({ name: 'pnpm-audit', slot: 'security', command: 'pnpm', args: ['audit', '--json'], outputFile: 'security.json' });

  test('skips the audit slot as unavailable under a non-pnpm PM', async () => {
    const std = sink();
    const result = await runChecks({
      cwd: dir, slots: [{ name: 'security', optIn: true }], adapters: [audit], config: null,
      include: ['security'], pm: 'npm', runner: okRunner, json: false, stdout: sink().out, stderr: std.out,
    });
    const sec = result.summary.checks.find((c) => c.name === 'security');
    expect(sec?.skipped).toBe(true);
    expect(sec?.reason).toContain('unavailable under npm');
    expect(result.ok).toBe(true);
    expect(std.lines.join('')).toContain('skip');
  });

  test('runs the audit slot normally under pnpm', async () => {
    const ran: string[] = [];
    const recording: CheckRunner = (r) => { ran.push(r.slot); return Promise.resolve({ ok: true, exit_code: 0, stdout: '', stderr: '' }); };
    const result = await runChecks({
      cwd: dir, slots: [{ name: 'security', optIn: true }], adapters: [audit], config: null,
      include: ['security'], pm: 'pnpm', runner: recording, json: true, stdout: sink().out, stderr: sink().out,
    });
    expect(ran).toContain('security');
    expect(result.summary.checks.find((c) => c.name === 'security')?.skipped).toBeUndefined();
  });

  test('threads the resolved PM into the runner context', async () => {
    const seen: string[] = [];
    const spy: CheckRunner = (_r, ctx) => { seen.push(ctx.pm); return Promise.resolve({ ok: true, exit_code: 0, stdout: '', stderr: '' }); };
    await runChecks({
      cwd: dir, slots: [{ name: 'lint' }], adapters: [fakeAdapter({ name: 'oxlint', slot: 'lint' })], config: null,
      pm: 'yarn', runner: spy, json: true, stdout: sink().out, stderr: sink().out,
    });
    expect(seen).toEqual(['yarn']);
  });
});

describe('runChecks (real subprocess)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-spawn-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  test('spawns a command, captures JSON, and persists the output file', async () => {
    const adapter = fakeAdapter({
      name: 'emit', slot: 'emit',
      command: 'node', args: ['-e', 'process.stdout.write(JSON.stringify({ok:true}))'],
      outputFile: 'emit.json',
    });
    const result = await runChecks({
      cwd: dir, slots: [{ name: 'emit' }], adapters: [adapter], config: null, json: true,
      stdout: sink().out, stderr: sink().out,
    });
    expect(result.summary.checks[0]).toMatchObject({ ok: true, exit_code: 0 });
    expect(JSON.parse(await readFile(join(dir, '.check', 'emit.json'), 'utf8'))).toEqual({ ok: true });
  });

  test('captures a non-zero exit and writes non-JSON stdout as text', async () => {
    const adapter = fakeAdapter({
      name: 'boom', slot: 'boom',
      command: 'node', args: ['-e', 'process.stdout.write("not json"); process.exit(3)'],
      outputFile: 'boom.json',
    });
    const result = await runChecks({
      cwd: dir, slots: [{ name: 'boom' }], adapters: [adapter], config: null, json: true,
      stdout: sink().out, stderr: sink().out,
    });
    expect(result.summary.checks[0]).toMatchObject({ ok: false, exit_code: 3 });
    expect(await readFile(join(dir, '.check', 'boom.stdout.txt'), 'utf8')).toBe('not json');
  });

  test('the build adapter runs the package build script through the PM-translated run path', async () => {
    // A real fixture: a package.json build script the `build` adapter drives via
    // `<pm> run build`. Under npm the canonical `pnpm run build` translates to
    // `npm run build`, spawns for real, and its stdout is captured (D13/D18).
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'fixture', version: '0.0.0', scripts: { build: `node -e "process.stdout.write('BUILT_OK')"` } }),
    );
    const build = fakeAdapter({
      name: 'build', slot: 'build', detectScript: 'build', command: 'pnpm', args: ['run', 'build'],
    });
    const result = await runChecks({
      cwd: dir, slots: [{ name: 'build', optIn: true, order: 10 }], adapters: [build], config: { timeout: 30 },
      pm: 'npm', include: ['build'], json: true, stdout: sink().out, stderr: sink().out,
    });
    // The summary records the translated form, the one that actually spawned.
    expect(result.summary.checks[0]).toMatchObject({ name: 'build', ok: true, exit_code: 0, argv: ['npm', 'run', 'build'], pin_source: 'js-lockfile' });
    expect(result.summary.checks[0]).not.toHaveProperty('tool_version');
    expect(await readFile(join(dir, '.check', 'build.stdout.txt'), 'utf8')).toContain('BUILT_OK');
  }, 30_000);

  test('reports a spawn failure for a missing binary, with the argv it tried', async () => {
    const adapter = fakeAdapter({
      name: 'ghost', slot: 'ghost', command: 'checkride-no-such-binary-xyz', args: ['--flag'],
    });
    const result = await runChecks({
      cwd: dir, slots: [{ name: 'ghost' }], adapters: [adapter], config: null, json: true,
      stdout: sink().out, stderr: sink().out,
    });
    expect(result.summary.checks[0]).toMatchObject({ ok: false, exit_code: -1, argv: ['checkride-no-such-binary-xyz', '--flag'] });
    // A command spawned as written resolved through no pin source.
    expect(result.summary.checks[0]).not.toHaveProperty('pin_source');
  });

  test('kills a check that exceeds the configured timeout, and keeps the argv it ran', async () => {
    const adapter = fakeAdapter({
      name: 'hang', slot: 'hang', command: 'node', args: ['-e', 'setInterval(() => {}, 1000)'],
    });
    const result = await runChecks({
      cwd: dir, slots: [{ name: 'hang' }], adapters: [adapter], config: { timeout: 0.2 }, json: true,
      stdout: sink().out, stderr: sink().out,
    });
    expect(result.summary.checks[0]).toMatchObject({ ok: false, exit_code: -1, argv: ['node', '-e', 'setInterval(() => {}, 1000)'] });
    expect(await readFile(join(dir, '.check', 'hang.stderr.txt'), 'utf8')).toContain('timed out');
  });

  test('a tool the npx pre-flight refuses never spawned, so it records no argv', async () => {
    const adapter = fakeAdapter({
      name: 'absent', slot: 'lint', command: 'pnpm', args: ['exec', 'checkride-nonexistent-tool'],
    });
    const result = await runChecks({
      cwd: dir, slots: [{ name: 'lint' }], adapters: [adapter], config: null, pm: 'npm', json: true,
      stdout: sink().out, stderr: sink().out,
    });
    expect(result.summary.checks[0]).toMatchObject({ ok: false, exit_code: 1, reason: expect.stringContaining('`checkride-nonexistent-tool`') });
    expect(result.summary.checks[0]).not.toHaveProperty('argv');
    expect(result.summary.checks[0]).not.toHaveProperty('pin_source');
  });

  test('a refused check prints its reason under its status line', async () => {
    const adapter = fakeAdapter({ name: 'absent', slot: 'lint', command: 'pnpm', args: ['exec', 'checkride-nonexistent-tool'] });
    const std = sink();
    const result = await runChecks({ cwd: dir, slots: [{ name: 'lint' }], adapters: [adapter], config: null, pm: 'npm', json: false, stdout: sink().out, stderr: std.out });
    const reason = result.summary.checks[0]?.reason ?? 'no reason';
    expect(std.lines.join('')).toContain(`✘ lint`);
    expect(std.lines.join('')).toContain(`           ${reason}\n`);
  });

  test('a check whose setup step never ran is refused, naming the step as its reason', async () => {
    const adapter = fakeAdapter({ name: 'validate', slot: 'types', command: 'node', args: ['-e', ''], setup: { dir: '.terraform', args: ['init', '-backend=false'] } });
    const result = await runChecks({ cwd: dir, slots: [{ name: 'types' }], adapters: [adapter], config: null, json: true, stdout: sink().out, stderr: sink().out });
    expect(result.summary.checks[0]).toMatchObject({ ok: false, exit_code: 1, reason: expect.stringMatching(/^validate reads \.terraform\/, which `.*init -backend=false` writes/) });
  });

  test('a fast check completes normally under a generous timeout', async () => {
    const adapter = fakeAdapter({
      name: 'quick', slot: 'quick', command: 'node', args: ['-e', 'process.exit(0)'],
    });
    const result = await runChecks({
      cwd: dir, slots: [{ name: 'quick' }], adapters: [adapter], config: { timeout: 5 }, json: true,
      stdout: sink().out, stderr: sink().out,
    });
    expect(result.summary.checks[0]).toMatchObject({ ok: true, exit_code: 0 });
  });

  test('escalates SIGTERM to SIGKILL for a timed-out check that ignores it', async () => {
    const adapter = fakeAdapter({
      name: 'stubborn', slot: 'stubborn',
      command: 'node', args: ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'],
    });
    const result = await runChecks({
      cwd: dir, slots: [{ name: 'stubborn' }], adapters: [adapter], config: { timeout: 0.2 }, json: true,
      stdout: sink().out, stderr: sink().out,
    });
    expect(result.summary.checks[0]).toMatchObject({ ok: false, exit_code: -1 });
    expect(await readFile(join(dir, '.check', 'stubborn.stderr.txt'), 'utf8')).toContain('timed out');
  }, 15_000);

  test('the timeout kill reaps a grandchild spawned by a wrapper, not just the child', async () => {
    // The check is a wrapper that spawns a long-lived grandchild (as a real tool
    // spawns a worker). A per-child SIGTERM would leave the grandchild orphaned and
    // running; the detached spawn + process-group kill must take the whole tree down.
    const pidFile = join(dir, 'gc.pid');
    await writeFile(
      join(dir, 'gc.js'),
      `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`,
    );
    await writeFile(
      join(dir, 'wrap.js'),
      `require('node:child_process').spawn(process.execPath, [${JSON.stringify(join(dir, 'gc.js'))}], { stdio: 'ignore' }); setInterval(() => {}, 1000);`,
    );
    const adapter = fakeAdapter({ name: 'nest', slot: 'nest', command: 'node', args: [join(dir, 'wrap.js')] });
    const result = await runChecks({
      cwd: dir, slots: [{ name: 'nest' }], adapters: [adapter], config: { timeout: 1 }, json: true,
      stdout: sink().out, stderr: sink().out,
    });
    expect(result.summary.checks[0]).toMatchObject({ ok: false, exit_code: -1 });

    const gcPid = Number(await readFile(pidFile, 'utf8'));
    await new Promise((r) => setTimeout(r, 200)); // let the group signal propagate to the grandchild
    const alive = isAlive(gcPid);
    if (alive) process.kill(gcPid, 'SIGKILL'); // safety net: never leak the orphan if this regresses
    expect(alive).toBe(false);
  }, 15_000);

  test('captures multibyte output split across read chunks intact', async () => {
    // Emit U+20AC (euro, bytes E2 82 AC): the lead byte, then a tick later its two
    // continuation bytes — forcing a chunk boundary mid-character. A per-chunk
    // `toString()` decodes each half to U+FFFD; the UTF-8 stream decoder holds the
    // partial sequence until it completes and yields the real character.
    const adapter = fakeAdapter({
      name: 'euro', slot: 'euro', command: 'node',
      args: ['-e', 'process.stdout.write(Buffer.from([0xE2])); setTimeout(() => process.stdout.write(Buffer.from([0x82, 0xAC])), 50);'],
    });
    await runChecks({
      cwd: dir, slots: [{ name: 'euro' }], adapters: [adapter], config: null, json: true,
      stdout: sink().out, stderr: sink().out,
    });
    const euro = Buffer.from([0xE2, 0x82, 0xAC]).toString('utf8'); // the intact character, ASCII-defined here
    expect(await readFile(join(dir, '.check', 'euro.stdout.txt'), 'utf8')).toBe(euro);
  });

  test('reaps two concurrent checks on timeout — both grandchildren die (C6)', async () => {
    // Two checks in one 'any' wave with concurrency 2 are in flight together;
    // each spawns a long-lived grandchild then hangs. The per-check timeout +
    // process-group kill must reap BOTH trees — the kill layer already supports
    // N simultaneous groups (C6), and the scheduler must not weaken it.
    const setup = async (tag: string): Promise<{ adapter: Adapter; pidFile: string }> => {
      const pidFile = join(dir, `${tag}.gc.pid`);
      await writeFile(
        join(dir, `${tag}.gc.js`),
        `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`,
      );
      await writeFile(
        join(dir, `${tag}.wrap.js`),
        `require('node:child_process').spawn(process.execPath, [${JSON.stringify(join(dir, `${tag}.gc.js`))}], { stdio: 'ignore' }); setInterval(() => {}, 1000);`,
      );
      return { adapter: fakeAdapter({ name: tag, slot: tag, command: 'node', args: [join(dir, `${tag}.wrap.js`)] }), pidFile };
    };
    const one = await setup('one');
    const two = await setup('two');
    const result = await runChecks({
      cwd: dir, slots: [{ name: 'one' }, { name: 'two' }], adapters: [one.adapter, two.adapter],
      config: { timeout: 1 }, concurrency: 2, json: true, stdout: sink().out, stderr: sink().out,
    });
    expect(result.summary.checks.every((c) => c.exit_code === -1)).toBe(true);

    await new Promise((r) => setTimeout(r, 200)); // let the group signals propagate to the grandchildren
    for (const pidFile of [one.pidFile, two.pidFile]) {
      // oxlint-disable-next-line no-await-in-loop -- two sequential reads; the assertion order does not matter.
      const gcPid = Number(await readFile(pidFile, 'utf8'));
      const alive = isAlive(gcPid);
      if (alive) process.kill(gcPid, 'SIGKILL'); // safety net: never leak an orphan if this regresses
      expect(alive).toBe(false);
    }
  }, 20_000);
});

describe('runChecks (vacuous green)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-vac-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  // Resolves to nothing in an empty temp dir: the detect file is absent.
  const undetected = fakeAdapter({ name: 'tsc', slot: 'types', detect: ['tsconfig.json'] });

  test('checks_run counts executed checks, excluding skipped slots', async () => {
    const result = await runChecks({
      cwd: dir, slots: [{ name: 'types' }, { name: 'lint' }],
      adapters: [fakeAdapter({ name: 'tsc', slot: 'types' }), fakeAdapter({ name: 'oxlint', slot: 'lint' })],
      config: { checks: { types: false } }, runner: okRunner, json: true,
      stdout: sink().out, stderr: sink().out,
    });
    expect(result.summary.checks_run).toBe(1);
    const written = JSON.parse(await readFile(join(dir, '.check', 'summary.json'), 'utf8')) as Summary;
    expect(written.checks_run).toBe(1);
  });

  test('zero checks running stays exit 0 by default but warns with the detect hint', async () => {
    const std = sink();
    const result = await runChecks({
      cwd: dir, slots: [{ name: 'types' }], adapters: [undetected], config: null,
      json: false, stdout: sink().out, stderr: std.out,
    });
    expect(result.summary).toMatchObject({ ok: true, checks_run: 0 });
    expect(result.exitCode).toBe(0);
    const text = std.lines.join('');
    expect(text).toContain('0 checks ran');
    expect(text).toContain('tsc (add tsconfig.json, or name it in checkride.config.json)');
    expect(text).toContain('checkride doctor');
    expect(text).toContain('no checks ran');
    expect(text).not.toContain('all checks passed');
  });

  test('an adapter detection finds by a signal can always be named in the config instead; one it always picks names nothing', () => {
    const tsc = ADAPTERS.find((a) => a.name === 'tsc');
    expect(tsc).toBeDefined();
    if (tsc === undefined) return;
    expect(enableEntry(tsc, true)).toBe('tsc (add tsconfig.json, or name it in checkride.config.json)');
    expect(enableEntry(tsc, false)).toBe('tsc (tsconfig.json, or name it in checkride.config.json)');
    expect(enableEntry(fakeAdapter({ name: 'always', slot: 'links' }), true)).toBe('always');
  });

  test("a sat-out target check's hint names its own pack's tools, not the ts pack's", async () => {
    await mkdir(join(dir, 'scripts'));
    await writeFile(join(dir, 'scripts', 'a.sh'), '#!/bin/sh\n');
    const std = sink();
    await runChecks({
      cwd: dir, config: { targets: { scripts: { lang: 'bash', root: 'scripts' } } }, only: ['scripts:lint'],
      json: false, stdout: sink().out, stderr: std.out,
    });
    const text = std.lines.join('');
    expect(text).toContain('enable with: shellcheck (add .shellcheckrc, or pin it with `mise use shellcheck@<version>`');
    expect(text).not.toContain('oxlint');
  });

  test('--strict turns zero checks running into exit 2', async () => {
    const result = await runChecks({
      cwd: dir, slots: [{ name: 'types' }], adapters: [undetected], config: null, strict: true,
      json: true, stdout: sink().out, stderr: sink().out,
    });
    expect(result.summary.ok).toBe(true);
    expect(result.exitCode).toBe(2);
  });

  test('--strict leaves a run that executed checks untouched', async () => {
    const failing = await runChecks({
      cwd: dir, slots: [{ name: 'lint' }], adapters: [fakeAdapter({ name: 'oxlint', slot: 'lint' })],
      config: null, strict: true, runner: failLint, json: true, stdout: sink().out, stderr: sink().out,
    });
    expect(failing.exitCode).toBe(1);
    const passing = await runChecks({
      cwd: dir, slots: [{ name: 'lint' }], adapters: [fakeAdapter({ name: 'oxlint', slot: 'lint' })],
      config: null, strict: true, runner: okRunner, json: true, stdout: sink().out, stderr: sink().out,
    });
    expect(passing.exitCode).toBe(0);
  });
});

/** A runner whose custom checks exit with whatever code `codes` names for them (0 otherwise). */
function exitRunner(codes: Record<string, number>, stderr = ''): CheckRunner {
  return (r) => {
    const exit_code = codes[r.slot] ?? 0;
    return Promise.resolve({ ok: exit_code === 0, exit_code, stdout: 'partial output', stderr });
  };
}

describe('runChecks (a custom check skipping itself)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-selfskip-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const slots = [{ name: 'lint' }];
  const adapters = [fakeAdapter({ name: 'oxlint', slot: 'lint' })];
  const config = { checks: { licenses: { command: 'node', skipExitCode: 77 } } };

  // F23
  test('exiting its skipExitCode records the skipped shape, with its last stderr line as the reason', async () => {
    const std = sink();
    const result = await runChecks({
      cwd: dir, slots, adapters, config, runner: exitRunner({ licenses: 77 }, 'warming up\nno docker daemon here\n'),
      json: false, stdout: sink().out, stderr: std.out,
    });
    expect(result.summary.checks.find((c) => c.name === 'licenses')).toEqual({
      name: 'licenses',
      adapter: 'custom:licenses',
      description: 'Custom licenses check',
      ok: true,
      skipped: true,
      reason: 'no docker daemon here (exit 77)',
      exit_code: null,
      duration_ms: 0,
      output_file: null,
      origin: 'custom',
    });
    expect(result.summary.checks_run).toBe(1);
    expect(result).toMatchObject({ ok: true, exitCode: 0 });
    // Nothing to fingerprint or digest, and no artifact: the partial stdout is not the check's verdict.
    expect(result.runs.map((r) => r.slot)).toEqual(['lint']);
    expect(existsSync(join(dir, '.check', 'licenses.stdout.txt'))).toBe(false);
    expect(existsSync(join(dir, '.check', 'licenses.stderr.txt'))).toBe(false);
    expect(std.lines.join('')).toMatch(/○ licenses\s+skip {2}no docker daemon here \(exit 77\)/);
  });

  test('with nothing on stderr, the reason still names the exit code', async () => {
    const result = await runChecks({
      cwd: dir, slots, adapters, config, runner: exitRunner({ licenses: 77 }),
      json: true, stdout: sink().out, stderr: sink().out,
    });
    expect(result.summary.checks.find((c) => c.name === 'licenses')?.reason).toBe('skipped itself (exit 77)');
  });

  test('any other non-zero exit still fails the check', async () => {
    const result = await runChecks({
      cwd: dir, slots, adapters, config, runner: exitRunner({ licenses: 1 }, 'a real finding\n'),
      json: true, stdout: sink().out, stderr: sink().out,
    });
    expect(result.summary.checks.find((c) => c.name === 'licenses')).toMatchObject({ ok: false, exit_code: 1 });
    expect(result.exitCode).toBe(1);
  });

  test('a check that declares no skipExitCode fails on that same code', async () => {
    const result = await runChecks({
      cwd: dir, slots, adapters, config: { checks: { licenses: { command: 'node' } } },
      runner: exitRunner({ licenses: 77 }), json: true, stdout: sink().out, stderr: sink().out,
    });
    expect(result.summary.checks.find((c) => c.name === 'licenses')).toMatchObject({ ok: false, exit_code: 77 });
  });

  // F24
  test('--strict exits 2 when every check skipped itself', async () => {
    const result = await runChecks({
      cwd: dir, slots: [], adapters: [],
      config: { checks: { licenses: { command: 'node', skipExitCode: 77 }, deps: { command: 'node', skipExitCode: 3 } } },
      runner: exitRunner({ licenses: 77, deps: 3 }), strict: true, json: true, stdout: sink().out, stderr: sink().out,
    });
    expect(result.summary).toMatchObject({ ok: true, checks_run: 0 });
    expect(result.summary.checks.every((c) => c.skipped === true)).toBe(true);
    expect(result.exitCode).toBe(2);
  });

  test('the real spawn path carries the exit code and stderr through', async () => {
    const result = await runChecks({
      cwd: dir, slots: [], adapters: [],
      config: {
        checks: {
          probe: {
            command: process.execPath,
            args: ['-e', "process.stderr.write('needs a GPU\\n'); process.exit(77)"],
            skipExitCode: 77,
          },
        },
      },
      json: true, stdout: sink().out, stderr: sink().out,
    });
    expect(result.summary.checks[0]).toMatchObject({ skipped: true, ok: true, reason: 'needs a GPU (exit 77)' });
  });
});

describe('provenance in the report (S21)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-provenance-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  test('the status line ends with a tag only for a check checkride chose on its own: detected or defaults', () => {
    const entry: SummaryCheck = {
      name: 'lint', adapter: 'oxlint', description: 'Lint', ok: true, exit_code: 0, duration_ms: 12, output_file: null,
    };
    const variants: SummaryCheck[] = [
      { ...entry, origin: 'config' },
      { ...entry, origin: 'detected', detected_by: '.oxlintrc.json' },
      { ...entry, origin: 'detected', detected_by: 'package.json: oxlint' },
      { ...entry, origin: 'detected', detected_by: 'package.json: scripts.build' },
      { ...entry, origin: 'built-in' },
      { ...entry, origin: 'custom', ok: false },
      { ...entry, origin: 'defaults' },
      entry,
    ];
    expect(variants.map((c) => formatStatusLine(c, 8))).toEqual([
      '  ✔ lint         12ms  Lint',
      '  ✔ lint         12ms  Lint  [detected: .oxlintrc.json]',
      '  ✔ lint         12ms  Lint  [detected: package.json: oxlint]',
      '  ✔ lint         12ms  Lint  [detected: package.json: scripts.build]',
      '  ✔ lint         12ms  Lint',
      '  ✘ lint         12ms  Lint',
      '  ✔ lint         12ms  Lint  [defaults]',
      '  ✔ lint         12ms  Lint',
    ]);
  });

  test('a run records origin on every check with an adapter, ran or sat out, and none on an unresolved one', async () => {
    await writeFile(join(dir, 'tsconfig.json'), '{}');
    const std = sink();
    const result = await runChecks({
      cwd: dir,
      slots: [{ name: 'types' }, { name: 'lint' }, { name: 'docs' }, { name: 'links' }],
      adapters: [
        fakeAdapter({ name: 'tsc', slot: 'types', detect: ['tsconfig.json'] }),
        fakeAdapter({ name: 'oxlint', slot: 'lint', detect: ['.oxlintrc.json'] }),
        fakeAdapter({ name: 'markdownlint-cli2', slot: 'docs', detect: ['.markdownlint.json'] }),
        fakeAdapter({ name: 'links', slot: 'links' }),
      ],
      config: { checks: { lint: 'oxlint', licenses: { command: 'node', skipExitCode: 77 }, probe: { command: 'node' } } },
      runner: exitRunner({ licenses: 77 }, 'no docker daemon here\n'),
      skip: ['types'],
      json: false, stdout: sink().out, stderr: std.out,
    });
    const provenance = Object.fromEntries(
      result.summary.checks.map((c) => [c.name, { origin: c.origin, detected_by: c.detected_by }]),
    );
    expect(provenance).toEqual({
      // Narrowed away by --skip, it still says what would have run it.
      types: { origin: 'detected', detected_by: 'tsconfig.json' },
      lint: { origin: 'config', detected_by: undefined },
      docs: { origin: undefined, detected_by: undefined },
      links: { origin: 'built-in', detected_by: undefined },
      licenses: { origin: 'custom', detected_by: undefined },
      probe: { origin: 'custom', detected_by: undefined },
    });
    const lines = std.lines.join('').split('\n');
    // The repo asked for these, or they always run, so their lines carry no tag; the summary keeps the origin.
    for (const name of ['lint', 'links', 'probe']) expect(lines.find((l) => l.includes(`✔ ${name} `))).not.toMatch(/\]$/);
    // A skip line explains itself already and gets no tag.
    expect(lines.filter((l) => l.includes('○ ')).every((l) => !l.includes('['))).toBe(true);
  });
});

/** lint emits JSON and fails; types prints text and passes. */
const mixedRunner: CheckRunner = (r) =>
  Promise.resolve(r.slot === 'lint'
    ? { ok: false, exit_code: 1, stdout: oxlint([['a.ts', 'no-x', 'bad']]), stderr: 'lint warned\n' }
    : { ok: true, exit_code: 0, stdout: 'types ok', stderr: '' });

/** lint declines to run with the scratch reason, as a built-in without writable scratch does; types passes. */
const decliningRunner: CheckRunner = (r) =>
  Promise.resolve(r.slot === 'lint'
    ? { ok: true, exit_code: 0, stdout: 'partial', stderr: 'partial', skip: 'needs a writable ./.check for scratch files' }
    : { ok: true, exit_code: 0, stdout: '', stderr: '' });

describe('runChecks (--out)', () => {
  let dir: string;
  let outside: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'checkride-out-'));
    outside = await mkdtemp(join(tmpdir(), 'checkride-out-outside-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  const slots = [{ name: 'lint' }, { name: 'types' }];
  const adapters = [
    fakeAdapter({ name: 'oxlint', slot: 'lint', outputFile: 'lint.json' }),
    fakeAdapter({ name: 'tsc', slot: 'types' }),
  ];

  test('the summary, the raw files and the digest land in --out, and .check/ is never made', async () => {
    const out = join(outside, 'artifacts');
    const result = await runChecks({
      cwd: dir, slots, adapters, config: null, runner: mixedRunner, out, digest: true,
      json: true, stdout: sink().out, stderr: sink().out,
    });
    expect(result.exitCode).toBe(1);
    for (const file of ['summary.json', 'lint.json', 'lint.stderr.txt', 'types.stdout.txt', 'digest.md']) {
      expect(existsSync(join(out, file)), file).toBe(true);
    }
    expect(existsSync(join(dir, '.check'))).toBe(false);
    const written = JSON.parse(await readFile(join(out, 'summary.json'), 'utf8')) as Summary;
    expect(written.run).toEqual({ partial: false, out });
    expect(written.checks.find((c) => c.name === 'lint')?.output_file).toBe('lint.json');
  });

  test('an outside directory is named absolute in the report and the digest, so no line points at .check/', async () => {
    const std = sink();
    await runChecks({
      cwd: dir, slots, adapters, config: null, runner: mixedRunner, out: outside, digest: true,
      json: false, stdout: sink().out, stderr: std.out,
    });
    const printed = std.lines.join('');
    expect(printed).toContain(`report: ${outside}/summary.json`);
    expect(printed).toContain(`digest: ${outside}/digest.md`);
    expect(printed).not.toContain('.check/');
    const digest = await readFile(join(outside, 'digest.md'), 'utf8');
    expect(digest).toContain(`Raw: \`${outside}/lint.json\``);
    expect(digest).not.toContain('.check/');
  });

  test('a directory inside the repo is named relative to it, and a relative --out resolves against cwd', async () => {
    const std = sink();
    const result = await runChecks({
      cwd: dir, slots, adapters, config: null, runner: mixedRunner, out: join('build', 'check'), digest: true,
      json: false, stdout: sink().out, stderr: std.out,
    });
    expect(result.summary.run.out).toBe(join(dir, 'build', 'check'));
    expect(existsSync(join(dir, 'build', 'check', 'summary.json'))).toBe(true);
    expect(std.lines.join('')).toContain('report: build/check/summary.json');
    expect(await readFile(join(dir, 'build', 'check', 'digest.md'), 'utf8')).toContain('Raw: `build/check/lint.json`');
  });

  test('without --out, the summary carries no run.out and the lines say .check', async () => {
    const std = sink();
    const result = await runChecks({
      cwd: dir, slots, adapters, config: null, runner: mixedRunner, json: false, stdout: sink().out, stderr: std.out,
    });
    expect(result.summary.run).toEqual({ partial: false });
    expect(std.lines.join('')).toContain('report: .check/summary.json');
  });

  test('{out} reaches the runner as .check by default, and as the absolute directory under --out', async () => {
    const seen: (string | undefined)[] = [];
    const runner: CheckRunner = (_r, ctx) => { seen.push(ctx.out); return okRunner(_r, ctx); };
    await runChecks({ cwd: dir, slots: [{ name: 'lint' }], adapters, config: null, runner, json: true, stdout: sink().out, stderr: sink().out });
    await runChecks({ cwd: dir, slots: [{ name: 'lint' }], adapters, config: null, runner, out: 'elsewhere', json: true, stdout: sink().out, stderr: sink().out });
    expect(seen).toEqual(['.check', join(dir, 'elsewhere')]);
  });

  test('a check whose runner declines with a skip records the skipped shape and writes nothing', async () => {
    const result = await runChecks({ cwd: dir, slots, adapters, config: null, runner: decliningRunner, out: outside, json: true, stdout: sink().out, stderr: sink().out });
    expect(result.summary.checks.find((c) => c.name === 'lint')).toMatchObject({
      ok: true, skipped: true, reason: 'needs a writable ./.check for scratch files', exit_code: null, duration_ms: 0, output_file: null,
    });
    expect(result.summary.checks_run).toBe(1);
    expect(existsSync(join(outside, 'lint.stdout.txt'))).toBe(false);
    expect(result.runs.map((r) => r.slot)).toEqual(['types']);
  });

  // F29
  test.skipIf(process.getuid?.() === 0)('a read-only .check/ under --out skips smoke with the scratch reason, and the rest runs', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({
      name: 'smoke-out', version: '1.0.0', type: 'module', exports: { '.': { import: './dist/index.js' } },
    }));
    await mkdir(join(dir, 'dist'));
    await writeFile(join(dir, 'dist', 'index.js'), 'export const foo = 1;\n');
    await mkdir(join(dir, '.check'), { mode: 0o555 });
    try {
      const result = await runChecks({
        cwd: dir, slots: [{ name: 'smoke' }, { name: 'types' }],
        adapters: [fakeAdapter({ name: 'smoke', slot: 'smoke', builtin: 'smoke' }), fakeAdapter({ name: 'tsc', slot: 'types', command: process.execPath, args: ['-e', ''] })],
        config: null, out: outside, json: true, stdout: sink().out, stderr: sink().out,
      });
      expect(result.summary.checks.find((c) => c.name === 'smoke')).toMatchObject({
        skipped: true, ok: true, reason: 'needs a writable ./.check for scratch files',
      });
      expect(result.summary.checks.find((c) => c.name === 'types')).toMatchObject({ ok: true, exit_code: 0 });
      expect(result.exitCode).toBe(0);
      expect(existsSync(join(outside, 'summary.json'))).toBe(true);
    } finally {
      await chmod(join(dir, '.check'), 0o755);
    }
  });
});

/** A runner every check passes under, oxlint's empty report its stdout. */
const passing: CheckRunner = () => Promise.resolve({ ok: true, exit_code: 0, stdout: '{"diagnostics":[]}', stderr: '' });

/**
 * A tooling-only workspace root runs no `types` or `test` of its own while
 * each package holds configs for both, and the run said only how many checks
 * ran (#12). It names what no check reaches, and changes no verdict.
 */
describe('runChecks beside ts configs no check reaches', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-unreached-run-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  test('warns beneath the summary, naming the nested configs, and the verdict stands', async () => {
    for (const path of ['package.json', '.oxlintrc.json', 'packages/a/tsconfig.json', 'packages/b/tsconfig.json']) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), '{}');
    }
    const std = sink();
    const result = await runChecks({ cwd: dir, slots: SLOTS, adapters: ADAPTERS, config: null, only: ['types', 'lint'], runner: passing, json: false, stdout: sink().out, stderr: std.out });
    expect(result.exitCode).toBe(0);
    expect(std.lines.join('')).toContain('warning: types has no tool under `.`, so 2 nested tsconfig.json file(s) go unchecked (packages/a/tsconfig.json, and 1 more)');
    const narrowed = sink();
    await runChecks({ cwd: dir, slots: SLOTS, adapters: ADAPTERS, config: null, only: ['lint'], runner: passing, json: false, stdout: sink().out, stderr: narrowed.out });
    expect(narrowed.lines.join('')).not.toContain('warning: types');
  });
});

describe('runChecks (baseline-aware)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-base-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const slots = [{ name: 'lint' }];
  const adapters = [fakeAdapter({ name: 'oxlint', slot: 'lint', outputFile: 'lint.json' })];

  const oneA: [string, string, string][] = [['a.ts', 'no-x', 'bad']];
  const baselineFile = (): string => join(dir, 'checkride.baseline.json');
  const readWritten = async (): Promise<Baseline> =>
    JSON.parse(await readFile(baselineFile(), 'utf8')) as Baseline;

  test('passes green when only baselined diagnostics remain', async () => {
    const result = await runChecks({
      cwd: dir, slots, adapters, config: null, runner: lintRunner(oneA),
      baseline: { schema_version: 1, slots: { lint: [KEY_A] } },
      json: true, stdout: sink().out, stderr: sink().out,
    });
    expect(result.ok).toBe(true);
    expect(result.exitCode).toBe(0);
    const lint = result.summary.checks.find((c) => c.name === 'lint');
    expect(lint).toMatchObject({ ok: true, baselined: 1 });
  });

  test('fails on a genuinely new diagnostic, listing only the new key', async () => {
    const std = sink();
    const result = await runChecks({
      cwd: dir, slots, adapters, config: null,
      runner: lintRunner([['a.ts', 'no-x', 'bad'], ['c.ts', 'no-z', 'new']]),
      baseline: { schema_version: 1, slots: { lint: [KEY_A] } },
      json: false, stdout: sink().out, stderr: std.out,
    });
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(1);
    expect(result.summary.checks.find((c) => c.name === 'lint')).toMatchObject({ ok: false, baselined: 1 });
    const printed = std.lines.join('');
    expect(printed).toContain('c.ts:no-z:new'); // the new finding is surfaced
    expect(printed).not.toContain(KEY_A); // the grandfathered one is not re-listed
  });

  /**
   * A baseline captured before a check's tool was keyed holds no entry for it,
   * so every finding reads as new: 60 type errors printed 207 lines of stderr.
   * The list stops where the digest's does, and points at the summary's `new`.
   */
  test('lists the first ten new keys, then how many more, and the summary lists the first fifty', async () => {
    const std = sink();
    const many = Array.from({ length: 13 }, (_, i): [string, string, string] => [`f${String(i).padStart(2, '0')}.ts`, 'no-x', 'new']);
    const result = await runChecks({
      cwd: dir, slots, adapters, config: null,
      runner: lintRunner(many),
      baseline: { schema_version: 1, slots: { lint: [KEY_A] } },
      json: false, stdout: sink().out, stderr: std.out,
    });
    const printed = std.lines.join('');
    expect(printed).toContain('           13 new, not in baseline:\n');
    expect(printed).toContain('             f09.ts:no-x:new\n             … and 3 more (the summary\'s `new` lists the first 50)\n');
    expect(printed).not.toContain('f10.ts');
    expect(result.summary.checks.find((c) => c.name === 'lint')).toMatchObject({ new_count: 13, new: many.map(([file]) => `${file}:no-x:new`) });
  });

  test('ratchets the baseline smaller after a fix (fully-observed run)', async () => {
    const result = await runChecks({
      cwd: dir, slots, adapters, config: null,
      runner: lintRunner(oneA), // KEY_B is gone → fixed
      baseline: { schema_version: 1, slots: { lint: [KEY_A, KEY_B] } },
      json: true, stdout: sink().out, stderr: sink().out,
    });
    expect(result.ok).toBe(true); // only the still-present KEY_A remains, all baselined
    expect((await readWritten()).slots['lint']).toEqual([KEY_A]);
  });

  test('a baseline that changed while the run was going is left as it is now, and the run says so', async () => {
    // A pull, a capture or a second run rewrote the file after this run read
    // it. The ratchet worked from the older copy, and writing that would drop
    // the key and the slot that arrived since.
    const file = join(dir, 'checkride.baseline.json');
    const before = { schema_version: 1, slots: { lint: [KEY_A, KEY_B] } };
    const since = { schema_version: 1, slots: { lint: [KEY_A, KEY_B, 'c.ts:no-x:new'], spell: ['d.md:typo:teh'] } };
    await writeFile(file, JSON.stringify(before));
    const std = sink();
    const result = await runChecks({
      cwd: dir, slots, adapters, config: null,
      runner: async (resolved, ctx) => {
        await writeFile(file, JSON.stringify(since));
        return lintRunner(oneA)(resolved, ctx); // KEY_B is gone, so there is something to prune
      },
      json: false, stdout: sink().out, stderr: std.out,
    });
    expect(result.ok).toBe(true);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(since);
    expect(std.lines.join('')).toContain('baseline: not ratcheted, because checkride.baseline.json changed while the run was going; the next full run prunes');
  });

  // 1.1: a check that never reached a verdict contributes nothing to the ratchet,
  // so a refusal/spawn-failure/timeout can't silently empty its baseline slot.
  const mixSlots = [{ name: 'lint' }, { name: 'spell' }];
  const mixAdapters = [
    fakeAdapter({ name: 'oxlint', slot: 'lint', outputFile: 'lint.json' }),
    fakeAdapter({ name: 'cspell', slot: 'spell' }),
  ];

  test('a refused cspell (exit 1, empty) never prunes spell, even while lint ratchets', async () => {
    const lint = lintRunner(oneA);
    const runner: CheckRunner = (r, rc) =>
      r.slot === 'spell'
        ? Promise.resolve({ ok: false, exit_code: 1, stdout: '', stderr: 'check-spell: cspell refused' })
        : lint(r, rc);
    await runChecks({
      cwd: dir, slots: mixSlots, adapters: mixAdapters, config: null, runner,
      baseline: { schema_version: 1, slots: { lint: [KEY_A, KEY_B], spell: ['doc.md::teh'] } },
      json: true, stdout: sink().out, stderr: sink().out,
    });
    const written = await readWritten();
    expect(written.slots['lint']).toEqual([KEY_A]); // lint ratcheted: KEY_B fixed
    expect(written.slots['spell']).toEqual(['doc.md::teh']); // spell untouched despite the refusal
  });

  test('a spawn failure (exit -1) never prunes', async () => {
    const lint = lintRunner(oneA);
    const runner: CheckRunner = (r, rc) =>
      r.slot === 'spell'
        ? Promise.resolve({ ok: false, exit_code: -1, stdout: '', stderr: 'Failed to spawn cspell' })
        : lint(r, rc);
    await runChecks({
      cwd: dir, slots: mixSlots, adapters: mixAdapters, config: null, runner,
      baseline: { schema_version: 1, slots: { lint: [KEY_A, KEY_B], spell: ['doc.md::teh'] } },
      json: true, stdout: sink().out, stderr: sink().out,
    });
    expect((await readWritten()).slots['spell']).toEqual(['doc.md::teh']);
  });

  test('a cspell timeout whose partial output is all grandfathered stays red and never prunes', async () => {
    const key = 'doc.md::Unknown word (teh)';
    const result = await runChecks({
      cwd: dir, slots: [{ name: 'spell' }], adapters: [fakeAdapter({ name: 'cspell', slot: 'spell' })], config: null,
      // Timed out after printing one finding, which the baseline grandfathers.
      runner: () => Promise.resolve({ ok: false, exit_code: -1, stdout: 'doc.md:3:1 - Unknown word (teh)\n', stderr: 'cspell: timed out after 60s' }),
      baseline: { schema_version: 1, slots: { spell: [key] } },
      json: true, stdout: sink().out, stderr: sink().out,
    });
    expect(result.ok).toBe(false); // an unverified run is never masked green
    expect(result.summary.checks.find((c) => c.name === 'spell')).toMatchObject({ ok: false });
    expect(existsSync(baselineFile())).toBe(false); // nothing observed, nothing pruned
  });

  test('the next full run ratchets away the oxlint warning keys an older release captured (D27)', async () => {
    // Before gating keys, `checkride baseline` keyed oxlint's warnings too. With
    // no --deny-warnings in argv they can't fail the slot, so no run observes
    // them again: the error stays grandfathered and the warnings are pruned.
    const report = await readFile(new URL('../../__tests__/fixtures/baseline-oxlint.json', import.meta.url), 'utf8');
    const errorKey = 'src/config.ts:typescript(no-unused-vars):Variable is assigned a value but never used.';
    const warningKeys = [
      'src/doctor.ts:eslint(no-await-in-loop):Unexpected `await` inside a loop.',
      'src/init.ts:eslint(no-await-in-loop):Unexpected `await` inside a loop.',
    ];
    const oxlintRow = fakeAdapter({ name: 'oxlint', slot: 'lint', outputFile: 'lint.json', command: 'pnpm', args: ['exec', 'oxlint', '--format=json'] });
    const result = await runChecks({
      cwd: dir, slots, adapters: [oxlintRow], config: null,
      runner: () => Promise.resolve({ ok: false, exit_code: 1, stdout: report, stderr: '' }),
      baseline: { schema_version: 1, slots: { lint: [errorKey, ...warningKeys].toSorted() } },
      json: true, stdout: sink().out, stderr: sink().out,
    });
    expect(result.summary.checks.find((c) => c.name === 'lint')).toMatchObject({ ok: true, baselined: 1 });
    expect((await readWritten()).slots['lint']).toEqual([errorKey]);
  });

  test('a partial --only run never prunes the baseline', async () => {
    await runChecks({
      cwd: dir, slots, adapters, config: null,
      runner: lintRunner(oneA), // KEY_B looks "fixed", but the run is partial
      baseline: { schema_version: 1, slots: { lint: [KEY_A, KEY_B] } },
      only: ['lint'], json: true, stdout: sink().out, stderr: sink().out,
    });
    expect(existsSync(baselineFile())).toBe(false); // no rewrite happened
  });

  test('a --changed run never prunes the baseline', async () => {
    await runChecks({
      cwd: dir, slots, adapters, config: null, runner: lintRunner(oneA),
      baseline: { schema_version: 1, slots: { lint: [KEY_A, KEY_B] } },
      changed: true, json: true, stdout: sink().out, stderr: sink().out,
    });
    expect(existsSync(baselineFile())).toBe(false);
  });

  /** The summary names what the gate's agent has to fix, apart from what the baseline grandfathers (#13). */
  test('a check that fails on findings the baseline lacks records how many, and their keys', async () => {
    const result = await runChecks({
      cwd: dir, slots, adapters, config: null, runner: lintRunner([...oneA, ['b.ts', 'no-y', 'worse'], ['b.ts', 'no-y', 'worse'], ['c.ts', 'no-z', 'new']]),
      baseline: { schema_version: 1, slots: { lint: [KEY_A, KEY_B] }, counts: { lint: {} } },
      json: true, stdout: sink().out, stderr: sink().out,
    });
    expect(result.summary.checks.find((c) => c.name === 'lint')).toMatchObject({ ok: false, baselined: 2, new_count: 2, new: [KEY_B, 'c.ts:no-z:new'] });
  });

  /** The lint entry a run over `findings` writes against `baseline`. */
  const lintEntry = async (baseline: Baseline | null, findings: [string, string, string][]) =>
    (await runChecks({ cwd: dir, slots, adapters, config: null, runner: lintRunner(findings), baseline, json: true, stdout: sink().out, stderr: sink().out })).summary.checks.find((c) => c.name === 'lint');

  test('new keys are listed up to 50, and absent with no baseline, or once every finding is grandfathered', async () => {
    const wall = Array.from({ length: 60 }, (_, i): [string, string, string] => [`f${String(i).padStart(2, '0')}.ts`, 'no-x', 'bad']);
    const walled = await lintEntry({ schema_version: 1, slots: {} }, wall);
    expect(walled?.new_count).toBe(60);
    expect(walled?.new).toHaveLength(50);
    expect(walled?.new?.[49]).toBe('f49.ts:no-x:bad');
    expect(await lintEntry(null, wall)).not.toHaveProperty('new');
    expect(await lintEntry({ schema_version: 1, slots: { lint: [KEY_A] } }, oneA)).not.toHaveProperty('new_count');
  });

  test('a check that never reached a verdict records what stopped it as its reason', async () => {
    const result = await runChecks({
      cwd: dir, slots, adapters, config: null,
      runner: () => Promise.resolve({ ok: false, exit_code: -1, stdout: '', stderr: 'partial\ntimed out after 600s\n' }),
      json: true, stdout: sink().out, stderr: sink().out,
    });
    expect(result.summary.checks.find((c) => c.name === 'lint')).toMatchObject({ ok: false, exit_code: -1, reason: 'timed out after 600s' });
  });

  test('a check that something killed records the signal as its reason, and prints it', async () => {
    const std = sink();
    const result = await runChecks({
      cwd: dir, slots, adapters, config: null,
      runner: () => Promise.resolve({ ok: false, exit_code: -1, signal: 'SIGKILL', stdout: '', stderr: '' } satisfies SpawnedOutcome),
      json: false, stdout: sink().out, stderr: std.out,
    });
    expect(result.summary.checks.find((c) => c.name === 'lint')).toMatchObject({ ok: false, exit_code: -1, reason: 'killed by SIGKILL' });
    expect(std.lines.join('')).toContain('           killed by SIGKILL\n');
  });

  test('a red go test check names its failing and unfinished tests beneath its status line', async () => {
    const goTest = fakeAdapter({ name: 'go-test', slot: 'test', outputFile: 'test.jsonl' });
    const failing = Array.from({ length: 12 }, (_, i) => [goTestEvent('run', `TestF${i}`), goTestEvent('fail', `TestF${i}`)]).flat();
    const std = sink();
    await runChecks({
      cwd: dir, slots: [{ name: 'test' }], adapters: [goTest], config: null, json: false, stdout: sink().out, stderr: std.out,
      runner: () => Promise.resolve({ ok: false, exit_code: -1, stdout: [...failing, goTestEvent('run', 'TestHang')].join('\n'), stderr: 'timed out after 600s\n' }),
    });
    const text = std.lines.join('');
    expect(text).toContain('           12 failing test(s):\n             example.com/a TestF0\n');
    expect(text).toContain('             example.com/a TestF9\n             … 2 more\n           1 still running when it stopped:\n             example.com/a TestHang\n');
  });

  /**
   * A loop that only runs narrowed, as a `"gate": { "changed": true }` agent
   * loop does, never prunes, so it says what a full run would (#21).
   */
  test('a partial run says how many keys a full run would prune, and writes nothing', async () => {
    const std = sink();
    await runChecks({
      cwd: dir, slots, adapters, config: null, runner: lintRunner(oneA),
      baseline: { schema_version: 1, slots: { lint: [KEY_A, KEY_B] } },
      only: ['lint'], json: false, stdout: sink().out, stderr: std.out,
    });
    expect(existsSync(baselineFile())).toBe(false);
    expect(std.lines.join('')).toContain(
      'baseline: not ratcheted, because a run with --only sees only part of the pipeline; a full run would prune at least 1 grandfathered finding(s) these checks no longer report',
    );
  });

  /** The lint check as resolution would hand it over, adjusted by `over`. */
  const lintCheck = (over: Partial<ResolvedCheck>): ResolvedCheck => ({ slot: 'lint', optIn: false, adapter: adapters[0] ?? null, skip: null, ...over });

  /** What a run over the two-key baseline prints on stderr, narrowed by `over`. */
  const prunableNote = async (over: Partial<Parameters<typeof runChecks>[0]>, runner: CheckRunner): Promise<string> => {
    const std = sink();
    await runChecks({
      cwd: dir, slots, adapters, config: null, runner,
      baseline: { schema_version: 1, slots: { lint: [KEY_A, KEY_B] } },
      json: false, stdout: sink().out, stderr: std.out, ...over,
    });
    return std.lines.join('');
  };

  test('a partial run says nothing when its checks still report every key, under --json, or as a consumer run', async () => {
    expect(await prunableNote({ only: ['lint'] }, lintRunner([...oneA, ['b.ts', 'no-y', 'worse']]))).not.toContain('baseline:');
    expect(await prunableNote({ only: ['lint'], json: true }, lintRunner(oneA))).not.toContain('baseline:');
    expect(await prunableNote({ staticOnly: true }, lintRunner(oneA))).not.toContain('a full run would prune');
  });

  /**
   * A check whose Go packages `--changed` narrowed read part of its files, as
   * one whose `changedArgs` ran did, so it's marked narrowed and counts
   * toward no prunable keys (#21). No built-in check that the baseline keys
   * narrows today, so a hand-built one stands in.
   */
  test('a check --changed narrowed to some Go packages is marked narrowed', async () => {
    const ctx = resolveRunContext({
      cwd: dir, config: null, runner: lintRunner(oneA), pm: 'pnpm', baseline: { schema_version: 1, slots: { lint: [KEY_A, KEY_B] } },
      concurrency: 1, json: true, stdout: sink().out, stderr: sink().out,
    });
    await mkdir(ctx.out, { recursive: true });
    const narrowed = await executeChecks([lintCheck({ narrowed: { units: ['./b/...'], total: 2 } })], ctx);
    expect(narrowed.observed.has('lint')).toBe(true);
    expect([...narrowed.narrowed]).toEqual(['lint']);
    expect((await executeChecks([lintCheck({})], ctx)).narrowed.size).toBe(0);
  });

  test('a run that --bail stopped early names it', async () => {
    const std = sink();
    const all = [...adapters, fakeAdapter({ name: 'tsc', slot: 'types' }), fakeAdapter({ name: 'knip', slot: 'dead' })];
    await runChecks({
      cwd: dir, slots: [{ name: 'lint' }, { name: 'types' }, { name: 'dead' }], adapters: all, config: null, bail: true,
      runner: (r) => Promise.resolve({ ok: r.slot !== 'types', exit_code: r.slot === 'types' ? 1 : 0, stdout: r.slot === 'lint' ? oxlint([]) : '', stderr: '' }),
      baseline: { schema_version: 1, slots: { lint: [KEY_A] } },
      json: false, stdout: sink().out, stderr: std.out,
    });
    expect(std.lines.join('')).toContain('because a run --bail stopped early sees only part of the pipeline; a full run would prune at least 1');
    expect(existsSync(baselineFile())).toBe(false);
  });

  /**
   * What fails a check can hide the rest of its findings, as a syntax error
   * hides every other one in its file from a linter, so a key a failed check
   * doesn't report isn't known to be fixed.
   */
  test('a check that failed prunes none of its keys, and a green one beside it still prunes', async () => {
    const TYPO = 'doc.md::teh';
    const runWith = (lint: [string, string, string][]): Promise<RunResult> => runChecks({
      cwd: dir, slots: [{ name: 'lint' }, { name: 'spell' }], adapters: [...adapters, fakeAdapter({ name: 'cspell', slot: 'spell' })], config: null,
      runner: (r) => Promise.resolve(r.slot === 'lint' ? { ok: false, exit_code: 1, stdout: oxlint(lint), stderr: '' } : { ok: true, exit_code: 0, stdout: '', stderr: '' }),
      baseline: { schema_version: 1, slots: { lint: [KEY_A, KEY_B], spell: [TYPO] } },
      json: true, stdout: sink().out, stderr: sink().out,
    });
    // KEY_B is gone from the report, and something new fails the check.
    expect((await runWith([...oneA, ['c.ts', 'no-z', 'new']])).exitCode).toBe(1);
    expect((await readWritten()).slots).toEqual({ lint: [KEY_A, KEY_B], spell: [] });
    // With that fixed, the check is green and KEY_B goes.
    expect((await runWith(oneA)).exitCode).toBe(0);
    expect((await readWritten()).slots).toEqual({ lint: [KEY_A], spell: [] });
  });

  test('a run reading a config outside the repo never prunes the baseline, and says so', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'checkride-base-outside-'));
    try {
      await writeFile(join(outside, 'ci.json'), '{}');
      const std = sink();
      await runChecks({
        cwd: dir, slots, adapters, config: {}, configPath: join(outside, 'ci.json'),
        runner: lintRunner(oneA), // KEY_B looks "fixed", but a consumer run never writes
        baseline: { schema_version: 1, slots: { lint: [KEY_A, KEY_B] } },
        json: false, stdout: sink().out, stderr: std.out,
      });
      expect(existsSync(baselineFile())).toBe(false);
      expect(std.lines.join('')).toContain('not ratcheted, because a run with --config outside the repo');
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  // F27
  test('a run writing to an --out outside the repo never prunes the baseline, and says so', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'checkride-base-out-'));
    try {
      const std = sink();
      await runChecks({
        cwd: dir, slots, adapters, config: null, out: outside,
        runner: lintRunner(oneA), // KEY_B looks "fixed", but a consumer run never writes
        baseline: { schema_version: 1, slots: { lint: [KEY_A, KEY_B] } },
        json: false, stdout: sink().out, stderr: std.out,
      });
      expect(existsSync(baselineFile())).toBe(false);
      expect(std.lines.join('')).toContain('not ratcheted, because a run with --out outside the repo');
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  test('a run writing to an --out inside the repo ratchets as if no flag were passed', async () => {
    await runChecks({
      cwd: dir, slots, adapters, config: null, out: join(dir, 'build', 'check'),
      runner: lintRunner(oneA),
      baseline: { schema_version: 1, slots: { lint: [KEY_A, KEY_B] } },
      json: true, stdout: sink().out, stderr: sink().out,
    });
    expect((await readWritten()).slots['lint']).toEqual([KEY_A]);
  });

  test('a run reading a config inside the repo ratchets as if no flag were passed', async () => {
    await mkdir(join(dir, 'configs'));
    await writeFile(join(dir, 'configs', 'ci.json'), '{}');
    await runChecks({
      cwd: dir, slots, adapters, config: {}, configPath: join(dir, 'configs', 'ci.json'),
      runner: lintRunner(oneA),
      baseline: { schema_version: 1, slots: { lint: [KEY_A, KEY_B] } },
      json: true, stdout: sink().out, stderr: sink().out,
    });
    expect((await readWritten()).slots['lint']).toEqual([KEY_A]);
  });

  test('an unchanged full run does not rewrite the baseline', async () => {
    await runChecks({
      cwd: dir, slots, adapters, config: null, runner: lintRunner(oneA),
      baseline: { schema_version: 1, slots: { lint: [KEY_A] } }, // nothing to prune
      json: true, stdout: sink().out, stderr: sink().out,
    });
    expect(existsSync(baselineFile())).toBe(false);
  });

  test('with no baseline present, behavior is unchanged (no masking, no field)', async () => {
    const result = await runChecks({
      cwd: dir, slots, adapters, config: null, runner: lintRunner(oneA),
      json: true, stdout: sink().out, stderr: sink().out,
    });
    expect(result.ok).toBe(false); // the failure stands
    expect(result.summary.checks.find((c) => c.name === 'lint')?.baselined).toBeUndefined();
  });

  test('a slot whose output cannot be read is never masked, and its keys survive the ratchet', async () => {
    // The run-level half of extractVale's `null` contract: vale's E100 report
    // arrives on a red exit, fingerprints to "not observed", and so can neither
    // mask the failure nor prune a grandfathered key — while the ratchet still
    // works the slots this run *did* observe.
    const PROSE_KEY = "docs/a.md:Repo.Drift:'delve' is a fingerprint of generated prose — say the plain thing instead.";
    const valeError = '{"Code":"E100","Text":"no config file found","Path":"","Line":0,"Span":0}';
    const runner: CheckRunner = (r) =>
      Promise.resolve(
        r.slot === 'lint'
          ? { ok: false, exit_code: 1, stdout: oxlint(oneA), stderr: '' }
          : { ok: false, exit_code: 2, stdout: valeError, stderr: '' },
      );
    const result = await runChecks({
      cwd: dir,
      slots: [{ name: 'lint' }, { name: 'prose' }],
      adapters: [...adapters, fakeAdapter({ name: 'vale', slot: 'prose', outputFile: 'prose.json' })],
      config: null, runner,
      baseline: { schema_version: 1, slots: { lint: [KEY_A, KEY_B], prose: [PROSE_KEY] } },
      json: true, stdout: sink().out, stderr: sink().out,
    });

    expect(result.exitCode).toBe(1);
    expect(result.summary.checks.find((c) => c.name === 'lint')).toMatchObject({ ok: true, baselined: 1 });
    expect(result.summary.checks.find((c) => c.name === 'prose')).toMatchObject({ ok: false });

    // The ratchet ran — KEY_B is pruned from the observed lint slot — but the
    // unobserved prose slot keeps its grandfathered key intact.
    const written = await readWritten();
    expect(written.slots['lint']).toEqual([KEY_A]);
    expect(written.slots['prose']).toEqual([PROSE_KEY]);
  });

  /**
   * A mangled committed baseline (a botched merge, usually) masks nothing, so
   * everything grandfathered reports red — the run must say why, or the reader
   * is left diagnosing a wall of red that the tool already understood.
   */
  test('a present-but-unparseable baseline file gets a stderr warning naming recover', async () => {
    await writeFile(baselineFile(), '<<<<<<< HEAD\n{ mangled\n');
    const std = sink();
    const result = await runChecks({
      cwd: dir, slots, adapters, config: null, runner: lintRunner(oneA),
      json: false, stdout: sink().out, stderr: std.out,
    });
    expect(result.ok).toBe(false); // nothing was masked
    const printed = std.lines.join('');
    expect(printed).toContain('present but unparseable');
    expect(printed).toContain('checkride recover');
  });

  test('the unparseable warning never reaches stdout, and --json stays silent', async () => {
    await writeFile(baselineFile(), '{ mangled');
    const std = sink();
    const out = sink();
    await runChecks({
      cwd: dir, slots, adapters, config: null, runner: lintRunner(oneA),
      json: true, stdout: out.out, stderr: std.out,
    });
    expect(out.lines.join('')).not.toContain('unparseable');
    expect(std.lines.join('')).not.toContain('unparseable');
  });

  test('an absent baseline warns nothing (absent is not a diagnosis)', async () => {
    const std = sink();
    await runChecks({
      cwd: dir, slots, adapters, config: null, runner: lintRunner(oneA),
      json: false, stdout: sink().out, stderr: std.out,
    });
    expect(std.lines.join('')).not.toContain('unparseable');
  });

  /**
   * R8.1: `run.partial` is the ratchet's own partial-run test. Each run here
   * holds a stale key that a whole run prunes, so whether the baseline file
   * was rewritten is the ratchet's verdict, and `partial` must say the opposite.
   */
  test.each<{ label: string; flags: RunFlags; typesOk: boolean }>([
    { label: 'a whole run', flags: {}, typesOk: true },
    { label: '--only', flags: { only: ['lint'] }, typesOk: true },
    { label: '--skip', flags: { skip: ['types'] }, typesOk: true },
    { label: '--changed', flags: { changed: true }, typesOk: true },
    { label: '--bail with nothing failing', flags: { bail: true }, typesOk: true },
    { label: '--bail stopped at a failure', flags: { bail: true }, typesOk: false },
  ])('run.partial agrees with the ratchet: $label', async ({ flags, typesOk }) => {
    const lint = lintRunner(oneA);
    const result = await runChecks({
      cwd: dir,
      slots: [...slots, { name: 'types' }],
      adapters: [...adapters, fakeAdapter({ name: 'tsc', slot: 'types' })],
      config: null,
      runner: (r, c) =>
        r.slot === 'types' ? Promise.resolve({ ok: typesOk, exit_code: typesOk ? 0 : 1, stdout: '', stderr: '' }) : lint(r, c),
      baseline: { schema_version: 1, slots: { lint: [KEY_A, KEY_B] } },
      ...flags, json: true, stdout: sink().out, stderr: sink().out,
    });
    expect(result.summary.run.partial).toBe(!existsSync(baselineFile()));
  });
});

/** Is a real git usable here? The recover-hint suite skips without it. */
const gitAvailable = ((): boolean => {
  try {
    execFileSync('git', ['--version'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
})();

const gitIn = (cwd: string, ...args: string[]): void => {
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=T', ...args], { cwd, stdio: 'pipe' });
};

describe.skipIf(!gitAvailable)('runChecks red-run recover hint', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-hint-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const slots = [{ name: 'lint' }];
  const adapters = [fakeAdapter({ name: 'oxlint', slot: 'lint', outputFile: 'lint.json' })];

  /** The incident: a committed baseline grandfathering A and B, then B dropped. */
  async function seedDroppedEntry(): Promise<void> {
    gitIn(dir, 'init', '-q');
    await writeFile(join(dir, 'checkride.baseline.json'), JSON.stringify({ schema_version: 1, slots: { lint: [KEY_A, KEY_B] } }));
    gitIn(dir, 'add', '.');
    gitIn(dir, 'commit', '-q', '-m', 'baseline');
    await writeFile(join(dir, 'checkride.baseline.json'), JSON.stringify({ schema_version: 1, slots: { lint: [KEY_A] } }));
    gitIn(dir, 'add', '.');
    gitIn(dir, 'commit', '-q', '-m', 'entries dropped');
  }

  test('a red run whose new findings history grandfathered prints the hint', async () => {
    liftHintBudget();
    await seedDroppedEntry();
    const std = sink();
    const result = await runChecks({
      cwd: dir, slots, adapters, config: null,
      runner: lintRunner([['a.ts', 'no-x', 'bad'], ['b.ts', 'no-y', 'worse']]),
      json: false, stdout: sink().out, stderr: std.out,
    });
    expect(result.ok).toBe(false);
    const printed = std.lines.join('');
    expect(printed).toContain('hint: 1 of 1 new finding(s) were grandfathered until');
    expect(printed).toContain('checkride recover');
  }, 60_000);

  test('no hint on a green run, under --json, or when history never had the keys', async () => {
    liftHintBudget();
    await seedDroppedEntry();
    const green = sink();
    await runChecks({
      cwd: dir, slots, adapters, config: null, runner: lintRunner([['a.ts', 'no-x', 'bad']]),
      json: false, stdout: sink().out, stderr: green.out,
    });
    expect(green.lines.join('')).not.toContain('hint:');

    const json = sink();
    await runChecks({
      cwd: dir, slots, adapters, config: null,
      runner: lintRunner([['a.ts', 'no-x', 'bad'], ['b.ts', 'no-y', 'worse']]),
      json: true, stdout: sink().out, stderr: json.out,
    });
    expect(json.lines.join('')).not.toContain('hint:');

    const unknown = sink();
    await runChecks({
      cwd: dir, slots, adapters, config: null,
      runner: lintRunner([['a.ts', 'no-x', 'bad'], ['z.ts', 'never-seen', 'brand new']]),
      json: false, stdout: sink().out, stderr: unknown.out,
    });
    expect(unknown.lines.join('')).not.toContain('hint:');
  }, 60_000);
});

/** A baseline holding KEY_A and KEY_B for lint, captured with `captured`. */
function capturedWith(captured: Baseline['captured_with']): Baseline {
  return { schema_version: 1, slots: { lint: [KEY_A, KEY_B] }, ...(captured !== undefined ? { captured_with: captured } : {}) };
}

/** {@link lintRunner}'s findings, reported as run through `pin`. */
function ranWith(findings: [string, string, string][], pin: { pin_source?: 'nix' | 'path' | 'mise'; tool_version?: string }): CheckRunner {
  return async (r, ctx) => ({ ...(await lintRunner(findings)(r, ctx)), ...pin });
}

/**
 * A tool upgrade re-keys findings, so a check that ran another copy of its
 * tool than the baseline records capturing its keys with (`captured_with`)
 * is held back from the ratchet, says so, and carries the record in the
 * summary; its verdict is unchanged.
 */
/** An oxlint report of `[file, code, message, severity]`, each placed at line 3, column 7. */
function placed(findings: [string, string, string, string][]): string {
  return JSON.stringify({
    diagnostics: findings.map(([filename, code, message, severity]) => ({ filename, code, message, severity, labels: [{ span: { line: 3, column: 7 } }] })),
  });
}

/**
 * A red check printed only its status line, so the run named nothing to fix
 * and a reader had to open a file to learn what failed (#22). It now prints
 * an excerpt of its cause, its first findings or its last lines, then the
 * file that holds all of its output.
 */
describe('runChecks (the excerpt beneath a red check)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-first-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const oxlintRow = fakeAdapter({ name: 'oxlint', slot: 'lint', outputFile: 'lint.json', command: 'pnpm', args: ['exec', 'oxlint', '--format=json'] });
  const tscRow = fakeAdapter({ name: 'tsc', slot: 'types', command: 'pnpm', args: ['exec', 'tsc', '--noEmit'] });

  /** What stderr says of one red check that printed `stdout`, filled by `adapter`, with no baseline unless one is given. */
  async function beneath(adapter: Adapter, outcome: Partial<Awaited<ReturnType<CheckRunner>>>, baseline: Baseline | null = null): Promise<string> {
    const std = sink();
    await runChecks({
      cwd: dir, slots: [{ name: adapter.slot }], adapters: [adapter], config: null, baseline, json: false, stdout: sink().out, stderr: std.out,
      runner: () => Promise.resolve({ ok: false, exit_code: 1, stdout: '', stderr: '', ...outcome }),
    });
    const text = std.lines.join('');
    const status = text.indexOf(`✘ ${adapter.slot}`);
    expect(status, 'the red status line').toBeGreaterThan(-1);
    // Everything from the status line's end to the run's summary.
    return text.slice(text.indexOf('\n', status) + 1, text.indexOf('\n✘ one or more checks failed'));
  }

  test('lists its findings where they sit, up to five, then how many more, then the file that holds them', async () => {
    const report = placed([['a.ts', 'no-x', 'bad', 'error'], ['b.ts', 'no-y', 'worse', 'error'], ['c.ts', 'no-z', 'worst', 'error']]);
    expect(await beneath(oxlintRow, { stdout: report })).toBe(
      '           a.ts:3:7  bad  [no-x]\n           b.ts:3:7  worse  [no-y]\n           c.ts:3:7  worst  [no-z]\n           full output: .check/lint.json\n',
    );
    const seven = placed(['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((name) => [`${name}.ts`, 'no-x', 'bad', 'error']));
    expect(await beneath(oxlintRow, { stdout: seven })).toBe(
      `${['a', 'b', 'c', 'd', 'e'].map((name) => `           ${name}.ts:3:7  bad  [no-x]\n`).join('')}           … and 2 more\n           full output: .check/lint.json\n`,
    );
  });

  test('a tsc finding reads as any other, its code as the rule', async () => {
    const stdout = "src/a.ts(1,22): error TS2304: Cannot find name 'shippingCents'.\nsrc/b.ts(4,7): error TS2322: Type 'string' is not assignable to type 'number'.\n";
    expect(await beneath(tscRow, { stdout })).toBe(
      "           src/a.ts:1:22  Cannot find name 'shippingCents'.  [TS2304]\n           src/b.ts:4:7  Type 'string' is not assignable to type 'number'.  [TS2322]\n           full output: .check/types.stdout.txt\n",
    );
  });

  test('lists the findings that can fail the check, past ones that only advise', async () => {
    const report = placed([['a.ts', 'no-x', 'only a warning', 'warning'], ['b.ts', 'no-y', 'an error', 'error']]);
    expect(await beneath(oxlintRow, { stdout: report })).toBe('           b.ts:3:7  an error  [no-y]\n           full output: .check/lint.json\n');
    // With nothing that gates, the parse lists nothing, and a JSON report is never shown as text.
    const advice = placed([['a.ts', 'no-x', 'only a warning', 'warning']]);
    expect(await beneath(oxlintRow, { stdout: advice })).toBe('           exit 1, no findings checkride can read in the JSON report\n           full output: .check/lint.json\n');
  });

  test("shows a message's first line, cut short, and the rule where the message is empty", async () => {
    const long = `${'x'.repeat(300)}\nsecond line`;
    const text = await beneath(oxlintRow, { stdout: placed([['a.ts', 'no-x', long, 'error']]) });
    // 200 characters in all, the `…` included.
    expect(text).toBe(`           a.ts:3:7  ${'x'.repeat(189)}…\n           full output: .check/lint.json\n`);
    // fallow names an unused file by its path alone.
    const fallow = fakeAdapter({ name: 'fallow', slot: 'dead', outputFile: 'dead.json' });
    const report = await readFile(new URL('../../__tests__/fixtures/baseline-fallow-dead-code.json', import.meta.url), 'utf8');
    const dead = await beneath(fallow, { stdout: report });
    expect(dead).toContain('\n           src/unused.ts  unused_files\n');
    expect(dead.endsWith('\n           full output: .check/dead.json\n')).toBe(true);
  });

  test('a check a baseline masked lists only its new findings, by key, and no excerpt beneath them', async () => {
    const report = placed([['a.ts', 'no-x', 'bad', 'error'], ['c.ts', 'no-z', 'new', 'error']]);
    const text = await beneath(oxlintRow, { stdout: report }, { schema_version: 1, slots: { lint: ['a.ts:no-x:bad'] } });
    expect(text).toBe('           1 baselined (grandfathered)\n           1 new, not in baseline:\n             c.ts:no-z:new\n           full output: .check/lint.json\n');
  });

  test('a check with no parser shows the last lines it printed, of both streams when both hold any', async () => {
    const vitest = fakeAdapter({ name: 'vitest', slot: 'test' });
    expect(await beneath(vitest, { stdout: 'FAIL src/a.test.ts > adds\n' })).toBe('           FAIL src/a.test.ts > adds\n           full output: .check/test.stdout.txt\n');
    expect(await beneath(vitest, { stdout: 'RUN v5\n', stderr: '\u001B[31mAssertionError\u001B[0m: expected 1 to be 2\n\n' })).toBe(
      '           stderr:\n             AssertionError: expected 1 to be 2\n           stdout:\n             RUN v5\n           full output: .check/test.stdout.txt, .check/test.stderr.txt\n',
    );
    expect(await beneath(vitest, {})).toBe('           no output captured (exit 1)\n');
  });

  test('a tool its failOnOutput verdict failed shows what it printed on stdout, beneath its reason', async () => {
    const gofmt = fakeAdapter({ name: 'gofmt', slot: 'format', failOnOutput: true });
    expect(await beneath(gofmt, { ok: true, exit_code: 0, stdout: 'a.go\n', stderr: 'go: downloading x\n' })).toBe(
      '           gofmt exited 0 but reported findings on stdout\n           a.go\n           full output: .check/format.stdout.txt\n',
    );
  });

  test('a red go test run names its failing tests, then what they printed', async () => {
    const goTest = fakeAdapter({ name: 'go-test', slot: 'test', outputFile: 'test.jsonl' });
    const events = [
      { Action: 'run', Package: 'example.com/a', Test: 'TestAdds' },
      { Action: 'output', Package: 'example.com/a', Test: 'TestAdds', Output: '    a_test.go:9: got 3, want 4\n' },
      { Action: 'fail', Package: 'example.com/a', Test: 'TestAdds' },
    ];
    expect(await beneath(goTest, { stdout: `${events.map((e) => JSON.stringify(e)).join('\n')}\n` })).toBe(
      '           1 failing test(s):\n             example.com/a TestAdds\n               a_test.go:9: got 3, want 4\n           full output: .check/test.jsonl\n',
    );
  });

  test('a check that timed out, or was refused before its tool ran, prints its reason and no excerpt', async () => {
    const report = placed([['a.ts', 'no-x', 'bad', 'error']]);
    expect(await beneath(oxlintRow, { exit_code: -1, stdout: report, stderr: 'timed out after 60s\n' })).toBe('           timed out after 60s\n           full output: .check/lint.json\n');
    expect(await beneath(oxlintRow, { stdout: report, refusal: 'checkride: oxlint is not installed' })).toBe(
      '           checkride: oxlint is not installed\n           full output: .check/lint.json\n',
    );
    // A refusal that wrote nothing has no file to name.
    expect(await beneath(oxlintRow, { refusal: 'checkride: oxlint is not installed' })).toBe('           checkride: oxlint is not installed\n');
  });

  /** Its reason line names the diagnostic that stopped tsc, which is the one to fix first. */
  test('a tsc run that stopped short says why, and prints no excerpt', async () => {
    const stdout = "src/a.ts(1,5): error TS1005: ';' expected.\nsrc/b.ts(2,1): error TS2304: Cannot find name 'x'.\n";
    const text = await beneath(tscRow, { stdout }, { schema_version: 1, slots: { types: [] } });
    expect(text).toBe(
      "           tsc stopped short at `src/a.ts(1,5): error TS1005: ';' expected.`, so the baseline neither masked its findings nor pruned its keys\n           full output: .check/types.stdout.txt\n",
    );
  });

  /** With no baseline there's no reason line to name what stopped tsc, so its findings do. */
  test('with no baseline, a tsc run that stopped short lists its findings', async () => {
    const stdout = "src/a.ts(1,5): error TS1005: ';' expected.\nsrc/b.ts(2,1): error TS2304: Cannot find name 'x'.\n";
    expect(await beneath(tscRow, { stdout })).toBe(
      "           src/a.ts:1:5  ';' expected.  [TS1005]\n           src/b.ts:2:1  Cannot find name 'x'.  [TS2304]\n           full output: .check/types.stdout.txt\n",
    );
  });

  test('a passing check prints nothing beneath its status line, one a baseline turned green included', async () => {
    const std = sink();
    const report = placed([['a.ts', 'no-x', 'bad', 'error']]);
    await runChecks({
      cwd: dir, slots: [{ name: 'lint' }, { name: 'types' }], adapters: [oxlintRow, tscRow], config: null, json: false, stdout: sink().out, stderr: std.out,
      baseline: { schema_version: 1, slots: { lint: ['a.ts:no-x:bad'] } },
      runner: (r) => Promise.resolve(r.slot === 'lint' ? { ok: false, exit_code: 1, stdout: report, stderr: 'noise\n' } : { ok: true, exit_code: 0, stdout: 'fine\n', stderr: 'warn\n' }),
    });
    const text = std.lines.join('');
    expect(text).not.toContain('full output:');
    expect(text).not.toContain('noise');
    expect(text).not.toContain('a.ts');
    expect(text).toContain('           1 baselined (grandfathered)\n');
  });

  test('a --bail run prints the excerpt of the check that stopped it', async () => {
    const std = sink();
    const ran: string[] = [];
    await runChecks({
      cwd: dir, slots: [{ name: 'lint' }, { name: 'types' }], adapters: [oxlintRow, tscRow], config: null, baseline: null, json: false, bail: true, stdout: sink().out, stderr: std.out,
      runner: (r) => { ran.push(r.slot); return Promise.resolve({ ok: false, exit_code: 1, stdout: '', stderr: `${r.slot} broke\n` }); },
    });
    expect(ran).toHaveLength(1);
    expect(std.lines.join('')).toContain(`           ${ran[0] ?? ''} broke\n           full output: .check/${ran[0] ?? ''}.stderr.txt\n`);
  });

  test('every red check of a run gets its own excerpt', async () => {
    const std = sink();
    await runChecks({
      cwd: dir, slots: [{ name: 'lint' }, { name: 'types' }], adapters: [oxlintRow, tscRow], config: null, baseline: null, json: false, stdout: sink().out, stderr: std.out,
      runner: (r) => Promise.resolve({ ok: false, exit_code: 1, stdout: '', stderr: `${r.slot} broke\n` }),
    });
    const text = std.lines.join('');
    expect(text).toContain('           lint broke\n           full output: .check/lint.stderr.txt\n');
    expect(text).toContain('           types broke\n           full output: .check/types.stderr.txt\n');
  });

  test('--json prints no report, so no excerpt either', async () => {
    const std = sink();
    await runChecks({
      cwd: dir, slots: [{ name: 'lint' }], adapters: [oxlintRow], config: null, baseline: null, json: true, stdout: sink().out, stderr: std.out,
      runner: () => Promise.resolve({ ok: false, exit_code: 1, stdout: placed([['a.ts', 'no-x', 'bad', 'error']]), stderr: '' }),
    });
    expect(std.lines.join('')).toBe('');
  });
});

describe('runChecks (a baseline captured with another copy of the tool)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-drift-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const slots = [{ name: 'lint' }];
  const adapters = [fakeAdapter({ name: 'oxlint', slot: 'lint', outputFile: 'lint.json' })];
  const KEY_C = 'c.ts:no-z:new';
  const baselineFile = (): string => join(dir, 'checkride.baseline.json');

  const run = (baseline: Baseline, runner: CheckRunner, over: Partial<RunOptions> = {}) => {
    const stderr = sink();
    return runChecks({ cwd: dir, slots, adapters, config: null, runner, baseline, json: false, stdout: sink().out, stderr: stderr.out, ...over })
      .then((result) => ({ result, text: stderr.lines.join(''), lint: result.summary.checks.find((c) => c.name === 'lint') }));
  };

  test('another copy keeps its keys from the ratchet, names both copies, and carries the record; new keys still fail', async () => {
    const { result, text, lint } = await run(capturedWith({ lint: { pin_source: 'path' } }), ranWith([['a.ts', 'no-x', 'bad'], ['c.ts', 'no-z', 'new']], { pin_source: 'nix', tool_version: '2.11.4' }));
    expect(result.ok).toBe(false);
    expect(lint).toMatchObject({ ok: false, baselined: 1, baseline_captured_with: { pin_source: 'path' } });
    expect(text).toContain(KEY_C);
    expect(text).toContain('baseline: lint was captured with oxlint from PATH; this run used oxlint 2.11.4 (nix): 1 new, 1 held back from the ratchet. Run under the copy the baseline was captured with, or have a human review the new keys and re-capture.');
    expect(existsSync(baselineFile())).toBe(false);
  });

  test('the copy the keys were captured with prunes as it always has, and the record outlives the pruned key', async () => {
    const { text, lint } = await run(capturedWith({ lint: { pin_source: 'nix', tool_version: '2.11.4' } }), ranWith([['a.ts', 'no-x', 'bad']], { pin_source: 'nix', tool_version: '2.11.4' }));
    expect(lint).not.toHaveProperty('baseline_captured_with');
    expect(text).not.toContain('was captured with');
    expect(JSON.parse(await readFile(baselineFile(), 'utf8'))).toEqual({
      schema_version: 1, slots: { lint: [KEY_A] }, captured_with: { lint: { pin_source: 'nix', tool_version: '2.11.4' } },
    });
  });

  test('where neither side names a version, only another pin source holds the keys back', async () => {
    const same = await run(capturedWith({ lint: { pin_source: 'mise' } }), ranWith([['a.ts', 'no-x', 'bad']], { pin_source: 'mise' }));
    expect(same.lint).not.toHaveProperty('baseline_captured_with');
    await rm(baselineFile(), { force: true });
    const other = await run(capturedWith({ lint: { pin_source: 'mise' } }), ranWith([['a.ts', 'no-x', 'bad']], { pin_source: 'path' }));
    expect(other.text).toContain('captured with oxlint through mise; this run used oxlint from PATH: 1 held back from the ratchet. Run under the copy the baseline was captured with, or pin this one, so `checkride baseline --versions` can record it.');
    expect(existsSync(baselineFile())).toBe(false);
  });

  test('a capture through mise at one version is held back from a run mise resolved to another, and names both', async () => {
    const { text, lint } = await run(capturedWith({ lint: { pin_source: 'mise', tool_version: '2.11.4' } }), ranWith([['a.ts', 'no-x', 'bad']], { pin_source: 'mise', tool_version: '2.14.0' }));
    expect(lint).toMatchObject({ ok: true, baseline_captured_with: { pin_source: 'mise', tool_version: '2.11.4' } });
    expect(text).toContain(
      'baseline: lint was captured with oxlint 2.11.4 (mise); this run used oxlint 2.14.0 (mise): 1 held back from the ratchet. Run under the copy the baseline was captured with, or, if this is the copy the repo means to run, record it with `checkride baseline --versions`, which adds no key.',
    );
    expect(existsSync(baselineFile())).toBe(false);
  });

  test('a mise record from before mise named its version ratchets as before under a run that names one', async () => {
    const { text, lint } = await run(capturedWith({ lint: { pin_source: 'mise' } }), ranWith([['a.ts', 'no-x', 'bad']], { pin_source: 'mise', tool_version: '2.14.0' }));
    expect(lint).not.toHaveProperty('baseline_captured_with');
    expect(text).not.toContain('was captured with');
    expect((JSON.parse(await readFile(baselineFile(), 'utf8')) as Baseline).slots['lint']).toEqual([KEY_A]);
  });

  test("a go check whose toolchain moved a minor release is held back, its notice naming the go each copy ran on", async () => {
    await writeFile(join(dir, 'go.mod'), 'module example.com/m\n\ngo 1.25\n');
    await writeFile(join(dir, '.golangci.yml'), 'version: "2"\n');
    const issues = JSON.stringify({ Issues: [{ FromLinter: 'unused', Text: 'var a is unused', Pos: { Filename: 'm.go', Line: 3 } }] });
    const lintRun = (toolchain: string): CheckRunner => (r) =>
      Promise.resolve(
        r.slot === 'lint'
          ? { ok: false, exit_code: 1, stdout: issues, stderr: '', pin_source: 'nix', tool_version: '2.11.4', toolchain_version: toolchain }
          : { ok: true, exit_code: 0, stdout: '', stderr: '' },
      );
    const baseline: Baseline = {
      schema_version: 1,
      slots: { lint: ['m.go:unused:var a is unused', 'm.go:unused:var b is unused'] },
      captured_with: { lint: { pin_source: 'nix', tool_version: '2.11.4', toolchain_version: '1.25.3' } },
    };
    const go = (toolchain: string) => {
      const stderr = sink();
      return runChecks({ cwd: dir, config: null, runner: lintRun(toolchain), baseline, json: false, stdout: sink().out, stderr: stderr.out })
        .then((result) => ({ text: stderr.lines.join(''), lint: result.summary.checks.find((c) => c.name === 'lint') }));
    };
    const moved = await go('1.26.0');
    expect(moved.lint).toMatchObject({ ok: true, pack: 'go', toolchain_version: '1.26.0', baseline_captured_with: baseline.captured_with?.['lint'] });
    expect(moved.text).toContain('baseline: lint was captured with golangci-lint 2.11.4 (nix) on go 1.25.3; this run used golangci-lint 2.11.4 (nix) on go 1.26.0: 1 held back from the ratchet.');
    expect(existsSync(baselineFile())).toBe(false);

    const patched = await go('1.25.5');
    expect(patched.lint).not.toHaveProperty('baseline_captured_with');
    expect((JSON.parse(await readFile(baselineFile(), 'utf8')) as Baseline).slots['lint']).toEqual(['m.go:unused:var a is unused']);
  });

  test('a moved toolchain no pin chose asks for a pin of it before baseline --versions, and one a pin chose names --versions', async () => {
    await writeFile(join(dir, 'go.mod'), 'module example.com/m\n\ngo 1.25\n');
    await writeFile(join(dir, '.golangci.yml'), 'version: "2"\n');
    const issues = JSON.stringify({ Issues: [{ FromLinter: 'unused', Text: 'var a is unused', Pos: { Filename: 'm.go', Line: 3 } }] });
    const lintRun = (byPin: boolean): CheckRunner => (r) =>
      Promise.resolve(
        r.slot === 'lint'
          ? { ok: false, exit_code: 1, stdout: issues, stderr: '', pin_source: 'nix', tool_version: '2.11.4', toolchain_version: '1.26.0', toolchain_pinned: byPin }
          : { ok: true, exit_code: 0, stdout: '', stderr: '' },
      );
    const baseline: Baseline = {
      schema_version: 1,
      slots: { lint: ['m.go:unused:var a is unused', 'm.go:unused:var b is unused'] },
      captured_with: { lint: { pin_source: 'nix', tool_version: '2.11.4', toolchain_version: '1.25.3' } },
    };
    const notice = async (byPin: boolean): Promise<string> => {
      const stderr = sink();
      await runChecks({ cwd: dir, config: null, runner: lintRun(byPin), baseline, json: false, stdout: sink().out, stderr: stderr.out });
      return stderr.lines.join('');
    };
    expect(await notice(false)).toContain('1 held back from the ratchet. Run under the copy the baseline was captured with, or pin the go it ran on, so `checkride baseline --versions` can record it.');
    expect(await notice(true)).toContain('record it with `checkride baseline --versions`, which adds no key.');
  });

  test('a baseline with no record ratchets as before, whatever copy ran', async () => {
    const { lint } = await run(capturedWith(undefined), ranWith([['a.ts', 'no-x', 'bad']], { pin_source: 'nix', tool_version: '2.11.4' }));
    expect(lint).not.toHaveProperty('baseline_captured_with');
    expect((JSON.parse(await readFile(baselineFile(), 'utf8')) as Baseline).slots['lint']).toEqual([KEY_A]);
  });

  test('a partial run counts no keys held back, and a run with no churn says nothing but still carries the record', async () => {
    const drifted = capturedWith({ lint: { pin_source: 'path' } });
    const partial = await run(drifted, ranWith([['a.ts', 'no-x', 'bad'], ['c.ts', 'no-z', 'new']], { pin_source: 'nix', tool_version: '2.11.4' }), { only: ['lint'] });
    expect(partial.text).toContain('this run used oxlint 2.11.4 (nix): 1 new. Run under');
    const quiet = await run(drifted, ranWith([['a.ts', 'no-x', 'bad'], ['b.ts', 'no-y', 'worse']], { pin_source: 'nix', tool_version: '2.11.4' }));
    expect(quiet.text).not.toContain('was captured with');
    expect(quiet.lint).toMatchObject({ ok: true, baseline_captured_with: { pin_source: 'path' } });
  });

  test('--json carries the record and prints no notice', async () => {
    const { text, lint } = await run(
      capturedWith({ lint: { pin_source: 'path' } }),
      ranWith([['a.ts', 'no-x', 'bad'], ['c.ts', 'no-z', 'new']], { pin_source: 'nix', tool_version: '2.11.4' }),
      { json: true },
    );
    expect(lint).toMatchObject({ baseline_captured_with: { pin_source: 'path' } });
    expect(text).not.toContain('was captured with');
  });
});

describe('runFix', () => {
  const fixable = fakeAdapter({ name: 'oxlint', slot: 'lint', fixArgs: ['exec', 'oxlint', '--fix'] });
  const noFix = fakeAdapter({ name: 'tsc', slot: 'types' });

  test('runs fix only for active fixable adapters, passing the cwd', async () => {
    const calls: { name: string; cwd: string }[] = [];
    const std = sink();
    const result = await runFix({
      cwd: '/work', slots: [{ name: 'lint' }, { name: 'types' }], adapters: [fixable, noFix],
      config: null, stderr: std.out,
      fixRunner: (a, ctx) => { calls.push({ name: a.name, cwd: ctx.cwd }); return Promise.resolve({ ok: true, exit_code: 0 }); },
    });
    expect(calls).toEqual([{ name: 'oxlint', cwd: '/work' }]);
    expect(result).toMatchObject({ ok: true, exitCode: 0, ran: ['oxlint'] });
    expect(std.lines.join('')).toContain('✔ lint');
  });

  test('reports a failing fix command with its exit code', async () => {
    const std = sink();
    const result = await runFix({
      cwd: '/tmp', slots: [{ name: 'lint' }], adapters: [fixable], config: null, stderr: std.out,
      fixRunner: () => Promise.resolve({ ok: false, exit_code: 2 }),
    });
    expect(result).toMatchObject({ ok: false, exitCode: 1 });
    expect(std.lines.join('')).toContain('✘ lint');
    expect(std.lines.join('')).toContain('exit 2');
  });

  test('the default fix runner spawns the adapter command', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'checkride-fix-'));
    try {
      const ok = fakeAdapter({ name: 'noop', slot: 'lint', command: 'node', args: [], fixArgs: ['-e', 'process.exit(0)'] });
      const pass = await runFix({ cwd: dir, slots: [{ name: 'lint' }], adapters: [ok], config: null, stderr: sink().out });
      expect(pass).toMatchObject({ ok: true, exitCode: 0, ran: ['noop'] });

      const bad = fakeAdapter({ name: 'boom', slot: 'lint', command: 'node', args: [], fixArgs: ['-e', 'process.exit(1)'] });
      const fail = await runFix({ cwd: dir, slots: [{ name: 'lint' }], adapters: [bad], config: null, stderr: sink().out });
      expect(fail).toMatchObject({ ok: false, exitCode: 1 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('threads the detected package manager into the fix runner context', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'checkride-fix-pm-'));
    await writeFile(join(dir, 'package-lock.json'), '{}'); // npm, resolved from the lockfile
    try {
      const seen: string[] = [];
      await runFix({
        cwd: dir, slots: [{ name: 'lint' }], adapters: [fixable], config: null, stderr: sink().out,
        fixRunner: (_a, ctx) => { seen.push(ctx.pm); return Promise.resolve({ ok: true, exit_code: 0 }); },
      });
      expect(seen).toEqual(['npm']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('the default fix runner spawns the PM-translated (npx) form, matching the run path', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'checkride-fix-npx-'));
    await writeFile(join(dir, 'package-lock.json'), '{}'); // an npm-detected fixture
    await mkdir(join(dir, 'node_modules', '.bin'), { recursive: true });
    await writeFile(join(dir, 'node_modules', '.bin', 'oxlint'), '');
    try {
      const pm = detectPackageManager({ cwd: dir });
      expect(pm).toBe('npm');
      // The canonical `pnpm exec oxlint --fix` becomes `npx --no-install oxlint
      // --fix`, the same translation the run path applies via `translateExec` in
      // `defaultRunner` — a fix must not npx-install a tool the run path won't.
      const adapter = fakeAdapter({ name: 'oxlint', slot: 'lint', command: 'pnpm', args: ['exec', 'oxlint'], fixArgs: ['exec', 'oxlint', '--fix'] });
      expect(fixInvocation(adapter, { cwd: dir, pm })).toMatchObject({ command: 'npx', args: ['--no-install', 'oxlint', '--fix'] });
      // The pnpm path keeps its prefix; only the deps-check override is added,
      // exactly as the run path does — a fix spawns tools the same way.
      expect(fixInvocation(adapter, { cwd: dir, pm: 'pnpm' })).toMatchObject({
        command: 'pnpm',
        args: ['--config.verify-deps-before-run=false', 'exec', 'oxlint', '--fix'],
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  /**
   * The run path refuses a tool the project never installed under `npx` or
   * `bunx`, whose caches could otherwise supply one; a fix, which writes
   * files, is refused the same way rather than run that cached copy.
   */
  test('the default fix runner refuses a tool the project never installed, as the run path does', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'checkride-fix-refuse-'));
    await writeFile(join(dir, 'package-lock.json'), '{}');
    try {
      const absent = fakeAdapter({ name: 'absent', slot: 'lint', command: 'pnpm', args: ['exec', 'checkride-nonexistent-tool'], fixArgs: ['exec', 'checkride-nonexistent-tool', '--fix'] });
      const std = sink();
      const result = await runFix({ cwd: dir, slots: [{ name: 'lint' }], adapters: [absent], config: null, stderr: std.out });
      expect(result).toMatchObject({ ok: false, exitCode: 1, ran: ['absent'] });
      const text = std.lines.join('');
      expect(text).toContain('✘ lint (exit 1)');
      expect(text).toContain('the `lint` slot needs `checkride-nonexistent-tool`, which is not installed in this project');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the fix runner gets the check's repo root, pin chain, requirePins and pack variables", async () => {
    const seen: unknown[] = [];
    await runFix({
      cwd: '/work', slots: [{ name: 'lint' }], adapters: [fixable], config: { requirePins: true }, pm: 'pnpm', stderr: sink().out,
      fixRunner: (_a, ctx) => { seen.push(ctx); return Promise.resolve({ ok: true, exit_code: 0 }); },
    });
    expect(seen).toEqual([{ cwd: '/work', pm: 'pnpm', repo: '/work', pins: ['js-lockfile'], requirePins: true, packEnv: {} }]);
  });

  test('reports a custom check whose fix exits its skipExitCode as skipped, not failed', async () => {
    const std = sink();
    const result = await runFix({
      cwd: '/tmp', slots: [], adapters: [], stderr: std.out,
      config: { checks: { licenses: { command: 'node', fixArgs: ['scripts/fix-licenses.mjs'], skipExitCode: 77 } } },
      fixRunner: () => Promise.resolve({ ok: false, exit_code: 77 }),
    });
    expect(result).toEqual({ ok: true, exitCode: 0, ran: [] });
    expect(std.lines.join('')).toContain('○ licenses skipped (exit 77)');
    expect(std.lines.join('')).not.toContain('✘');
  });

  test('no-ops when nothing is fixable', async () => {
    const std = sink();
    const result = await runFix({
      cwd: '/tmp', slots: [{ name: 'types' }], adapters: [noFix], config: null, stderr: std.out,
    });
    expect(result.ran).toEqual([]);
    expect(std.lines.join('')).toContain('no active adapters');
  });
});

describe('killLiveChecks (fatal-signal cleanup)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-sig-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  test("reaps an in-flight check's grandchild and lets the run resolve", async () => {
    const orch = await freshOrchestrator();
    const pidFile = join(dir, 'gc.pid');
    // Written whole, then renamed into place, so `waitFor` sees the file only
    // once the pid is in it: an interrupt landing between a plain write's
    // truncate and its bytes would leave the pid file empty for good.
    await writeFile(
      join(dir, 'gc.js'),
      `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(`${pidFile}.tmp`)}, String(process.pid)); fs.renameSync(${JSON.stringify(`${pidFile}.tmp`)}, ${JSON.stringify(pidFile)}); setInterval(() => {}, 1000);`,
    );
    await writeFile(
      join(dir, 'wrap.js'),
      `require('node:child_process').spawn(process.execPath, [${JSON.stringify(join(dir, 'gc.js'))}], { stdio: 'ignore' }); setInterval(() => {}, 1000);`,
    );
    const adapter = fakeAdapter({ name: 'nest', slot: 'nest', command: 'node', args: [join(dir, 'wrap.js')] });
    const running = orch.runChecks({
      cwd: dir, slots: [{ name: 'nest' }], adapters: [adapter], config: null, json: true,
      stdout: sink().out, stderr: sink().out,
    });
    await waitFor(pidFile);
    await orch.killLiveChecks();
    const result = await running;
    expect(result.summary.checks[0]).toMatchObject({ ok: false, exit_code: -1 });

    const gcPid = Number(await readFile(pidFile, 'utf8'));
    await new Promise((r) => setTimeout(r, 200)); // let the group signal propagate to the grandchild
    const alive = isAlive(gcPid);
    if (alive) process.kill(gcPid, 'SIGKILL'); // safety net: never leak the orphan if this regresses
    expect(alive).toBe(false);
  }, 30_000);

  test('latches: no successor check spawns after the interrupt', async () => {
    // Without the latch, the run loop — resumed by the killed first check's
    // outcome — would spawn the second check between cleanup and the CLI's
    // re-raise, creating exactly the orphan the cleanup exists to prevent.
    // `concurrency: 1` makes the two checks genuinely sequential, so `second` is
    // a queued successor (not a concurrent sibling that would have already
    // spawned) — the latch is precisely what must stop it starting.
    const orch = await freshOrchestrator();
    const marker = join(dir, 'first.started');
    const sentinel = join(dir, 'second.ran');
    await writeFile(
      join(dir, 'first.js'),
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1'); setInterval(() => {}, 1000);`,
    );
    const first = fakeAdapter({ name: 'first', slot: 'first', command: 'node', args: [join(dir, 'first.js')] });
    const second = fakeAdapter({
      name: 'second', slot: 'second', command: 'node',
      args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(sentinel)}, '1')`],
    });
    const running = orch.runChecks({
      cwd: dir, slots: [{ name: 'first' }, { name: 'second' }], adapters: [first, second], config: null,
      concurrency: 1, json: true, stdout: sink().out, stderr: sink().out,
    });
    await waitFor(marker);
    await orch.killLiveChecks();
    const result = await running;
    expect(existsSync(sentinel)).toBe(false);
    expect(result.summary.checks[0]).toMatchObject({ argv: ['node', join(dir, 'first.js')] });
    expect(result.summary.checks[1]).toMatchObject({ ok: false, exit_code: -1 });
    // The latch kept `second` from spawning, so it has no argv to record.
    expect(result.summary.checks[1]).not.toHaveProperty('argv');
  }, 30_000);

  test('escalates to SIGKILL for a check that ignores SIGTERM', async () => {
    const orch = await freshOrchestrator();
    const marker = join(dir, 'stubborn.started');
    await writeFile(
      join(dir, 'stubborn.js'),
      `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1'); setInterval(() => {}, 1000);`,
    );
    const adapter = fakeAdapter({ name: 'stubborn', slot: 'stubborn', command: 'node', args: [join(dir, 'stubborn.js')] });
    const running = orch.runChecks({
      cwd: dir, slots: [{ name: 'stubborn' }], adapters: [adapter], config: null, json: true,
      stdout: sink().out, stderr: sink().out,
    });
    await waitFor(marker);
    // Resolves only via the grace escalation; the run resolving after proves
    // the SIGKILL landed (the child's `close` is what settles the outcome).
    await orch.killLiveChecks();
    const result = await running;
    expect(result.summary.checks[0]).toMatchObject({ ok: false, exit_code: -1 });
  }, 30_000);

  /**
   * The latch is one-way *within* a run, and cleared at the start of the next
   * one. On the CLI path that never matters — the process re-raises the signal
   * and dies — but `runChecks` is exported, and a long-lived programmatic
   * consumer (a watcher, a daemon) that absorbed one SIGINT would otherwise
   * have every later run spawn nothing and report a green it never earned.
   */
  test('a later run on the same module still spawns checks after an interrupt', async () => {
    const orch = await freshOrchestrator();
    const marker = join(dir, 'hang.started');
    await writeFile(
      join(dir, 'hang.js'),
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, '1'); setInterval(() => {}, 1000);`,
    );
    const hang = fakeAdapter({ name: 'hang', slot: 'hang', command: 'node', args: [join(dir, 'hang.js')] });
    const interrupted = orch.runChecks({
      cwd: dir, slots: [{ name: 'hang' }], adapters: [hang], config: null, json: true,
      stdout: sink().out, stderr: sink().out,
    });
    await waitFor(marker);
    await orch.killLiveChecks();
    expect((await interrupted).summary.checks[0]).toMatchObject({ ok: false, exit_code: -1 });

    // Same module instance, still latched before the fix — this run must execute.
    const sentinel = join(dir, 'after.ran');
    const after = fakeAdapter({
      name: 'after', slot: 'after', command: 'node',
      args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(sentinel)}, '1')`],
    });
    const result = await orch.runChecks({
      cwd: dir, slots: [{ name: 'after' }], adapters: [after], config: null, json: true,
      stdout: sink().out, stderr: sink().out,
    });
    expect(existsSync(sentinel)).toBe(true);
    expect(result.summary.checks[0]).toMatchObject({ ok: true, exit_code: 0 });
  }, 30_000);
});

describe('defaultConcurrency', () => {
  test('reserves a core locally, but not on CI (where nobody needs the machine responsive)', () => {
    // The load-bearing case: a standard GitHub-hosted runner reports 2 CPUs.
    // Reserving a core there collapsed the pool to 1 — wave scheduling
    // silently did nothing on exactly the machine class the docs gate on.
    expect(defaultConcurrency({}, 2)).toBe(1);
    expect(defaultConcurrency({ CI: 'true' }, 2)).toBe(2);
  });

  test('keeps the cap of 4 and the floor of 1 in both modes', () => {
    expect(defaultConcurrency({}, 12)).toBe(4);
    expect(defaultConcurrency({ CI: 'true' }, 12)).toBe(4);
    expect(defaultConcurrency({}, 1)).toBe(1);
    expect(defaultConcurrency({ CI: 'true' }, 1)).toBe(1);
    // An unset (or empty) CI variable means local.
    expect(defaultConcurrency({ CI: '' }, 2)).toBe(1);
  });
});

/**
 * The pre-flight that keeps the prose slot's voice anchor honest: a config
 * naming an `exemplars` directory fails the check when that directory is
 * missing or empty, instead of letting vale gate prose whose hand-written
 * reference no longer exists.
 */
describe('missingExemplarsOutcome', () => {
  const vale = fakeAdapter({ name: 'vale', slot: 'prose', options: { prose: { exemplars: 'docs/voice' } } });

  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-exemplars-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  test('is a no-op when no exemplars are configured', () => {
    expect(missingExemplarsOutcome(fakeAdapter({ name: 'vale', slot: 'prose' }), dir)).toBeNull();
  });

  test('a missing directory fails the check and names the path', () => {
    const outcome = missingExemplarsOutcome(vale, dir);
    expect(outcome?.ok).toBe(false);
    expect(outcome?.exit_code).toBe(1);
    expect(outcome?.stderr).toContain('`docs/voice`');
    expect(outcome?.stderr).toContain('does not exist');
  });

  test('dotfiles and subdirectories are not anchors: an otherwise empty directory still fails', async () => {
    await mkdir(join(dir, 'docs', 'voice', 'drafts'), { recursive: true });
    await writeFile(join(dir, 'docs', 'voice', '.gitkeep'), '');
    const outcome = missingExemplarsOutcome(vale, dir);
    expect(outcome?.ok).toBe(false);
    expect(outcome?.stderr).toContain('has no files in it');
  });

  test('one real file stands the pre-flight down', async () => {
    await mkdir(join(dir, 'docs', 'voice'), { recursive: true });
    await writeFile(join(dir, 'docs', 'voice', 'sample.md'), 'A sentence in my own voice.\n');
    expect(missingExemplarsOutcome(vale, dir)).toBeNull();
  });

  test('a file at the exemplars path is named for what it is, not reported missing', async () => {
    // "does not exist" would send the reader hunting a typo that isn't there.
    await mkdir(join(dir, 'docs'), { recursive: true });
    await writeFile(join(dir, 'docs', 'voice'), 'a file where the directory should be\n');
    const outcome = missingExemplarsOutcome(vale, dir);
    expect(outcome?.ok).toBe(false);
    expect(outcome?.stderr).toContain('is a file, not a directory');
    expect(outcome?.stderr).not.toContain('does not exist');
  });

  /**
   * Containment: the directory is listed, and a link in it followed, only
   * where the real path is inside the repository. `dir` is the repo, and
   * `outside` a directory beside it that a hostile config tries to reach.
   */
  describe('paths that leave the repository', () => {
    let outside: string;
    beforeEach(async () => {
      outside = await mkdtemp(join(tmpdir(), 'checkride-exemplars-outside-'));
      await writeFile(join(outside, 'secret.md'), 'A sentence that is nobody\'s business.\n');
    });
    afterEach(async () => { await rm(outside, { recursive: true, force: true }); });

    test('an exemplars directory that is a symlink out of the repo is refused, unlisted', async () => {
      await mkdir(join(dir, 'docs'), { recursive: true });
      await symlink(outside, join(dir, 'docs', 'voice'));
      const outcome = missingExemplarsOutcome(vale, dir);
      expect(outcome?.ok).toBe(false);
      expect(outcome?.exit_code).toBe(1);
      expect(outcome?.refusal).toBe('the `prose` slot names `docs/voice` as its voice exemplars, and that path resolves outside the repository');
      expect(outcome?.stderr).not.toContain('secret');
    });

    test('a parent directory that is a symlink out of the repo is refused the same way', async () => {
      await mkdir(join(outside, 'voice'));
      await writeFile(join(outside, 'voice', 'sample.md'), 'Prose.\n');
      await symlink(outside, join(dir, 'docs'));
      expect(missingExemplarsOutcome(vale, dir)?.stderr).toContain('that path resolves outside the repository');
    });

    test('an exemplar file that is a symlink out of the repo is no exemplar, and no fault: it is passed over', async () => {
      await mkdir(join(dir, 'docs', 'voice'), { recursive: true });
      await symlink(join(outside, 'secret.md'), join(dir, 'docs', 'voice', 'linked.md'));
      const alone = missingExemplarsOutcome(vale, dir);
      expect(alone?.refusal).toBe('the `prose` slot names `docs/voice` as its voice exemplars, and that path has no files in it');
      expect(alone?.stderr).not.toContain('linked.md');
      await writeFile(join(dir, 'docs', 'voice', 'sample.md'), 'A sentence in my own voice.\n');
      expect(missingExemplarsOutcome(vale, dir)).toBeNull();
    });

    test('a link to a directory outside is ignored as any directory is, beside a real file or alone', async () => {
      await mkdir(join(dir, 'docs', 'voice'), { recursive: true });
      await symlink(outside, join(dir, 'docs', 'voice', 'elsewhere'));
      expect(missingExemplarsOutcome(vale, dir)?.stderr).toContain('has no files in it');
      await writeFile(join(dir, 'docs', 'voice', 'sample.md'), 'A sentence in my own voice.\n');
      expect(missingExemplarsOutcome(vale, dir)).toBeNull();
    });

    test('a link to the repository root is a directory inside the repo, and ignored as one', async () => {
      await mkdir(join(dir, 'docs', 'voice'), { recursive: true });
      await writeFile(join(dir, 'docs', 'voice', 'sample.md'), 'A sentence in my own voice.\n');
      await symlink(dir, join(dir, 'docs', 'voice', 'root'));
      expect(missingExemplarsOutcome(vale, dir)).toBeNull();
    });

    test('an exemplars path that is a link to the repository root is inside it', async () => {
      await writeFile(join(dir, 'sample.md'), 'A sentence in my own voice.\n');
      await mkdir(join(dir, 'docs'));
      await symlink(dir, join(dir, 'docs', 'voice'));
      expect(missingExemplarsOutcome(vale, dir)).toBeNull();
    });

    test('an exemplar file that is a symlink to a file inside the repo is an anchor', async () => {
      await mkdir(join(dir, 'docs', 'voice'), { recursive: true });
      await writeFile(join(dir, 'README.md'), 'A sentence in my own voice.\n');
      await symlink(join(dir, 'README.md'), join(dir, 'docs', 'voice', 'readme.md'));
      expect(missingExemplarsOutcome(vale, dir)).toBeNull();
    });

    test('an exemplars directory that is a symlink to a directory inside the repo works', async () => {
      await mkdir(join(dir, 'voice'), { recursive: true });
      await mkdir(join(dir, 'docs'), { recursive: true });
      await writeFile(join(dir, 'voice', 'sample.md'), 'A sentence in my own voice.\n');
      await symlink(join(dir, 'voice'), join(dir, 'docs', 'voice'));
      expect(missingExemplarsOutcome(vale, dir)).toBeNull();
    });

    test('a link to nothing and a link to a directory are not anchors', async () => {
      await mkdir(join(dir, 'docs', 'voice'), { recursive: true });
      await mkdir(join(dir, 'drafts'));
      await symlink(join(dir, 'gone.md'), join(dir, 'docs', 'voice', 'gone.md'));
      await symlink(join(dir, 'drafts'), join(dir, 'docs', 'voice', 'drafts'));
      expect(missingExemplarsOutcome(vale, dir)?.stderr).toContain('has no files in it');
    });

    test('the repository root is a directory inside itself', async () => {
      await writeFile(join(dir, 'sample.md'), 'A sentence in my own voice.\n');
      const root = fakeAdapter({ name: 'vale', slot: 'prose', options: { prose: { exemplars: '.' } } });
      expect(missingExemplarsOutcome(root, dir)).toBeNull();
    });

    test('a target reads its exemplars from its own root, contained by the repository and not the target', async () => {
      await mkdir(join(dir, 'pkg', 'docs'), { recursive: true });
      await mkdir(join(dir, 'voice'));
      await writeFile(join(dir, 'voice', 'sample.md'), 'A sentence in my own voice.\n');
      await symlink(join(dir, 'voice'), join(dir, 'pkg', 'docs', 'voice'));
      expect(missingExemplarsOutcome(vale, join(dir, 'pkg'), dir)).toBeNull();
      expect(missingExemplarsOutcome(vale, join(dir, 'pkg'))?.stderr).toContain('that path resolves outside the repository');
    });
  });

  test('the default runner runs the pre-flight, so the tool never spawns', async () => {
    // The wiring, not the helper: no injected runner, so `runChecks` reaches the
    // real `defaultRunner`. If the pre-flight ever stopped gating the spawn, the
    // argv below would run, exit 0, and turn the slot green — a loud miss.
    const adapter = fakeAdapter({
      name: 'vale', slot: 'prose', options: { prose: { exemplars: 'docs/voice' } }, outputFile: 'prose.json',
      args: ['-e', 'console.log("SPAWNED")'],
    });
    const result = await runChecks({
      cwd: dir, slots: [{ name: 'prose' }], adapters: [adapter], config: null,
      json: true, stdout: sink().out, stderr: sink().out,
    });
    expect(result.exitCode).toBe(1);
    expect(result.summary.checks.find((c) => c.name === 'prose')).toMatchObject({ ok: false });
    expect(result.summary.checks.find((c) => c.name === 'prose')).not.toHaveProperty('argv');
    // The failure is persisted like any check output, so `triage` can read it.
    const persisted = await readFile(join(dir, '.check', 'prose.stderr.txt'), 'utf8');
    expect(persisted).toContain('voice exemplars');
  });

  test('a built-in that reaches no verdict prints its reason and keeps it beside the JSON artifact', async () => {
    // The real `security` path, fed the shape pnpm emits when the advisory
    // endpoint times out: exit 1, its own JSON `error` on stdout, silence on
    // stderr. A script file, not `-e`, so node never parses `--json` as its own.
    const payload = JSON.stringify({ error: { code: 23, message: 'The operation was aborted due to timeout' } });
    const fake = join(dir, 'fake-audit.mjs');
    await writeFile(fake, `console.log(${JSON.stringify(payload)}); process.exit(1);\n`);
    const adapter = fakeAdapter({
      name: 'pnpm-audit', slot: 'security', builtin: 'security', outputFile: 'security.json',
      command: process.execPath, args: [fake, '--json'],
    });
    const std = sink();
    const result = await runChecks({
      cwd: dir, slots: [{ name: 'security' }], adapters: [adapter], config: null,
      json: false, stdout: std.out, stderr: std.out,
    });
    expect(result.exitCode).toBe(1);
    expect(result.summary.checks.find((c) => c.name === 'security')).toMatchObject({
      ok: false, exit_code: -1, output_file: 'security.json',
    });
    // A built-in records no argv, though this one spawned a process of its own.
    expect(result.summary.checks.find((c) => c.name === 'security')).not.toHaveProperty('argv');
    // The terminal says why, not only that.
    expect(std.lines.join('')).toContain('could not complete: The operation was aborted due to timeout');
    // stdout won as the JSON artifact — and the stderr reason survives beside it.
    expect(JSON.parse(await readFile(join(dir, '.check', 'security.json'), 'utf8'))).toMatchObject({ error: { code: 23 } });
    expect(await readFile(join(dir, '.check', 'security.stderr.txt'), 'utf8')).toContain('check-security:');
  });
});

/** A runner that records the `base` each check was handed. */
function baseRecorder(): { runner: CheckRunner; seen: (string | undefined)[] } {
  const seen: (string | undefined)[] = [];
  const runner: CheckRunner = (_r, ctx) => {
    seen.push(ctx.base);
    return Promise.resolve({ ok: true, exit_code: 0, stdout: '', stderr: '' });
  };
  return { runner, seen };
}

describe.skipIf(!gitAvailable)('runChecks --changed base', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'checkride-base-'));
    gitIn(dir, 'init', '-q', '-b', 'main');
    await writeFile(join(dir, 'a.txt'), 'a\n');
    gitIn(dir, 'add', '.');
    gitIn(dir, 'commit', '-q', '-m', 'one');
    gitIn(dir, 'branch', 'develop');
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const slots = [{ name: 'test' }];
  const adapters = [fakeAdapter({ name: 'vitest', slot: 'test', changedArgs: ['--changed', '{base}'] })];

  test('the runner gets the named base, then the config’s, then origin/main', async () => {
    gitIn(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const run = async (extra: { base?: { ref: string; from: string }; config?: { changedBase: string } }): Promise<(string | undefined)[]> => {
      const { runner, seen } = baseRecorder();
      await runChecks({ cwd: dir, slots, adapters, config: extra.config ?? null, runner, changed: true, json: true, stdout: sink().out, stderr: sink().out, ...(extra.base ? { base: extra.base } : {}) });
      return seen;
    };
    expect(await run({ base: { ref: 'develop', from: '--base' }, config: { changedBase: 'main' } })).toEqual(['develop']);
    expect(await run({ config: { changedBase: 'main' } })).toEqual(['main']);
    expect(await run({})).toEqual(['origin/main']);
  });

  /**
   * A check `--changed` pointed at part of its files didn't read the rest, so
   * a key it didn't report may sit in one of them: it counts toward no
   * "a full run would prune" note (#21).
   */
  /** What a `--changed` lint run over the two-key baseline prints on stderr, its adapter given `changedArgs`. */
  const changedNote = async (changedArgs: string[]): Promise<string> => {
    const std = sink();
    await runChecks({
      cwd: dir, slots: [{ name: 'lint' }], adapters: [fakeAdapter({ name: 'oxlint', slot: 'lint', outputFile: 'lint.json', changedArgs })],
      config: null, changed: true, base: { ref: 'develop', from: '--base' }, runner: lintRunner([['a.ts', 'no-x', 'bad']]),
      baseline: { schema_version: 1, slots: { lint: [KEY_A, KEY_B] } },
      json: false, stdout: sink().out, stderr: std.out,
    });
    return std.lines.join('');
  };

  test('a check whose changedArgs narrowed it counts toward no prunable keys', async () => {
    expect(await changedNote(['--since={base}'])).not.toContain('a full run would prune');
    expect(await changedNote([])).toContain('because a run with --changed sees only part of the pipeline; a full run would prune at least 1');
  });

  test('off --changed, the runner gets no base', async () => {
    const { runner, seen } = baseRecorder();
    await runChecks({ cwd: dir, slots, adapters, config: { changedBase: 'develop' }, runner, json: true, stdout: sink().out, stderr: sink().out });
    expect(seen).toEqual([undefined]);
  });

  test('a defaulted origin/main that doesn’t resolve falls back to HEAD, with a warning (F26)', async () => {
    const { runner, seen } = baseRecorder();
    const err = sink();
    const result = await runChecks({ cwd: dir, slots, adapters, config: null, runner, changed: true, json: true, stdout: sink().out, stderr: err.out });
    expect(seen).toEqual(['HEAD']);
    expect(result.exitCode).toBe(0);
    expect(err.lines.join('')).toContain("--changed: origin/main doesn't resolve, so changes are measured from HEAD");
  });

  test('a configured base that doesn’t resolve throws before the run writes anything (F26)', async () => {
    const { runner, seen } = baseRecorder();
    await expect(
      runChecks({ cwd: dir, slots, adapters, config: { changedBase: 'nope' }, runner, changed: true, json: true, stdout: sink().out, stderr: sink().out }),
    ).rejects.toThrow("config changedBase 'nope' doesn't name a commit");
    expect(seen).toEqual([]);
    expect(existsSync(join(dir, '.check'))).toBe(false);
  });

  test('a changedBase that isn’t a non-empty string is a config error, --changed or not', async () => {
    for (const changedBase of ['', 7]) {
      // oxlint-disable-next-line no-await-in-loop -- shared cwd; sequential keeps each rejection attributable.
      await expect(
        runChecks({ cwd: dir, slots, adapters, config: { changedBase } as never, runner: baseRecorder().runner, json: true, stdout: sink().out, stderr: sink().out }),
      ).rejects.toThrow('changedBase must be a non-empty string');
    }
  });
});

/**
 * F11 and F12 through the real runner and a real spawn, with `PATH` held to
 * one scratch directory: a stand-in `shellcheck` there leaves a mark when it
 * runs, so a test can tell a refusal that fell back to it from one that
 * didn't. The chain is a Node-free pack's, mise then `PATH` (R6.1).
 */
describe('the default runner resolves a tool through its pin chain', () => {
  let root: string;
  let repo: string;
  let ran: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'checkride-pin-runner-'));
    repo = join(root, 'repo');
    ran = join(root, 'ran');
    const bin = join(root, 'bin');
    await mkdir(repo, { recursive: true });
    await mkdir(bin);
    await writeFile(join(bin, 'shellcheck'), `#!/bin/sh\necho ran > "${ran}"\necho '[]'\n`);
    await chmod(join(bin, 'shellcheck'), 0o755);
    vi.stubEnv('PATH', bin);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  const shellcheck = fakeAdapter({ name: 'shellcheck', slot: 'lint', command: 'pnpm', args: ['exec', 'shellcheck', '-f', 'json1', 'run.sh'] });
  const resolved: ResolvedCheck = { slot: 'lint', optIn: false, adapter: shellcheck, skip: null };
  const context = (requirePins: boolean): Parameters<CheckRunner>[1] => ({
    cwd: repo, changed: false, scratch: '.check', pm: 'pnpm', repo, pins: ['mise', 'path'], requirePins,
  });

  test('F12: a tool nothing pins runs from PATH, and records argv and pin_source path', async () => {
    const outcome = await defaultRunner(resolved, context(false));
    expect(outcome).toMatchObject({ ok: true, exit_code: 0, argv: ['shellcheck', '-f', 'json1', 'run.sh'], pin_source: 'path' });
    expect(outcome).not.toHaveProperty('tool_version');
    expect(existsSync(ran)).toBe(true);
  });

  test('F12 under requirePins: the same tool fails with the mise use hint, and never runs', async () => {
    const outcome = await defaultRunner(resolved, context(true));
    expect(outcome).toMatchObject({ ok: false, exit_code: 1 });
    expect(outcome.stderr).toContain('shellcheck is not pinned; pin it with: mise use shellcheck@<version>');
    expect(outcome).not.toHaveProperty('argv');
    expect(existsSync(ran)).toBe(false);
  });

  test('F11: a tool mise.toml pins fails naming mise when mise is not on PATH, and never runs the PATH copy', async () => {
    await writeFile(join(repo, 'mise.toml'), '[tools]\nshellcheck = "0.11.0"\n');
    const outcome = await defaultRunner(resolved, context(false));
    expect(outcome).toMatchObject({ ok: false, exit_code: 1 });
    expect(outcome.stderr).toContain("`mise` isn't on PATH");
    expect(outcome).not.toHaveProperty('argv');
    expect(outcome).not.toHaveProperty('pin_source');
    expect(existsSync(ran)).toBe(false);
  });
});

/**
 * F42 through the real runner: `terraform validate` reads what `terraform
 * init` installs under `.terraform/`, so without that directory the check
 * fails naming `init -backend=false` for the CLI the repo runs, and nothing
 * spawns. Stand-in CLIs on a scratch `PATH` leave a mark when they run.
 */
describe('the default runner fails terraform validate before init (F42)', () => {
  let root: string;
  let repo: string;
  let ran: string;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'checkride-tf-setup-'));
    repo = join(root, 'repo');
    ran = join(root, 'ran');
    const bin = join(root, 'bin');
    await mkdir(repo, { recursive: true });
    await mkdir(bin);
    for (const cli of ['terraform', 'tofu']) {
      // oxlint-disable-next-line no-await-in-loop -- two stand-ins, written once per case.
      await writeFile(join(bin, cli), `#!/bin/sh\necho ${cli} > "${ran}"\necho '{"valid":true,"diagnostics":[]}'\n`);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await chmod(join(bin, cli), 0o755);
    }
    vi.stubEnv('PATH', bin);
    vi.stubEnv('TF_DATA_DIR', '');
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  const validate = PACKS.terraform.adapters.find((a) => a.name === 'terraform-validate') ?? null;
  const resolved: ResolvedCheck = { slot: 'types', optIn: false, adapter: validate, skip: null };
  const at = (): Parameters<CheckRunner>[1] => ({ cwd: repo, repo, changed: false, scratch: '.check', pm: 'pnpm', pins: PACKS.terraform.pins });

  test('without .terraform/, it fails naming terraform init -backend=false, and nothing runs', async () => {
    const outcome = await defaultRunner(resolved, at());
    expect(outcome).toMatchObject({ ok: false, exit_code: 1 });
    expect(outcome.stderr).toContain('terraform-validate reads .terraform/, which `terraform init -backend=false` writes');
    expect(outcome).not.toHaveProperty('argv');
    expect(existsSync(ran)).toBe(false);
  });

  test('where the repo runs OpenTofu, it names tofu init', async () => {
    await writeFile(join(repo, '.opentofu-version'), 'latest:^1.6\n');
    const outcome = await defaultRunner(resolved, at());
    expect(outcome.stderr).toContain('`tofu init -backend=false`');
    expect(existsSync(ran)).toBe(false);
  });

  test('once init has run, validate spawns the CLI', async () => {
    await mkdir(join(repo, '.terraform'));
    const outcome = await defaultRunner(resolved, at());
    expect(outcome).toMatchObject({ ok: true, exit_code: 0, argv: ['terraform', 'validate', '-json'], pin_source: 'path' });
    expect(await readFile(ran, 'utf8')).toBe('terraform\n');
  });

  test('TF_DATA_DIR moves the directory it looks for', async () => {
    vi.stubEnv('TF_DATA_DIR', 'state/tf');
    await mkdir(join(repo, '.terraform'));
    const missing = await defaultRunner(resolved, at());
    expect(missing.stderr).toContain('terraform-validate reads state/tf/');
    await mkdir(join(repo, 'state', 'tf'), { recursive: true });
    expect(await defaultRunner(resolved, at())).toMatchObject({ ok: true });
  });
});

/** A bare resolved check at `order`, all `waveIndexes` reads. */
function checkAt(order: ResolvedCheck['order']): ResolvedCheck {
  return { slot: 'x', optIn: false, adapter: null, skip: null, ...(order !== undefined ? { order } : {}) };
}

describe('waveIndexes', () => {
  test('numbers each check by the wave it runs in: firsts, each order value, each single alone, then lasts', () => {
    expect(waveIndexes([checkAt('first'), checkAt('first'), checkAt(1), checkAt(1), checkAt(2), checkAt('single'), checkAt('single'), checkAt('last')])).toEqual([0, 0, 1, 1, 2, 3, 4, 5]);
    expect(waveIndexes([checkAt(undefined), checkAt('any')])).toEqual([0, 0]);
    expect(waveIndexes([])).toEqual([]);
  });
});
