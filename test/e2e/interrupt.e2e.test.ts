import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, '..', '..', 'dist', 'cli.js');

/** One `ps` line for `pid`: pid, parent, group, state and command, or a note that it is gone. */
function psLine(pid: string): string {
  try {
    return execFileSync('ps', ['-o', 'pid=,ppid=,pgid=,stat=,command=', '-p', pid], { encoding: 'utf8' }).trim();
  } catch {
    return `(${pid}: gone)`;
  }
}

/**
 * What `ps` says about `pid` and its parent, for a failure message: state (a
 * `Z` is a zombie, which `kill(pid, 0)` still counts as alive), parent, group
 * and command. The race this guards has failed twice on CI and never locally,
 * so the next failure has to carry its own evidence.
 */
function processReport(pid: number): string {
  const self = psLine(String(pid));
  const parent = self.startsWith('(') ? '' : (self.split(/\s+/u)[1] ?? '');
  return `check: ${self}${parent === '' ? '' : `\nits parent: ${psLine(parent)}`}`;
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

/**
 * The physical half of interrupt safety (the logical half — never ratchet the
 * baseline on a partial run — is covered in the orchestrator unit tests): a run
 * killed mid-flight must leave `.check/` either previous-run-consistent or
 * absent, never torn, and the committed baseline byte-identical. Gate consumers
 * (plumbbob's checkpoint, CI) parse `summary.json` on the next run; a
 * half-written file would turn our crash into their correctness bug.
 */
/** Config with one custom check; `links` disabled so it is the only check. */
function config(slowArgs: string): string {
  return JSON.stringify({
    checks: {
      links: false,
      slow: { command: 'node', args: ['-e', slowArgs] },
    },
  });
}

describe('interrupted run', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-e2e-kill-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  /** Start the CLI, wait for the marker the slow check writes, SIGKILL it. */
  async function runAndKill(): Promise<void> {
    const marker = join(dir, '.started');
    const proc = spawn(process.execPath, [CLI], { cwd: dir, stdio: 'ignore' });
    const exited = new Promise<void>((resolve) => { proc.on('close', () => { resolve(); }); });
    const deadline = Date.now() + 15_000;
    while (!existsSync(marker) && Date.now() < deadline) {
      // oxlint-disable-next-line no-await-in-loop -- poll loop awaiting a filesystem marker before signalling the process.
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(existsSync(marker)).toBe(true);
    proc.kill('SIGKILL');
    await exited;
  }

  const SLOW = 'require("fs").writeFileSync(".started","1");setTimeout(()=>{},60000)';

  test('kill mid-run: summary.json stays previous-run-consistent, baseline untouched', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'victim' }));
    const baseline = `${JSON.stringify({ schema_version: 1, slots: { lint: ['a.ts:no-x:bad'] } }, null, 2)}\n`;
    await writeFile(join(dir, 'checkride.baseline.json'), baseline);

    // Run 1: the custom check exits 0 — a complete green run.
    await writeFile(join(dir, 'checkride.config.json'), config('process.exit(0)'));
    const first = spawn(process.execPath, [CLI], { cwd: dir, stdio: 'ignore' });
    await new Promise<void>((resolve) => { first.on('close', () => { resolve(); }); });
    const summaryPath = join(dir, '.check', 'summary.json');
    const before = await readFile(summaryPath, 'utf8');
    expect((JSON.parse(before) as { ok: boolean }).ok).toBe(true);

    // Run 2: the check hangs; kill the CLI while it is mid-run.
    await writeFile(join(dir, 'checkride.config.json'), config(SLOW));
    await runAndKill();

    // Previous-run-consistent: the summary is byte-identical to run 1, the
    // baseline byte-identical to what was committed. Nothing half-written.
    expect(await readFile(summaryPath, 'utf8')).toBe(before);
    expect(await readFile(join(dir, 'checkride.baseline.json'), 'utf8')).toBe(baseline);
  });

  test('kill on a first run: summary.json is absent, not torn', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'victim' }));
    await writeFile(join(dir, 'checkride.config.json'), config(SLOW));
    await runAndKill();
    expect(existsSync(join(dir, '.check', 'summary.json'))).toBe(false);
  });
});

/**
 * The forwarding half of interrupt safety (step 19): checks run in their own
 * detached process groups (so the timeout kill can reap grandchildren), which
 * also means a terminal's Ctrl-C never reaches them. The CLI must forward the
 * fatal signal — group-killing every in-flight check tree — and then die by the
 * signal's default disposition (re-raise, not `process.exit`), so the shell
 * sees the conventional signal death and the 0/1/2 exit contract stays
 * signal-free. Without forwarding, the CLI dies instantly and the check's
 * whole tree survives as orphans — the grandchild assertion below.
 */
describe('signal forwarding (SIGINT, SIGTERM, SIGHUP, SIGQUIT)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-e2e-sig-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  // SIGHUP is a closed terminal or a dropped SSH session; SIGQUIT is Ctrl-\\.
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const) {
    test(`${signal} mid-run reaps the check's grandchild; the CLI re-raises promptly`, async () => {
      // The check is a wrapper that spawns a long-lived grandchild (the step-9
      // pattern): the grandchild records its pid, both hang until killed. It
      // prints a line first, so its capture is there to be written as it dies.
      const pidFile = join(dir, 'gc.pid');
      await writeFile(
        join(dir, 'gc.js'),
        `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`,
      );
      await writeFile(
        join(dir, 'wrap.js'),
        `console.log('partial'); require('node:child_process').spawn(process.execPath, [${JSON.stringify(join(dir, 'gc.js'))}], { stdio: 'ignore' }); setInterval(() => {}, 1000);`,
      );
      await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'victim' }));
      await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({
        checks: { links: false, slow: { command: 'node', args: [join(dir, 'wrap.js')] } },
      }));

      const proc = spawn(process.execPath, [CLI], { cwd: dir, stdio: 'ignore' });
      const exited = new Promise<{ code: number | null; sig: string | null }>((resolve) => {
        proc.on('close', (code, sig) => { resolve({ code, sig }); });
      });

      const deadline = Date.now() + 15_000;
      while (!existsSync(pidFile) && Date.now() < deadline) {
        // oxlint-disable-next-line no-await-in-loop -- poll loop awaiting a filesystem marker before signalling the process.
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(existsSync(pidFile)).toBe(true);
      const gcPid = Number(await readFile(pidFile, 'utf8'));

      proc.kill(signal);
      // Prompt: cooperative children die on the forwarded SIGTERM well inside
      // the grace window; a CLI that hung on cleanup would ride the check's
      // 60s hang into this deadline instead.
      const outcome = await Promise.race([
        exited,
        new Promise<'hung'>((resolve) => setTimeout(() => { resolve('hung'); }, 20_000)),
      ]);
      expect(outcome).not.toBe('hung');
      const { code, sig } = outcome as { code: number | null; sig: string | null };
      // Death by the re-raised signal's default disposition, not process.exit:
      // the parent sees the signal, and a shell would report 128+n (130/143).
      expect(sig).toBe(signal);
      expect(code).toBe(null);
      // It wrote nothing as it died, half-written temp files included.
      expect(await readdir(join(dir, '.check'))).toEqual([]);

      await new Promise((r) => setTimeout(r, 300)); // let the group signal propagate to the grandchild
      const alive = isAlive(gcPid);
      if (alive) process.kill(gcPid, 'SIGKILL'); // safety net: never leak the orphan if this regresses
      expect(alive).toBe(false);
    });
  }
});

/** After the run is gone, its check must be too: wait for a SIGKILL to land, then probe. */
async function expectReaped(checkPid: number): Promise<void> {
  await new Promise((r) => setTimeout(r, 300));
  const alive = isAlive(checkPid);
  if (alive) process.kill(checkPid, 'SIGKILL'); // never leak the orphan if this regresses
  expect(alive).toBe(false);
}

/**
 * One stop can arrive twice: a package manager that keeps its script in its
 * own process group and also passes signals on (pnpm 11.17) delivers the
 * group's SIGTERM and then its own copy. The check below ignores SIGTERM, so
 * only a finished reap (the grace, then SIGKILL) or the repeat's SIGKILL
 * stops it. A CLI that died at the second signal would leave it running.
 */
describe('a fatal signal that arrives twice', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-e2e-twice-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  async function startStubbornRun(): Promise<{ proc: ReturnType<typeof spawn>; exited: Promise<string | null>; checkPid: number }> {
    const pidFile = join(dir, 'stubborn.pid');
    await writeFile(join(dir, 'stubborn.js'), `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'victim' }));
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({
      checks: { links: false, stubborn: { command: 'node', args: [join(dir, 'stubborn.js')] } },
    }));
    const proc = spawn(process.execPath, [CLI], { cwd: dir, stdio: 'ignore' });
    const exited = new Promise<string | null>((resolve) => { proc.on('close', (_code, sig) => { resolve(sig); }); });
    return { proc, exited, checkPid: await pidIn(pidFile) };
  }

  test('a forwarded copy is the same stop: the reap runs to its end, and the check is gone', async () => {
    const { proc, exited, checkPid } = await startStubbornRun();
    proc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 50));
    proc.kill('SIGTERM');
    expect(await exited).toBe('SIGTERM');
    await expectReaped(checkPid);
  }, 30_000);

  test('a later repeat is an impatient stop: the run dies at once, and SIGKILLs the check first', async () => {
    const { proc, exited, checkPid } = await startStubbornRun();
    const start = Date.now();
    proc.kill('SIGINT');
    await new Promise((r) => setTimeout(r, 1000));
    proc.kill('SIGINT');
    expect(await exited).toBe('SIGINT');
    expect(Date.now() - start).toBeLessThan(4000); // well inside the 5 s grace the first stop would wait out
    await expectReaped(checkPid);
  }, 30_000);
});

/** Poll for `file`, and read the pid a script wrote into it. */
async function pidIn(file: string): Promise<number> {
  const deadline = Date.now() + 20_000;
  while (!existsSync(file) && Date.now() < deadline) {
    // oxlint-disable-next-line no-await-in-loop -- poll loop awaiting a filesystem marker.
    await new Promise((r) => setTimeout(r, 50));
  }
  expect(existsSync(file)).toBe(true);
  return Number(await readFile(file, 'utf8'));
}

describe('a reader that stops reading', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-e2e-pipe-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  test('stderr closed after the first line: the run still finishes, writes its summary and exits 0', async () => {
    // `checkride 2>&1 | head -1`: the reader takes one line and goes. The next
    // status line used to throw EPIPE, which killed the run before it wrote
    // anything and left the check below running.
    const done = join(dir, 'done');
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'victim' }));
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({
      checks: {
        links: false,
        quick: { command: 'node', args: ['-e', ''], order: 1 },
        slow: { command: 'node', args: ['-e', `setTimeout(() => { require('node:fs').writeFileSync(${JSON.stringify(done)}, '1'); }, 600)`], order: 2 },
      },
    }));
    const proc = spawn(process.execPath, [CLI], { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] });
    const exited = new Promise<number | null>((resolve) => { proc.on('close', (code) => { resolve(code); }); });
    proc.stderr.once('data', () => { proc.stderr.destroy(); });
    expect(await exited).toBe(0);
    expect(existsSync(done)).toBe(true);
    const summary = JSON.parse(await readFile(join(dir, '.check', 'summary.json'), 'utf8')) as { ok: boolean; checks_run: number };
    expect(summary).toMatchObject({ ok: true, checks_run: 2 });
  }, 30_000);

  test('--json larger than a pipe buffer reaches a slow reader whole', async () => {
    // 400 trivial checks make a summary well past 64 KiB, the size at which an
    // exit before the flush used to cut the JSON off mid-string.
    const checks: Record<string, unknown> = { links: false };
    for (let i = 0; i < 400; i++) checks[`c${i}`] = { command: 'node', args: ['-e', ''], description: `trivial check number ${i}, padded so each row is a few hundred bytes of summary`, order: 'first' };
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'victim' }));
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ checks, concurrency: 8 }));
    const proc = spawn(process.execPath, [CLI, '--json'], { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    proc.stdout.pause();
    proc.stdout.on('data', (chunk: Buffer) => { chunks.push(chunk); });
    // The reader starts late: everything past the pipe's buffer is still queued in the CLI when it is ready to exit.
    proc.on('exit', () => { setTimeout(() => { proc.stdout.resume(); }, 200); });
    setTimeout(() => { proc.stdout.resume(); }, 20_000);
    const code = await new Promise<number | null>((resolve) => { proc.on('close', (c) => { resolve(c); }); });
    const text = Buffer.concat(chunks).toString('utf8');
    expect(code).toBe(0);
    expect(text.length).toBeGreaterThan(100_000);
    const parsed = JSON.parse(text) as { checks: unknown[] };
    expect(parsed.checks.length).toBeGreaterThanOrEqual(400);
    expect(text).toBe(await readFile(join(dir, '.check', 'summary.json'), 'utf8'));
  }, 120_000);
});

describe('a signal to a command that starts a run of its own', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-e2e-outer-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  for (const { command, check, again } of [
    { command: 'gate', check: 'a check', again: false },
    { command: 'triage', check: 'a check', again: false },
    // The run gives a check that ignores SIGTERM its grace before the SIGKILL, so the command has to give the run longer.
    { command: 'gate', check: 'a stubborn check', again: false },
    { command: 'triage', check: 'a stubborn check', again: false },
    // An impatient second signal ends the command at once, and the run it already told still ends its check.
    { command: 'gate', check: 'a stubborn check', again: true },
    { command: 'triage', check: 'a stubborn check', again: true },
  ] as const) {
    test(`SIGTERM${again ? ', twice,' : ''} to ${command} reaps the run it started, and ${check} of that run`, async () => {
      // A harness that kills a slow hook signals the hook's process alone. The
      // run it started is a tree of its own, so it has to be told.
      const pidFile = join(dir, 'slow.pid');
      const deaf = check === 'a stubborn check' ? "process.on('SIGTERM', () => {}); " : '';
      await writeFile(join(dir, 'slow.js'), `${deaf}require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
      await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'victim', scripts: { check: `node ${JSON.stringify(CLI)}` } }));
      await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({
        checks: { links: false, slow: { command: 'node', args: [join(dir, 'slow.js')] } },
      }));
      const proc = spawn(process.execPath, [CLI, command], { cwd: dir, stdio: 'ignore' });
      const exited = new Promise<{ code: number | null; sig: string | null }>((resolve) => { proc.on('close', (code, sig) => { resolve({ code, sig }); }); });
      const slowPid = await pidIn(pidFile);

      proc.kill('SIGTERM');
      if (again) {
        await new Promise((r) => setTimeout(r, 1500));
        proc.kill('SIGTERM');
      }
      const outcome = await Promise.race([exited, new Promise<'hung'>((resolve) => setTimeout(() => { resolve('hung'); }, 25_000))]);
      expect(outcome).not.toBe('hung');
      expect((outcome as { sig: string | null }).sig).toBe('SIGTERM');

      // A command that died at once leaves its run to give the check its grace. Otherwise the run is over by now.
      const deadline = Date.now() + (again ? 15_000 : 500);
      while (isAlive(slowPid) && Date.now() < deadline) {
        // oxlint-disable-next-line no-await-in-loop -- poll until the inner run has ended its check.
        await new Promise((r) => setTimeout(r, 50));
      }
      const alive = isAlive(slowPid);
      const report = alive ? processReport(slowPid) : '';
      if (alive) process.kill(slowPid, 'SIGKILL'); // never leak the orphan if this regresses
      expect(alive, report).toBe(false);
    }, 60_000);
  }
});
