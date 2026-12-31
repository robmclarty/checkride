/**
 * Contract: what the gate's three verdicts mean (docs/contract.md §CLI).
 *
 * `gate` sits outside the 0/1/2 split because it answers a harness's hook
 * protocol, and the exit codes there are already pinned by
 * `./exit-codes.contract.test.ts` and `./flags.contract.test.ts`. What this file
 * locks is the *distinction the body carries*, which is what an agent acts on:
 *
 *   green            — checks ran, all passed.
 *   red              — checks ran, some failed; `.check/` describes this run,
 *                      and the agent's channel carries this run's digest.
 *   could not run    — the package manager refused to start the script. NOTHING
 *                      ran, no artifact was written, and no code change clears it.
 *                      Blocks when the repo can fix it (a missing `check`
 *                      script); stands down, loudly, when only the environment
 *                      can (an `engines` pin the hook's Node fails).
 *
 * The third exists because a launch refusal is invisible in the status code —
 * pnpm answers an `engines.node` mismatch with exit 1, exactly as a failing test
 * does. Reported as red, that produced a permanent red pointing at a
 * `summary.json` no run had written, in every repo whose contributors' default
 * Node differs from the pin. Since agent harnesses run hooks in a non-login
 * shell, that is the common case rather than the rare one.
 *
 * A change that breaks one of these tests is a breaking change: it needs a
 * "Contract" entry in CHANGELOG.md, not a quiet edit here.
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { CLAUDE_SETTINGS_FILE, runHooks } from '../../src/agent-setup/index.js';
import type { GateSpawn } from '../../src/gate.js';
import { DIRTY_MARKER, runGate } from '../../src/gate.js';
import type { PinEnv } from '../../src/node-pin.js';

function capture(): { write: (text: string) => boolean; text: () => string } {
  let text = '';
  return { write: (s: string) => ((text += s), true), text: () => text };
}

/** A spawn that prints what a refusing pnpm prints, and exits as pnpm does: 1. */
const refusing: GateSpawn = (_command, _args, opts) => {
  opts.stderr.write('[ERR_PNPM_UNSUPPORTED_ENGINE] Unsupported environment\nExpected version: >=22 <23\nGot: v24.9.0\n');
  return Promise.resolve(1);
};

/** A check script that failed before checkride wrote anything, as `tsc --build && checkride` does. */
const failing: GateSpawn = (_command, _args, opts) => {
  opts.stderr.write('src/a.ts(3,1): error TS2345\n');
  return Promise.resolve(1);
};

/** What a red `--digest` run leaves in `.check/digest.md`. */
const DIGEST = "# checkride failure digest\n\n1 of 1 check(s) failed.\n\n## types — tsc\n\n- src/a.ts(3,1): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.\n";

/**
 * A spawn that fails a check the ordinary way: the run writes its summary in
 * `dir`, and its digest when given one, as `--digest` makes it.
 */
function failingRun(dir: string, digest: string | null): GateSpawn {
  return async (_command, _args, opts) => {
    opts.stderr.write('  ✘ types\n');
    await mkdir(join(dir, '.check'), { recursive: true });
    const check = { name: 'types', adapter: 'tsc', description: 'types', ok: false, exit_code: 1, duration_ms: 10, output_file: null };
    const summary = { schema_version: 1, timestamp: new Date().toISOString(), ok: false, checks_run: 1, total_duration_ms: 10, checks: [check] };
    await writeFile(join(dir, '.check', 'summary.json'), JSON.stringify(summary));
    if (digest !== null) await writeFile(join(dir, '.check', 'digest.md'), digest);
    return 1;
  };
}

/** What pnpm prints for a `check` script whose shell finds no checkride, and exits as it does: 1. */
const noCheckride: GateSpawn = (_command, _args, opts) => {
  opts.stderr.write('$ checkride --strict --digest\nsh: checkride: command not found\n[ELIFECYCLE] Command failed.\n');
  return Promise.resolve(1);
};

/** A refusal the repo itself can clear, which is the half that still blocks. */
const noScript: GateSpawn = (_command, _args, opts) => {
  opts.stderr.write('ERR_PNPM_NO_SCRIPT  Missing script: check\n');
  return Promise.resolve(1);
};

/** A pin surface that finds nothing, so no alignment happens. */
function bare(over: Partial<PinEnv> = {}): PinEnv {
  return {
    exists: () => false,
    read: () => null,
    list: () => [],
    home: () => '/home/dev',
    running: () => '24.9.0',
    variable: () => undefined,
    ...over,
  };
}

describe('gate verdicts', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-gate-contract-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  /** Run a Cursor gate whose check can't start, under `env`, and return its stdout. */
  async function cursorStandDown(env: Record<string, string>): Promise<string> {
    const stdout = capture();
    const stderr = capture();
    const result = await runGate({
      cwd: dir, harness: 'cursor', spawn: refusing, stdout, stderr, pinEnv: bare(), env,
    });
    expect(result.exitCode).toBe(0);
    expect(result.green).toBe(false);
    // stderr carries it on every path, so a transcript always has the reason.
    expect(stderr.text()).toContain('could not run');
    return stdout.text();
  }

  test('a launch refusal is not a red, and does not name an artifact', async () => {
    const stdout = capture();
    const result = await runGate({ cwd: dir, spawn: refusing, stdout, stderr: capture(), pinEnv: bare() });
    const { systemMessage } = JSON.parse(stdout.text()) as { systemMessage: string };

    expect(result.refusal).not.toBeNull();
    expect(systemMessage).toContain('could not run');
    // The failure this replaces: sending a reader to a file this run never wrote.
    expect(systemMessage).not.toContain('.check/summary.json');
    expect(systemMessage).toContain('Nothing ran');
  });

  test('an ordinary failure is still a red, and names the artifact this run wrote', async () => {
    const stdout = capture();
    const result = await runGate({ cwd: dir, spawn: failingRun(dir, null), stdout, stderr: capture(), pinEnv: bare() });
    const { systemMessage, reason } = JSON.parse(stdout.text()) as { systemMessage: string; reason: string };

    expect(result.refusal).toBeNull();
    expect(systemMessage).toContain('checkride red');
    expect(reason).toContain('read .check/summary.json');
  });

  test.each(['claude', 'cursor'] as const)('%s blocks a wrapper that loses a failed check’s exit status', async (harness) => {
    const stdout = capture();
    const spawn: GateSpawn = async (...args) => {
      await failingRun(dir, DIGEST)(...args);
      return 0;
    };
    await mkdir(join(dir, '.check'));
    await writeFile(join(dir, DIRTY_MARKER), '');
    const result = await runGate({ cwd: dir, harness, spawn, stdout, stderr: capture(), pinEnv: bare(), ifDirty: true });
    expect(result).toMatchObject({ green: false, exitCode: harness === 'cursor' ? 0 : 2 });
    const body = JSON.parse(stdout.text()) as { reason?: string; followup_message?: string };
    expect(body.reason ?? body.followup_message).toContain(DIGEST.trimEnd());
    expect(existsSync(join(dir, DIRTY_MARKER))).toBe(true);
  });

  test('a wrapper that exits 0 after running no checks still owes a strict run', async () => {
    const stdout = capture();
    const spawn: GateSpawn = async () => {
      await mkdir(join(dir, '.check'));
      const summary = { schema_version: 1, timestamp: new Date().toISOString(), ok: true, checks_run: 0, total_duration_ms: 1, checks: [] };
      await writeFile(join(dir, '.check', 'summary.json'), JSON.stringify(summary));
      return 0;
    };
    const result = await runGate({ cwd: dir, spawn, stdout, stderr: capture(), pinEnv: bare() });
    expect(result).toMatchObject({ exitCode: 2, green: false });
    expect(stdout.text()).toContain('0 checks ran');
  });

  test('a missing or stale summary leaves the verdict to the wrapper', async () => {
    const gate = { cwd: dir, spawn: () => Promise.resolve(0), stdout: capture(), stderr: capture(), pinEnv: bare(), now: () => Date.now() + 60_000 };
    expect((await runGate(gate)).green).toBe(true);
    await runGate({ ...gate, spawn: failingRun(dir, DIGEST) });
    expect((await runGate(gate)).green).toBe(true);
  });

  test('the gate leaves a marker outside the repo alone, even if its directory becomes a link there during a run', async () => {
    const elsewhere = await mkdtemp(join(tmpdir(), 'checkride-elsewhere-'));
    try {
      await writeFile(join(elsewhere, '.dirty'), 'keep');
      const spawn: GateSpawn = async () => {
        await symlink(elsewhere, join(dir, '.check'));
        return 0;
      };
      const gate = { cwd: dir, spawn, stdout: capture(), stderr: capture(), pinEnv: bare() };
      const refused = { exitCode: 2, green: false, refusal: expect.stringContaining('a symlink on the way leads outside the repository') };
      expect(await runGate(gate)).toMatchObject(refused);
      expect(await runGate({ ...gate, ifDirty: true })).toMatchObject(refused);
      expect(await readFile(join(elsewhere, '.dirty'), 'utf8')).toBe('keep');
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  test('the gate leaves a marker that is a link itself alone', async () => {
    await mkdir(join(dir, '.check'));
    await writeFile(join(dir, 'notes'), 'keep');
    await symlink('../notes', join(dir, DIRTY_MARKER));
    const gate = { cwd: dir, spawn: () => Promise.resolve(0), stdout: capture(), stderr: capture(), pinEnv: bare(), ifDirty: true };
    expect(await runGate(gate)).toMatchObject({ exitCode: 2, green: false, refusal: expect.stringContaining('.dirty is a symlink') });
    expect(await readlink(join(dir, DIRTY_MARKER))).toBe('../notes');
    expect(await readFile(join(dir, 'notes'), 'utf8')).toBe('keep');
  });

  test.each(['before', 'during'])('the gate keeps a marker tracked %s a run where .check links', async (when) => {
    await mkdir(join(dir, 'reports'));
    await symlink('reports', join(dir, '.check'));
    const marker = join(dir, 'reports/.dirty');
    await writeFile(marker, 'mine');
    execFileSync('git', ['init', '-q'], { cwd: dir });
    const track = () => execFileSync('git', ['add', 'reports/.dirty'], { cwd: dir });
    if (when === 'before') track();
    const spawn: GateSpawn = () => {
      expect(when).toBe('during');
      track();
      return Promise.resolve(0);
    };
    const gate = { cwd: dir, spawn, stdout: capture(), stderr: capture(), pinEnv: bare(), ifDirty: true };
    expect(await runGate(gate)).toMatchObject({ exitCode: 2, green: false, refusal: expect.stringContaining('git tracks reports/.dirty') });
    expect(await readFile(marker, 'utf8')).toBe('mine');
  });

  test('the gate leaves a linked marker alone if git cannot list it', async () => {
    await mkdir(join(dir, 'reports'));
    await symlink('reports', join(dir, '.check'));
    await writeFile(join(dir, 'reports/.dirty'), 'mine');
    await writeFile(join(dir, '.git'), 'gitdir: /nowhere\n');
    const gate = { cwd: dir, spawn: () => Promise.resolve(0), stdout: capture(), stderr: capture(), pinEnv: bare(), ifDirty: true };
    expect(await runGate(gate)).toMatchObject({ exitCode: 2, green: false, refusal: expect.stringContaining('git cannot verify') });
    expect(await readFile(join(dir, 'reports/.dirty'), 'utf8')).toBe('mine');
  });

  test('a marker the hook cannot create in a nested repository does not excuse the gate', async () => {
    await mkdir(join(dir, 'reports/.git'), { recursive: true });
    await symlink('reports', join(dir, '.check'));
    const gate = { cwd: dir, spawn: () => Promise.resolve(0), stdout: capture(), stderr: capture(), pinEnv: bare(), ifDirty: true };
    expect(await runGate(gate)).toMatchObject({ exitCode: 2, green: false, refusal: expect.stringContaining('git cannot verify') });
    expect(existsSync(join(dir, 'reports/.dirty'))).toBe(false);
  });

  test.skipIf(process.getuid?.() === 0)('Claude blocks when a linked directory is read-only and the edit marker is missing', async () => {
    const reports = join(dir, 'reports');
    await mkdir(reports, { mode: 0o555 });
    await symlink('reports', join(dir, '.check'));
    const stdout = capture();
    const gate = { cwd: dir, spawn: () => Promise.resolve(0), stdout, stderr: capture(), pinEnv: bare() };
    try {
      expect(await runGate({ ...gate, ifDirty: true })).toMatchObject({ exitCode: 2, green: false });
      expect(JSON.parse(stdout.text())).toMatchObject({ decision: 'block', reason: expect.stringContaining('cannot create') });
      expect(await runGate({ ...gate, ifDirty: false })).toMatchObject({ ran: true, green: true });
      expect(await readdir(reports)).toEqual([]);
    } finally {
      await chmod(reports, 0o755);
    }
  });

  test.skipIf(process.getuid?.() === 0)('Cursor blocks when a local edit hook cannot create its marker directory', async () => {
    const hookCwd = join(dir, 'web');
    await mkdir(hookCwd, { mode: 0o555 });
    const stdout = capture();
    const gate = { cwd: dir, hookCwd, spawn: () => Promise.resolve(0), stdout, stderr: capture(), pinEnv: bare(), ifDirty: true };
    try {
      expect(await runGate({ ...gate, harness: 'cursor' })).toMatchObject({ exitCode: 0, green: false });
      expect(JSON.parse(stdout.text())).toMatchObject({ followup_message: expect.stringContaining(join(hookCwd, DIRTY_MARKER)) });
      expect(await readdir(hookCwd)).toEqual([]);
    } finally {
      await chmod(hookCwd, 0o755);
    }
    expect(await runGate(gate)).toMatchObject({ ran: false, green: true });
  });

  test('a `.check` that links to a directory of the repo gates as the directory itself does, and stays a link', async () => {
    await mkdir(join(dir, 'shared'));
    await symlink('shared', join(dir, '.check'));
    let ran = 0;
    const counted = (spawn: GateSpawn): GateSpawn => (...args) => ((ran += 1), spawn(...args));
    const gate = { cwd: dir, stdout: capture(), stderr: capture(), pinEnv: bare(), ifDirty: true };
    // Nothing was edited, so nothing runs.
    expect(await runGate({ ...gate, spawn: counted(failingRun(dir, DIGEST)) })).toMatchObject({ exitCode: 0, green: true });
    expect(ran).toBe(0);
    // A red run's digest reaches the agent, and the marker waits for a green one.
    await writeFile(join(dir, 'shared', '.dirty'), '');
    const stdout = capture();
    expect(await runGate({ ...gate, stdout, spawn: counted(failingRun(dir, DIGEST)) })).toMatchObject({ exitCode: 2, green: false });
    expect((JSON.parse(stdout.text()) as { reason: string }).reason).toContain(DIGEST.trimEnd());
    expect(await readdir(join(dir, 'shared'))).toContain('.dirty');
    await rm(join(dir, 'shared', 'summary.json'));
    expect(await runGate({ ...gate, spawn: counted(() => Promise.resolve(0)) })).toMatchObject({ exitCode: 0, green: true });
    expect(ran).toBe(2);
    expect(await readdir(join(dir, 'shared'))).not.toContain('.dirty');
    expect(await readlink(join(dir, '.check'))).toBe('shared');
  });

  test('a digest reached through a link is never relayed to the agent', async () => {
    const stdout = capture();
    const spawn: GateSpawn = async (...args) => {
      await failingRun(dir, null)(...args);
      await writeFile(join(dir, 'other.md'), 'unrelated text');
      await symlink('../other.md', join(dir, '.check', 'digest.md'));
      return 1;
    };
    await runGate({ cwd: dir, spawn, stdout, stderr: capture(), pinEnv: bare() });
    expect(stdout.text()).toContain('read .check/summary.json');
    expect(stdout.text()).not.toContain('unrelated text');
  });

  /**
   * #22, the promise this gate exists to keep: one look at a red gate shows
   * what to fix. The agent's channel carries this run's digest whole, so no
   * read of `.check/` stands between the verdict and the fix, while the line
   * the user reads stays the one-line verdict.
   */
  test("a red run's digest reaches the agent: in Claude Code's reason, and in Cursor's followup_message", async () => {
    const claude = capture();
    expect((await runGate({ cwd: dir, spawn: failingRun(dir, DIGEST), stdout: claude, stderr: capture(), pinEnv: bare() })).exitCode).toBe(2);
    const body = JSON.parse(claude.text()) as { reason: string; systemMessage: string };
    expect(body.reason).toContain(DIGEST.trimEnd());
    expect(body.reason).toContain('.check/digest.md is a copy of it');
    expect(body.systemMessage).not.toContain('# checkride failure digest');

    const cursor = capture();
    await runGate({ cwd: dir, harness: 'cursor', spawn: failingRun(dir, DIGEST), stdout: cursor, stderr: capture(), pinEnv: bare() });
    expect((JSON.parse(cursor.text()) as { followup_message: string }).followup_message).toContain(DIGEST.trimEnd());
  });

  /**
   * A red names only what this run wrote. A check script that failed before
   * checkride ran leaves every `.check/` file an earlier run's, and naming one
   * would send the agent to fix whatever failed last time.
   */
  test('a red that wrote no summary names no artifact, an earlier digest included', async () => {
    await mkdir(join(dir, '.check'), { recursive: true });
    await writeFile(join(dir, '.check', 'digest.md'), DIGEST);
    const stdout = capture();
    await runGate({ cwd: dir, spawn: failing, stdout, stderr: capture(), pinEnv: bare(), now: () => Date.now() + 60_000 });
    const { reason } = JSON.parse(stdout.text()) as { reason: string };
    expect(reason).toContain('this run wrote no .check/summary.json');
    expect(reason).not.toContain('read .check/');
    expect(reason).not.toContain('digest');
  });

  /**
   * The load-bearing half, and the one that changed in 0.11.0.
   *
   * Could-not-run used to block unconditionally, on the reasoning that a gate
   * which stops gating is the vacuous green this contract exists to prevent.
   * That reasoning holds only while blocking can *lead to* a fix. When the cause
   * is a Node the harness never put on `PATH`, it cannot: the harness re-prompts
   * the same agent, which has no lever to pull, and the loop ends with a
   * contributor removing the gate. So the split is now by who can clear it —
   * `repo` blocks, `environment` stands down loudly — and the promise is that
   * neither one is ever silent or ever reported as a pass.
   */
  test('a refusal the repo can fix blocks, in both harnesses', async () => {
    const claude = await runGate({ cwd: dir, spawn: noScript, stdout: capture(), stderr: capture(), pinEnv: bare() });
    expect(claude.exitCode).toBe(2);
    expect(claude.green).toBe(false);

    const stdout = capture();
    const cursor = await runGate({ cwd: dir, harness: 'cursor', spawn: noScript, stdout, stderr: capture(), pinEnv: bare() });
    // Cursor reads any non-zero stop hook as a *broken* hook and ends the turn,
    // so the block has to ride in the body — the same split a red uses.
    expect(cursor.exitCode).toBe(0);
    expect((JSON.parse(stdout.text()) as { followup_message: string }).followup_message).toContain('could not run');
  });

  /**
   * The counterpart promise: standing down is not passing. A caller reading
   * `green` gets `false`, and whoever can act on it is told.
   */
  test('a refusal only the environment can fix stands down, and says so', async () => {
    const stdout = capture();
    const stderr = capture();
    const claude = await runGate({ cwd: dir, spawn: refusing, stdout, stderr, pinEnv: bare() });
    expect(claude.exitCode).toBe(0);
    expect(claude.green).toBe(false);

    const body = JSON.parse(stdout.text()) as { systemMessage: string; decision?: string };
    expect(body.decision).toBeUndefined();
    expect(body.systemMessage).toContain('could not run');
    expect(body.systemMessage).toContain('Nothing was verified');
  });

  /**
   * "A checkride that was never installed" stands down: the generated hook
   * does when it finds none to start, and the gate does when the `check`
   * script's shell finds none, which a package manager exits 1 for, as it
   * does for a red. The fix is an install, so the verdict names one.
   */
  test('a check script whose shell finds no checkride stands down, naming the install', async () => {
    const stdout = capture();
    const result = await runGate({ cwd: dir, spawn: noCheckride, stdout, stderr: capture(), pinEnv: bare() });
    expect(result).toMatchObject({ exitCode: 0, ran: true, green: false });
    expect(result.refusal).not.toBeNull();
    const body = JSON.parse(stdout.text()) as { systemMessage: string; decision?: string };
    expect(body.decision).toBeUndefined();
    expect(body.systemMessage).toContain('could not run');
    expect(body.systemMessage).toContain('the fix is an install rather than an edit');
    expect(body.systemMessage).toContain('Nothing was verified');
  });

  /**
   * Cursor's half of that promise, which 0.11.1 found was only half kept: the
   * text went to stderr, and Cursor documents no channel that shows hook stderr
   * to a user. So the party who can run the install saw nothing.
   *
   * `followup_message` is the field that reaches the chat, and it *submits a new
   * turn* — unbounded, it is the loop the stand-down exists to avoid. The hook
   * script reads the stop payload checkride never sees and exports the verdict,
   * so the message is spent exactly once. **Absence is not `0`**: a script
   * generated before that export keeps the older, quieter behavior, which is
   * what stops a new binary looping under an old script.
   */
  test('a cursor stand-down spends its one user-visible channel, once', async () => {
    // First turn: the one nudge, naming the fix where a user will read it.
    const first = JSON.parse(await cursorStandDown({ CHECKRIDE_GATE_RETRY: '0' })) as { followup_message: string };
    expect(first.followup_message).toContain('could not run');
    expect(first.followup_message).toContain('Nothing was verified');

    // A follow-up already went out this conversation: a second would be the loop.
    expect(await cursorStandDown({ CHECKRIDE_GATE_RETRY: '1' })).toBe('');

    // No signal at all — an unrefreshed hook script. Quiet, never looping.
    expect(await cursorStandDown({})).toBe('');
  });

  /** Only a green run clears the marker, so a refused turn is re-gated on the next one. */
  test('a gate that could not run leaves the edit marker standing', async () => {
    await mkdir(join(dir, '.check'), { recursive: true });
    await writeFile(join(dir, DIRTY_MARKER), '');
    await runGate({ cwd: dir, ifDirty: true, spawn: refusing, stdout: capture(), stderr: capture(), pinEnv: bare() });
    expect(existsSync(join(dir, DIRTY_MARKER))).toBe(true);
  });
});

/** The PATH the check run was handed, captured from the spawn. */
function pathSeen(): { spawn: GateSpawn; value: () => string | undefined } {
  let seen: string | undefined;
  return {
    spawn: (_c, _a, opts) => { seen = opts.env['PATH']; return Promise.resolve(0); },
    value: () => seen,
  };
}

/**
 * `CHECKRIDE_NODE_BIN` — the promised wrapping point for hook authors, and the
 * opt-out. checkride's own layout search covers nvm, fnm, nodenv, asdf, volta
 * and n; this variable is what covers everything else, in both directions.
 */
describe('CHECKRIDE_NODE_BIN', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-gate-bin-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  test('a directory is prepended to the check run’s PATH', async () => {
    const { spawn, value } = pathSeen();
    await runGate({
      cwd: dir, spawn, stdout: capture(), stderr: capture(), env: { PATH: '/usr/bin' },
      pinEnv: bare({ variable: () => '/opt/node22/bin' }),
    });
    expect(value()).toBe('/opt/node22/bin:/usr/bin');
  });

  test('`off` leaves PATH exactly as it was', async () => {
    const { spawn, value } = pathSeen();
    await runGate({
      cwd: dir, spawn, stdout: capture(), stderr: capture(), env: { PATH: '/usr/bin' },
      // A repo that pins a Node this process does not satisfy, and an install
      // that would otherwise be used: `off` still declines.
      pinEnv: bare({
        variable: () => 'off',
        read: (p) => (p.endsWith('.nvmrc') ? '22.22.3' : null),
        list: () => ['v22.22.3'],
        exists: () => true,
      }),
    });
    expect(value()).toBe('/usr/bin');
  });

  test('an aligned run says so — the interpreter is never swapped silently', async () => {
    const stderr = capture();
    await runGate({
      cwd: dir, spawn: () => Promise.resolve(0), stdout: capture(), stderr, env: { PATH: '/usr/bin' },
      pinEnv: bare({ variable: () => '/opt/node22/bin' }),
    });
    expect(stderr.text()).toContain('/opt/node22/bin');
  });
});

/**
 * Contract: `protect` is enforcement wherever it lives (docs/contract.md §CLI).
 *
 * The three hook names are promised; the *mechanism* is checkride's to choose
 * per harness. Under Claude Code it is a `permissions.deny` rule rather than a
 * generated script, which is a better guarantee — Claude Code evaluates deny
 * rules regardless of what a PreToolUse hook returns — but only if the rules are
 * spelled the one way that is actually consulted.
 */
describe('protect as configuration', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'checkride-protect-contract-'));
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'contract' }));
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const settings = async (): Promise<{ permissions?: { deny?: string[] } }> =>
    JSON.parse(await readFile(join(dir, CLAUDE_SETTINGS_FILE), 'utf8'));

  /**
   * Claude Code checks file paths against `Edit` and `Read` rules only. A
   * `Write(...)` or `NotebookEdit(...)` path rule is accepted, never consulted,
   * and warns at startup — it would look like protection and be none. `Read` is
   * absent for the opposite reason: triage reads `.check/` artifacts.
   */
  test('every rule is an Edit rule, which is the only kind consulted for a path', async () => {
    await runHooks({ cwd: dir, action: 'add', hooks: ['protect'], harnesses: ['claude'] });
    const deny = (await settings()).permissions?.deny ?? [];
    expect(deny.length).toBeGreaterThan(0);
    for (const rule of deny) expect(rule.startsWith('Edit(')).toBe(true);
    expect(deny.some((r) => r.includes('checkride.baseline.json'))).toBe(true);
    expect(deny.some((r) => r.includes('.check'))).toBe(true);
  });

  /** The promise a consumer builds on: the list is shared, not owned. */
  test('checkride appends to the deny list and removes only its own rules', async () => {
    const mine = 'Edit(**/fallow.baseline.json)';
    await mkdir(join(dir, '.claude'), { recursive: true });
    await writeFile(join(dir, CLAUDE_SETTINGS_FILE), JSON.stringify({ permissions: { deny: [mine] } }));

    await runHooks({ cwd: dir, action: 'add', hooks: ['protect'], harnesses: ['claude'] });
    expect((await settings()).permissions?.deny).toContain(mine);

    await runHooks({ cwd: dir, action: 'remove', hooks: ['protect'], harnesses: ['claude'] });
    expect((await settings()).permissions?.deny).toEqual([mine]);
  });

  /** The other rules go by a baseline's name, and the file a linked one leads to has another. */
  test('where the baseline at the root is a symlink, a rule names the file it leads to, and goes with the others', async () => {
    const mine = 'Edit(/config/other.json)';
    const linked = 'Edit(/config/quality.json)';
    await Promise.all(['.claude', 'config'].map((folder) => mkdir(join(dir, folder))));
    await writeFile(join(dir, CLAUDE_SETTINGS_FILE), JSON.stringify({ permissions: { deny: [mine] } }));
    await writeFile(join(dir, 'config/quality.json'), '{}');
    await symlink('config/quality.json', join(dir, 'checkride.baseline.json'));

    await runHooks({ cwd: dir, action: 'add', hooks: ['protect'], harnesses: ['claude'] });
    expect((await settings()).permissions?.deny).toContain(linked);

    await runHooks({ cwd: dir, action: 'remove', hooks: ['protect'], harnesses: ['claude'] });
    expect((await settings()).permissions?.deny).toEqual([mine]);
  });

  test('a linked baseline does not give checkride ownership of an existing deny rule', async () => {
    const mine = 'Edit(/quality.json)';
    await mkdir(join(dir, '.claude'));
    await writeFile(join(dir, CLAUDE_SETTINGS_FILE), JSON.stringify({ permissions: { deny: [mine] } }));
    await writeFile(join(dir, 'quality.json'), '{}');
    await symlink('quality.json', join(dir, 'checkride.baseline.json'));
    await runHooks({ cwd: dir, action: 'add', hooks: ['protect'], harnesses: ['claude'] });
    await runHooks({ cwd: dir, action: 'remove', hooks: ['protect'], harnesses: ['claude'] });
    expect((await settings()).permissions?.deny).toEqual([mine]);
  });
});

/** The user-visible line out of a Claude-protocol hook body. */
function message(out: { text: () => string }): string {
  return (JSON.parse(out.text()) as { systemMessage: string }).systemMessage;
}

/**
 * Contract: a narrowed gate discloses it (docs/contract.md §CLI).
 *
 * A profile trades coverage for speed, which is a legitimate trade only while
 * the reader knows they made it. A green that quietly covered three of eighteen
 * slots is the vacuous pass this contract exists to prevent, arrived at from the
 * comfortable direction — so the disclosure is part of the feature, not a nicety.
 */
describe('gate profile disclosure', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-profile-contract-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  test.each([
    ['green', 0],
    ['red', 1],
  ])('a %s verdict under a profile names its narrowing', async (_name, code) => {
    const stdout = capture();
    await runGate({
      cwd: dir,
      spawn: () => Promise.resolve(code),
      stdout,
      stderr: capture(),
      pinEnv: bare(),
      profile: { only: ['types'] },
    });
    expect(message(stdout)).toContain('(only types)');
  });

  /** The inverse matters as much: the warning must not appear on a complete run. */
  test('a verdict with no profile claims nothing about narrowing', async () => {
    const stdout = capture();
    await runGate({ cwd: dir, spawn: () => Promise.resolve(0), stdout, stderr: capture(), pinEnv: bare() });
    expect(message(stdout)).not.toContain('profile');
  });
});
