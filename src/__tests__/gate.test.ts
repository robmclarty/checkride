/**
 * `checkride gate` — the stop-gate verdict.
 *
 * The spawn is injected throughout, so these test the *decision* (skip, green,
 * red, which artifact to name, which protocol to answer in) without a real
 * toolchain. What a real `<pm> run check` does is the orchestrator's business
 * and is covered where that lives; what matters here is that each harness gets
 * an answer it can act on.
 */

import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import type { GateProfile } from '../config.js';
import { CURSOR_HOOKS_FILE, DIRTY_MARKER, type GateSpawn, gatePreflight, gateProfile, runGate } from '../gate.js';
import type { PinEnv } from '../node-pin.js';
import type { Out } from '../orchestrator/index.js';
import { suiteNamed } from '../suite.js';

/** A collecting `Out`, so the two streams can be asserted apart. */
function capture(): Out & { text: () => string } {
  let text = '';
  return { write: (s: string) => ((text += s), true), text: () => text };
}

/** A spawn that never runs anything and reports `code`. */
const exits = (code: number | null): GateSpawn => () => Promise.resolve(code);

/** A spawn that writes to the stream it was handed, then reports red. */
const noisy: GateSpawn = (_command, _args, opts) => {
  opts.stderr.write('tsc: error TS2345\n');
  return Promise.resolve(1);
};

/** A spawn that fails the test if the pipeline is started at all. */
const never: GateSpawn = () => {
  throw new Error('the deferred gate must not run the pipeline');
};

/** A spawn that prints `text` the way a refusing package manager would, then reports red. */
const printing =
  (text: string): GateSpawn =>
  (_command, _args, opts) => {
    opts.stderr.write(text);
    return Promise.resolve(1);
  };

/** What pnpm prints when the repo's `engines.node` excludes the Node it is running on. */
const PNPM_ENGINE_REFUSAL = [
  '[ERR_PNPM_UNSUPPORTED_ENGINE] Unsupported environment (bad pnpm and/or Node.js version)',
  '',
  'Expected version: >=22 <23',
  'Got: v24.9.0',
  '',
].join('\n');

/** A {@link PinEnv} that finds nothing, so alignment is a no-op unless a test says otherwise. */
function pinEnv(over: Partial<PinEnv> = {}): PinEnv {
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

/** The PATH the child was handed, captured from the spawn. */
function capturingSpawn(): { spawn: GateSpawn; path: () => string | undefined } {
  let seen: string | undefined;
  return {
    spawn: (_command, _args, opts) => {
      seen = opts.env['PATH'];
      return Promise.resolve(0);
    },
    path: () => seen,
  };
}

/** The argv the check script was handed, captured from the spawn. */
function capturingArgs(): { spawn: GateSpawn; args: () => readonly string[] } {
  let seen: readonly string[] = [];
  return {
    spawn: (_command, args) => {
      seen = args;
      return Promise.resolve(0);
    },
    args: () => seen,
  };
}

/** A repo pinning `version`, with an nvm install of it present when `installed`. */
function pinnedRepo(version: string, opts: { installed: boolean }): PinEnv {
  const root = join('/home/dev', '.nvm', 'versions', 'node');
  return pinEnv({
    read: (path) => (path.endsWith('.nvmrc') ? `${version}\n` : null),
    list: (dir) => (opts.installed && dir === root ? [`v${version}`] : []),
    exists: (path) => opts.installed && path.startsWith(join(root, `v${version}`)),
  });
}

/** A clock that advances by exactly `elapsedMs` across the run, so the report is assertable. */
function fakeClock(elapsedMs: number): () => number {
  let calls = 0;
  return () => (calls++ === 0 ? 0 : elapsedMs);
}

/**
 * The terminal, the one host whose verdict carries its own blank lines. Named
 * outright, because a run that inherits `process.env` reads whatever host the
 * test runner was started from.
 */
const terminal = { CLAUDE_CODE_ENTRYPOINT: 'cli' };

describe('runGate', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-gate-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const marker = (): string => join(dir, DIRTY_MARKER);
  async function touchMarker(): Promise<void> {
    await mkdir(join(dir, '.check'), { recursive: true });
    await writeFile(marker(), '');
  }

  /** Write the `.check/summary.json` a run would have left, from the fields a report reads. */
  async function writeSummary(input: {
    ok: boolean;
    checks: { name: string; ok: boolean; duration_ms: number; skipped?: boolean }[];
  }): Promise<void> {
    await mkdir(join(dir, '.check'), { recursive: true });
    const summary = {
      schema_version: 1,
      timestamp: new Date(0).toISOString(),
      ok: input.ok,
      checks_run: input.checks.filter((c) => c.skipped !== true).length,
      total_duration_ms: input.checks.reduce((n, c) => n + c.duration_ms, 0),
      checks: input.checks.map((c) => ({
        adapter: c.name,
        description: c.name,
        exit_code: c.ok ? 0 : 1,
        output_file: null,
        ...c,
      })),
    };
    await writeFile(join(dir, '.check', 'summary.json'), JSON.stringify(summary));
  }

  test('runs the check strictly, and writes a digest', async () => {
    const { spawn, args } = capturingArgs();
    await writeFile(join(dir, 'package.json'), '{}');
    await runGate({ cwd: dir, pm: 'pnpm', spawn, stdout: capture(), stderr: capture() });
    expect(args()).toEqual(['run', 'check', '--strict', '--digest']);
    // npm alone needs `--` to reach the script with flags.
    await runGate({ cwd: dir, pm: 'npm', spawn, stdout: capture(), stderr: capture() });
    expect(args()).toEqual(['run', 'check', '--', '--strict', '--digest']);
  });

  /**
   * Spawned for real, with a stand-in for npm. A dev server the check script
   * left running inherits both streams, so waiting for them to close would hold
   * the turn for as long as the server runs.
   */
  test('a process the check script leaves behind does not hold the turn', async () => {
    const bin = join(dir, 'bin');
    const pidFile = join(dir, 'server.pid');
    await mkdir(bin);
    await writeFile(join(bin, 'npm'), `#!/bin/sh\nsleep 60 &\necho $! > '${pidFile}'\nexit 1\n`);
    await chmod(join(bin, 'npm'), 0o755);
    await writeFile(join(dir, 'package.json'), '{}');
    const started = Date.now();
    const result = await runGate({ cwd: dir, pm: 'npm', env: { PATH: `${bin}:/usr/bin:/bin` }, stdout: capture(), stderr: capture() });
    const elapsed = Date.now() - started;
    process.kill(Number(await readFile(pidFile, 'utf8')), 'SIGKILL');
    expect(result).toMatchObject({ ran: true, green: false, refusal: null });
    expect(elapsed).toBeLessThan(30_000);
  }, 70_000);

  /** Hooks installed in a local target: the check runs from the root above, while they mark their edits beside themselves. */
  test('the marker and Cursor’s own gate are looked for where the hooks are installed', async () => {
    const web = join(dir, 'web');
    const webMarker = join(web, DIRTY_MARKER);
    await mkdir(join(web, '.check'), { recursive: true });
    let ranIn = '';
    const spawn: GateSpawn = (_command, _args, opts) => {
      ranIn = opts.cwd;
      return Promise.resolve(0);
    };
    const gate = { cwd: dir, hookCwd: web, ifDirty: true, spawn, stdout: capture(), stderr: capture() };
    await writeFile(webMarker, '');
    expect(await runGate(gate)).toMatchObject({ ran: true, green: true });
    expect(ranIn).toBe(dir);
    expect(existsSync(webMarker)).toBe(false);
    expect(await runGate(gate)).toMatchObject({ ran: false });
    // The check covered the whole repo, so it answers for an edit marked at the root too.
    await touchMarker();
    expect(await runGate(gate)).toMatchObject({ ran: true });
    expect(existsSync(marker())).toBe(false);

    await mkdir(join(web, '.cursor'));
    await writeFile(join(web, CURSOR_HOOKS_FILE), '{ "stop": [{ "command": "sh .cursor/hooks/checkride-gate.sh" }] }');
    expect(await runGate({ ...gate, ifDirty: false, spawn: never, env: { CURSOR_PROJECT_DIR: web } })).toMatchObject({ ran: false });
  });

  test('a config above that can’t be read blocks in each harness’s protocol, and runs nothing', async () => {
    const problem = 'invalid gate key (in ../checkride.config.json, the config above this directory)';
    const stdout = capture();
    const claude = await runGate({ cwd: dir, problem, spawn: never, stdout, stderr: capture(), env: {} });
    expect(claude).toMatchObject({ exitCode: 2, green: false, refusal: "the config above this directory can't be read" });
    expect(JSON.parse(stdout.text())).toMatchObject({ decision: 'block' });

    const followup = capture();
    const cursor = await runGate({ cwd: dir, problem, harness: 'cursor', spawn: never, stdout: followup, stderr: capture(), env: {} });
    expect(cursor.exitCode).toBe(0);
    expect((JSON.parse(followup.text()) as { followup_message: string }).followup_message).toContain(`the gate could not run — ${problem}. Fix that file. Nothing ran`);
  });

  test('--if-dirty skips entirely when no edit happened this turn', async () => {
    let ran = false;
    const result = await runGate({
      cwd: dir,
      ifDirty: true,
      spawn: () => {
        ran = true;
        return Promise.resolve(1);
      },
      stdout: capture(),
      stderr: capture(),
    });
    expect(result).toEqual({ exitCode: 0, ran: false, green: true, refusal: null });
    // A stop hook fires on every turn; a conversation must not run the pipeline.
    expect(ran).toBe(false);
  });

  test('--if-dirty runs once the marker is present', async () => {
    await touchMarker();
    const result = await runGate({ cwd: dir, ifDirty: true, spawn: exits(0), stdout: capture(), stderr: capture() });
    expect(result.ran).toBe(true);
  });

  test('without --if-dirty the gate always runs', async () => {
    const result = await runGate({ cwd: dir, spawn: exits(0), stdout: capture(), stderr: capture() });
    expect(result.ran).toBe(true);
  });

  test('a green gate clears the marker', async () => {
    await touchMarker();
    const result = await runGate({ cwd: dir, ifDirty: true, spawn: exits(0), stdout: capture(), stderr: capture() });
    expect(result).toEqual({ exitCode: 0, ran: true, green: true, refusal: null });
    expect(existsSync(marker())).toBe(false);
  });

  test('a green gate leaves a marker that an edit touched while the run was going', async () => {
    await touchMarker();
    // The run started from the marker as it was; this edit landed after, and nothing checked it.
    const editsMidRun = async (): Promise<number> => {
      await utimes(marker(), new Date(), new Date(Date.now() + 5000));
      return 0;
    };
    const result = await runGate({ cwd: dir, ifDirty: true, spawn: editsMidRun, stdout: capture(), stderr: capture() });
    expect(result).toEqual({ exitCode: 0, ran: true, green: true, refusal: null });
    expect(existsSync(marker())).toBe(true);
  });

  test('a red gate leaves the marker, so the next turn re-gates', async () => {
    await touchMarker();
    await runGate({ cwd: dir, ifDirty: true, spawn: exits(1), stdout: capture(), stderr: capture() });
    expect(existsSync(marker())).toBe(true);
  });

  test('claude: red blocks with exit 2 and the message on stderr', async () => {
    const stdout = capture();
    const stderr = capture();
    const result = await runGate({ cwd: dir, harness: 'claude', spawn: exits(1), stdout, stderr });
    // Exit 1 would not block — Claude Code treats only 2 as deny.
    expect(result.exitCode).toBe(2);
    expect(stderr.text()).toContain('the gate is red');
  });

  /**
   * Claude Code parses a hook body only on exit 0, and only a body can carry a
   * `systemMessage` for the user alongside the block. checkride emits both
   * spellings so a hook script generated before the body existed — which blocks
   * on the exit code and ignores stdout — keeps gating across the upgrade.
   */
  test('claude: red also writes a blocking hook body on stdout', async () => {
    const stdout = capture();
    const result = await runGate({ cwd: dir, harness: 'claude', spawn: exits(1), stdout, stderr: capture() });
    expect(result.exitCode).toBe(2);
    const body = JSON.parse(stdout.text()) as { decision: string; reason: string; systemMessage: string };
    expect(body.decision).toBe('block');
    expect(body.reason).toContain('the gate is red');
    expect(body.systemMessage).toContain('checkride red');
  });

  test('claude: green says so, so a silent minute is not mistaken for a hang', async () => {
    const stdout = capture();
    const result = await runGate({
      cwd: dir,
      harness: 'claude',
      spawn: exits(0),
      stdout,
      stderr: capture(),
      env: terminal,
      now: fakeClock(4200),
    });
    expect(result.green).toBe(true);
    const body = JSON.parse(stdout.text()) as { systemMessage: string; decision?: string };
    expect(body.systemMessage).toBe('\n\ncheckride green in 4.2s ✔');
    // Nothing to block on: a green gate must not carry a decision.
    expect(body.decision).toBeUndefined();
  });

  /**
   * Under Claude Code's SDK (Zed and the other ACP clients, the desktop app, the
   * IDE extensions) every line of a `systemMessage` is shown as
   * `Stop says: <line>`, so the blank lines that separate the verdict in the
   * terminal would render as bare `Stop says:` lines. Those hosts set the
   * message apart themselves.
   */
  test('claude: an SDK host gets a green verdict without the blank lines', async () => {
    const stdout = capture();
    await runGate({
      cwd: dir,
      spawn: exits(0),
      stdout,
      stderr: capture(),
      env: { CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' },
      now: fakeClock(4200),
    });
    expect((JSON.parse(stdout.text()) as { systemMessage: string }).systemMessage).toBe('checkride green in 4.2s ✔');
  });

  test('claude: an SDK host gets a red verdict without the blank lines, and still blocks', async () => {
    const stdout = capture();
    const result = await runGate({
      cwd: dir,
      spawn: exits(1),
      stdout,
      stderr: capture(),
      env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' },
      now: fakeClock(1500),
    });
    expect(result.exitCode).toBe(2);
    const body = JSON.parse(stdout.text()) as { decision: string; systemMessage: string };
    expect(body.decision).toBe('block');
    expect(body.systemMessage).toBe('checkride red in 1.5s ✘');
  });

  /** Claude Code reads an unset entrypoint as the terminal, and so does the gate. */
  test('claude: an unset entrypoint is the terminal, and keeps the blank lines', async () => {
    const stdout = capture();
    await runGate({ cwd: dir, spawn: exits(0), stdout, stderr: capture(), env: {}, now: fakeClock(4200) });
    expect((JSON.parse(stdout.text()) as { systemMessage: string }).systemMessage).toBe('\n\ncheckride green in 4.2s ✔');
  });

  /**
   * Cursor's stop hook takes one field, and that field *submits a new turn*.
   * Announcing a pass through it would put the agent back to work every time it
   * succeeded, so a green Cursor gate stays silent. See docs/cursor.md.
   */
  test('cursor: green writes nothing, because its only field starts a turn', async () => {
    const stdout = capture();
    await runGate({ cwd: dir, harness: 'cursor', spawn: exits(0), stdout, stderr: capture() });
    expect(stdout.text()).toBe('');
  });

  test('the report names the failing slots and the wall clock the user waited', async () => {
    await writeSummary({
      ok: false,
      checks: [
        { name: 'types', ok: true, duration_ms: 900 },
        { name: 'lint', ok: false, duration_ms: 300 },
        { name: 'test', ok: false, duration_ms: 8000 },
        { name: 'spell', ok: true, skipped: true, duration_ms: 0 },
      ],
    });
    const stdout = capture();
    await runGate({ cwd: dir, spawn: exits(1), stdout, stderr: capture(), env: terminal, now: fakeClock(61_000) });
    const { systemMessage } = JSON.parse(stdout.text()) as { systemMessage: string };
    // Skipped checks are not part of "3 checks" — nothing ran for them.
    expect(systemMessage).toBe('\n\ncheckride red in 1.0m ✘ (2 of 3 failed: lint, test)');
  });

  test('a green report names the slowest check, the one worth knowing about', async () => {
    await writeSummary({
      ok: true,
      checks: [
        { name: 'lint', ok: true, duration_ms: 300 },
        { name: 'test', ok: true, duration_ms: 21_400 },
      ],
    });
    const stdout = capture();
    await runGate({ cwd: dir, spawn: exits(0), stdout, stderr: capture(), env: terminal, now: fakeClock(30_000) });
    const { systemMessage } = JSON.parse(stdout.text()) as { systemMessage: string };
    expect(systemMessage).toBe('\n\ncheckride green in 30.0s ✔ (2 checks, slowest: test in 21.4s)');
  });

  /**
   * A gate that could not run wrote no summary, and a report that invents "0
   * checks failed" from a missing file is the vacuous green the artifact exists
   * to disprove. The elapsed time is still true, so it is still reported.
   */
  test('no readable summary reports the time and claims nothing else', async () => {
    const stdout = capture();
    await runGate({ cwd: dir, spawn: exits(1), stdout, stderr: capture(), env: terminal, now: fakeClock(1500) });
    const { systemMessage } = JSON.parse(stdout.text()) as { systemMessage: string };
    expect(systemMessage).toBe('\n\ncheckride red in 1.5s ✘');
  });

  /**
   * A check script shaped `tsc --build && checkride` leaves the summary
   * untouched when the build fails. Reading it anyway would report the previous
   * run's failing slots as this run's — confidently, and wrongly.
   */
  test('a summary older than this run is not this run’s, and is not reported', async () => {
    await writeSummary({ ok: false, checks: [{ name: 'lint', ok: false, duration_ms: 10 }] });
    const stdout = capture();
    // A start time after the summary was written: nothing on disk can belong to it.
    const after = Date.now() + 60_000;
    await runGate({ cwd: dir, spawn: exits(1), stdout, stderr: capture(), env: terminal, now: () => after });
    const { systemMessage } = JSON.parse(stdout.text()) as { systemMessage: string };
    expect(systemMessage).not.toContain('lint');
    expect(systemMessage).toBe('\n\ncheckride red in 0ms ✘');
  });

  test('cursor: red exits 0 and carries the verdict as JSON on stdout', async () => {
    const stdout = capture();
    const stderr = capture();
    const result = await runGate({ cwd: dir, harness: 'cursor', spawn: exits(1), stdout, stderr });
    // Cursor reads a non-zero stop hook as a *broken* hook and ends the turn
    // anyway, so the verdict cannot ride on the exit code.
    expect(result).toEqual({ exitCode: 0, ran: true, green: false, refusal: null });
    expect(stderr.text()).toBe('');
    const body = JSON.parse(stdout.text()) as { followup_message: string };
    expect(body.followup_message).toContain('the gate is red');
  });

  test('the default harness is claude', async () => {
    const result = await runGate({ cwd: dir, spawn: exits(1), stdout: capture(), stderr: capture() });
    expect(result.exitCode).toBe(2);
  });

  test('a harness-broken check (exit 2) is red too — not green', async () => {
    const result = await runGate({ cwd: dir, spawn: exits(2), stdout: capture(), stderr: capture() });
    expect(result.green).toBe(false);
    expect(result.exitCode).toBe(2);
  });

  test('a check that could not spawn at all is red, not a crash', async () => {
    const result = await runGate({ cwd: dir, spawn: exits(null), stdout: capture(), stderr: capture() });
    expect(result.green).toBe(false);
  });

  /** What a red `--digest` run leaves in `.check/digest.md`. */
  const DIGEST = [
    '# checkride failure digest',
    '',
    '1 of 1 check(s) failed.',
    '',
    '## types — tsc',
    '',
    "- src/a.ts(1,22): error TS2304: Cannot find name 'shippingCents'.",
    '',
  ].join('\n');

  /** A spawn that runs as a red check does: it writes this run's summary, and its digest when given one. */
  function redRun(digest: string | null): GateSpawn {
    return async () => {
      await writeSummary({ ok: false, checks: [{ name: 'types', ok: false, duration_ms: 900 }] });
      if (digest !== null) await writeFile(join(dir, '.check', 'digest.md'), digest);
      return 1;
    };
  }

  /** Leave a digest an earlier run wrote an hour ago. */
  async function staleDigest(): Promise<void> {
    await mkdir(join(dir, '.check'), { recursive: true });
    const path = join(dir, '.check', 'digest.md');
    await writeFile(path, DIGEST);
    const anHourAgo = new Date(Date.now() - 3_600_000);
    await utimes(path, anHourAgo, anHourAgo);
  }

  /**
   * #22: an agent sent to read `.check/digest.md` spends a tool call on it
   * every time the gate is red. The digest rides in the channel the agent is
   * shown instead, and the user's line stays the one-line verdict.
   */
  test('claude: a red carries this run’s digest in its reason, and its systemMessage stays the status', async () => {
    const stdout = capture();
    const stderr = capture();
    await runGate({ cwd: dir, spawn: redRun(DIGEST), stdout, stderr, env: terminal, now: fakeClock(2700) });
    const body = JSON.parse(stdout.text()) as { decision: string; reason: string; systemMessage: string };
    expect(body.decision).toBe('block');
    expect(body.systemMessage).toBe('\n\ncheckride red in 2.7s ✘ (1 of 1 failed: types)');
    expect(body.reason).toMatch(/^checkride red in 2\.7s ✘ \(1 of 1 failed: types\)\ncheckride: the gate is red — fix what this run's digest names, then finish/);
    expect(body.reason).toContain(
      "\nThis run's digest follows; .check/digest.md is a copy of it, and each section names the raw file that holds the rest.\n\n# checkride failure digest\n",
    );
    expect(body.reason.endsWith("Cannot find name 'shippingCents'.")).toBe(true);
    expect(body.reason).not.toContain('read .check/');
    // The check's own output, forwarded to stderr above this line, printed the
    // digest already, and that stream is what an exit-2 hook shows the agent.
    expect(stderr.text()).toContain("This run's digest is above, in the check's own output; .check/digest.md is a copy of it.\n");
    expect(stderr.text()).not.toContain('# checkride failure digest');
  });

  test('cursor: a red carries this run’s digest in its followup_message', async () => {
    const stdout = capture();
    await runGate({ cwd: dir, harness: 'cursor', spawn: redRun(DIGEST), stdout, stderr: capture(), now: fakeClock(2700) });
    const { followup_message } = JSON.parse(stdout.text()) as { followup_message: string };
    expect(followup_message).toMatch(/^checkride red in 2\.7s ✘ \(1 of 1 failed: types\)\n/);
    expect(followup_message).toContain("This run's digest follows; .check/digest.md is a copy of it");
    expect(followup_message).toContain("Cannot find name 'shippingCents'.");
  });

  test('a red whose run wrote a summary and no digest points at the summary', async () => {
    const stdout = capture();
    await runGate({ cwd: dir, spawn: redRun(null), stdout, stderr: capture() });
    const { reason } = JSON.parse(stdout.text()) as { reason: string };
    expect(reason).toContain('the gate is red — read .check/summary.json, fix the failing slot, then finish');
    expect(reason).not.toContain('digest');
  });

  /** checkride never writes an empty digest, but the file is anyone's to write. */
  test('a digest file with no text is no digest: the red points at the summary', async () => {
    const stdout = capture();
    await runGate({ cwd: dir, spawn: redRun(' \n\n'), stdout, stderr: capture() });
    const { reason } = JSON.parse(stdout.text()) as { reason: string };
    expect(reason).toContain('read .check/summary.json');
    expect(reason).not.toContain('digest');
  });

  /** A release before 0.19 kept a digest's first section whole, whatever its size. */
  test('carries a digest past its budget held to it', async () => {
    const long = `${DIGEST}\n## dead — knip\n\nRaw: \`.check/dead.json\`\n\n\`\`\`\n${'x'.repeat(30_000)}\n\`\`\`\n`;
    const stdout = capture();
    await runGate({ cwd: dir, spawn: redRun(long), stdout, stderr: capture() });
    const { reason } = JSON.parse(stdout.text()) as { reason: string };
    const carried = reason.slice(reason.indexOf('# checkride failure digest'));
    expect(Buffer.byteLength(carried, 'utf8')).toBeLessThanOrEqual(8000);
    expect(carried).toContain("Cannot find name 'shippingCents'.");
    expect(carried).toContain('_Digest cut here to keep to its budget');
  });

  /** A digest is this run's only by its mtime, the way the summary is. */
  test('never carries or names a digest an earlier run left', async () => {
    await staleDigest();
    const stdout = capture();
    await runGate({ cwd: dir, spawn: redRun(null), stdout, stderr: capture() });
    const { reason } = JSON.parse(stdout.text()) as { reason: string };
    expect(reason).toContain('read .check/summary.json');
    expect(reason).not.toContain('digest');
  });

  /**
   * A `check` script of the shape `tsc --build && checkride` fails before
   * checkride writes anything, so every `.check/` file is an earlier run's.
   */
  test('a red whose run wrote no summary names no artifact, and says how to see the failure', async () => {
    await staleDigest();
    const stdout = capture();
    await runGate({ cwd: dir, spawn: exits(1), stdout, stderr: capture() });
    const { reason } = JSON.parse(stdout.text()) as { reason: string };
    expect(reason).toContain('the gate is red — this run wrote no .check/summary.json, so nothing in .check/ describes it — run `checkride` to see why, fix that, then finish');
    expect(reason).not.toContain('read .check/');
    expect(reason).not.toContain('digest');
  });

  test('names a reader the agent can actually reach, spelled for the repo’s PM', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { check: 'checkride' } }));
    const stderr = capture();
    await runGate({ cwd: dir, pm: 'npm', spawn: exits(1), stdout: capture(), stderr });
    expect(stderr.text()).toContain('npm exec checkride triage');
  });

  test('forwards the check’s own output to stderr, never stdout', async () => {
    const stdout = capture();
    const stderr = capture();
    await runGate({ cwd: dir, harness: 'cursor', spawn: noisy, stdout, stderr });
    expect(stderr.text()).toContain('TS2345');
    // Under --harness cursor stdout must parse as the hook's JSON and nothing else.
    expect(() => JSON.parse(stdout.text())).not.toThrow();
  });
});

/**
 * A package manager refusing to *start* the check script exits non-zero exactly
 * as a failing test does, and pnpm does it for an `engines.node` pin the running
 * Node does not satisfy — which is the norm under an agent harness, since hooks
 * run in a non-login shell and get the machine's default Node. Read as a red,
 * that is a verdict no code change can clear, pointing the reader at a summary
 * no run wrote.
 */
describe('runGate — the package manager refused to start the check', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-gate-refusal-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  test('reports "could not run" rather than red, and names the cause', async () => {
    const stdout = capture();
    const result = await runGate({
      cwd: dir,
      spawn: printing(PNPM_ENGINE_REFUSAL),
      stdout,
      stderr: capture(),
      pinEnv: pinEnv(),
      now: fakeClock(265),
    });
    const { systemMessage } = JSON.parse(stdout.text()) as { systemMessage: string };
    expect(systemMessage).toContain('checkride could not run in 265ms ⚠');
    expect(systemMessage).toContain('engines');
    expect(systemMessage).not.toContain('red');
    expect(result.refusal).not.toBeNull();
  });

  /**
   * The failure this replaces: a reader sent to an artifact that describes some
   * earlier turn, because this one wrote none.
   */
  test('does not send the reader to an artifact this run never wrote', async () => {
    const stderr = capture();
    await runGate({ cwd: dir, spawn: printing(PNPM_ENGINE_REFUSAL), stdout: capture(), stderr, pinEnv: pinEnv() });
    expect(stderr.text()).not.toContain('.check/summary.json');
    expect(stderr.text()).toContain('Nothing ran');
    expect(stderr.text()).toContain('non-login shell');
  });

  /**
   * An `engines` mismatch is an `environment` refusal: no edit the agent can
   * make clears it, so blocking only re-asks it every turn. The gate says so and
   * lets the turn end — never silently, and never as a green.
   */
  test('stands down rather than blocking, because no edit could clear it', async () => {
    const claude = await runGate({ cwd: dir, spawn: printing(PNPM_ENGINE_REFUSAL), stdout: capture(), stderr: capture(), pinEnv: pinEnv() });
    expect(claude).toMatchObject({ exitCode: 0, ran: true, green: false });

    const stdout = capture();
    const stderr = capture();
    const cursor = await runGate({ cwd: dir, harness: 'cursor', spawn: printing(PNPM_ENGINE_REFUSAL), stdout, stderr, pinEnv: pinEnv() });
    expect(cursor.exitCode).toBe(0);
    // Cursor's only stop-hook output field *submits a new turn*, which is the
    // loop being stood down from — so it must stay empty here.
    expect(stdout.text()).toBe('');
    expect(stderr.text()).toContain('could not run');
  });

  /** Standing down is not going quiet: the user is the one who can fix this. */
  test('a stand-down still says what happened, and that nothing was verified', async () => {
    const stdout = capture();
    await runGate({ cwd: dir, spawn: printing(PNPM_ENGINE_REFUSAL), stdout, stderr: capture(), pinEnv: pinEnv() });
    const { systemMessage, decision } = JSON.parse(stdout.text()) as { systemMessage: string; decision?: string };
    expect(decision).toBeUndefined();
    expect(systemMessage).toContain('could not run');
    expect(systemMessage).toContain('not blocking');
    expect(systemMessage).toContain('Nothing was verified');
  });

  /**
   * The other half of the split, and the one that keeps this from being a hole:
   * a missing `check` script is one edit away, so the gate blocks exactly as it
   * always has. Standing down here would make "delete the check script" a way
   * out of the gate.
   */
  test('a repo-fixable refusal still blocks', async () => {
    const claude = await runGate({
      cwd: dir,
      spawn: printing('ERR_PNPM_NO_SCRIPT  Missing script: check'),
      stdout: capture(),
      stderr: capture(),
      pinEnv: pinEnv(),
    });
    expect(claude).toMatchObject({ exitCode: 2, ran: true, green: false });

    const stdout = capture();
    const cursor = await runGate({
      cwd: dir,
      harness: 'cursor',
      spawn: printing('ERR_PNPM_NO_SCRIPT  Missing script: check'),
      stdout,
      stderr: capture(),
      pinEnv: pinEnv(),
    });
    expect(cursor.exitCode).toBe(0);
    expect((JSON.parse(stdout.text()) as { followup_message: string }).followup_message).toContain('could not run');
  });

  /**
   * `nodeClause` is a paragraph about which interpreter this process got.
   * Appended to "this repo has no `check` script" it pointed a reader at their
   * Node version to explain a missing line of package.json.
   */
  test('a repo-fixable refusal is not explained by the Node the hook happens to be on', async () => {
    const stderr = capture();
    await runGate({
      cwd: dir,
      spawn: printing('ERR_PNPM_NO_SCRIPT  Missing script: check'),
      stdout: capture(),
      stderr,
      pinEnv: pinEnv(),
    });
    expect(stderr.text()).toContain('no `check` script');
    expect(stderr.text()).not.toContain('non-login shell');
  });

  /**
   * The guard that makes the whole classification safe. checkride's own test
   * suite prints these markers; any repo's could. A summary written by *this*
   * run proves the pipeline started, so on that branch the output cannot mean it
   * did not — a false "could not run" would blame the environment for broken
   * code, which is worse than the bug being fixed.
   */
  test('a run that wrote a summary is red however its output reads', async () => {
    // The pipeline runs and fails, and one of its checks happens to print the
    // marker — checkride's own suite does exactly this.
    const ranAndFailed: GateSpawn = async (_command, _args, opts) => {
      opts.stderr.write(`a test asserted on ${PNPM_ENGINE_REFUSAL}`);
      await mkdir(join(dir, '.check'), { recursive: true });
      await writeFile(
        join(dir, '.check', 'summary.json'),
        JSON.stringify({
          schema_version: 1,
          timestamp: new Date(0).toISOString(),
          ok: false,
          checks_run: 1,
          total_duration_ms: 10,
          checks: [{ adapter: 'test', name: 'test', description: 'test', ok: false, exit_code: 1, duration_ms: 10, output_file: null }],
        }),
      );
      return 1;
    };
    const stdout = capture();
    const result = await runGate({ cwd: dir, spawn: ranAndFailed, stdout, stderr: capture(), pinEnv: pinEnv() });
    expect(result.refusal).toBeNull();
    const { systemMessage } = JSON.parse(stdout.text()) as { systemMessage: string };
    expect(systemMessage).toContain('checkride red');
    expect(systemMessage).toContain('1 of 1 failed: test');
  });

  /**
   * The same guard, with the clock skew that makes it hard. File mtimes come
   * from the kernel's coarse (timer-tick) clock on Linux while `Date.now()`
   * does not, so a summary written *after* the gate started routinely lands a
   * few milliseconds behind `startedAt` — measured at ~47% of writes on
   * overlayfs and never once on APFS, which is why this was a Linux-only red.
   * `now` is pinned ahead of the real clock to reproduce that skew on
   * every platform: without the mtime tolerance the summary reads as a previous
   * run's, the output's marker is believed, and a red is misreported as
   * "could not run" — blaming the environment for broken code.
   */
  test('a summary whose mtime lands just behind the start is still this run’s', async () => {
    const wroteSummary: GateSpawn = async (_command, _args, opts) => {
      opts.stderr.write(`a test asserted on ${PNPM_ENGINE_REFUSAL}`);
      await mkdir(join(dir, '.check'), { recursive: true });
      await writeFile(
        join(dir, '.check', 'summary.json'),
        JSON.stringify({
          schema_version: 1,
          timestamp: new Date(0).toISOString(),
          ok: false,
          checks_run: 1,
          total_duration_ms: 10,
          checks: [{ adapter: 'test', name: 'test', description: 'test', ok: false, exit_code: 1, duration_ms: 10, output_file: null }],
        }),
      );
      return 1;
    };
    const stdout = capture();
    const result = await runGate({
      cwd: dir, spawn: wroteSummary, stdout, stderr: capture(), pinEnv: pinEnv(),
      // Ahead of the real clock by more than any observed tick granularity, so
      // the summary this run writes is genuinely older than `startedAt`.
      now: () => Date.now() + 50,
    });
    expect(result.refusal).toBeNull();
    const { systemMessage } = JSON.parse(stdout.text()) as { systemMessage: string };
    expect(systemMessage).toContain('checkride red');
  });

  /**
   * A `check` script whose shell finds no checkride, because the repo's
   * dependencies were never installed. pnpm exits 1 for it, as it does for a
   * red, and reading it as one sent the agent to fix a check that never ran.
   */
  test('a check script that finds no checkride is a refusal that names the install, and stands down', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { check: 'checkride' }, devDependencies: { checkride: '0.18.0' } }));
    const stdout = capture();
    const result = await runGate({
      cwd: dir,
      pm: 'pnpm',
      // What pnpm 11.28.5 prints on macOS, whose `sh` is bash.
      spawn: printing('$ checkride --strict --digest\nsh: checkride: command not found\n[ELIFECYCLE] Command failed.\n'),
      stdout,
      stderr: capture(),
      pinEnv: pinEnv(),
    });
    expect(result).toEqual({ exitCode: 0, ran: true, green: false, refusal: "the repo's `check` script runs checkride, and nothing installed checkride here" });
    const { systemMessage, decision } = JSON.parse(stdout.text()) as { systemMessage: string; decision?: string };
    expect(decision).toBeUndefined();
    expect(systemMessage).toContain("checkride: the gate could not run — the repo's `check` script runs checkride, and nothing installed checkride here.");
    expect(systemMessage).toContain("Run `pnpm install`, since this repo declares checkride and it isn't installed, then run `pnpm check`.");
    expect(systemMessage).toContain('This gate is not blocking the turn: the fix is an install rather than an edit');
    expect(systemMessage).not.toContain('checkride red');
    // An install is the fix, so the paragraph about the hook's Node would mislead.
    expect(systemMessage).not.toContain('non-login shell');
  });

  test('names declaring checkride where no dependency does, and reads dash’s spelling too', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { check: 'checkride' } }));
    const stderr = capture();
    const result = await runGate({
      cwd: dir,
      pm: 'npm',
      // Debian's and Ubuntu's `sh` is dash, and npm exits 127 where pnpm exits 1.
      spawn: (_command, _args, opts) => {
        opts.stderr.write('\n> check\n> checkride --strict --digest\n\nsh: 1: checkride: not found\n');
        return Promise.resolve(127);
      },
      stdout: capture(),
      stderr,
      pinEnv: pinEnv(),
    });
    expect(result.refusal).toContain('nothing installed checkride here');
    expect(stderr.text()).toContain("Declare it with `npm install -D checkride`, since no dependency of this repo's names checkride, then run `npm run check`.");
  });

  /**
   * Another package's checks may have run and failed: one package's missing
   * checkride under a recursive run's prefix must not stand the gate down.
   */
  test('a recursive run whose one package finds no checkride is a red that blocks', async () => {
    const result = await runGate({
      cwd: dir,
      spawn: printing('packages/a check: ✘ types\npackages/b check: sh: checkride: command not found\n[ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL] b@1.0.0 check\n'),
      stdout: capture(),
      stderr: capture(),
      pinEnv: pinEnv(),
    });
    expect(result).toMatchObject({ exitCode: 2, ran: true, green: false, refusal: null });
  });

  test('cursor: a check script that finds no checkride stands down, spending its one followup', async () => {
    const stdout = capture();
    const result = await runGate({
      cwd: dir,
      harness: 'cursor',
      spawn: printing('sh: checkride: command not found\n'),
      stdout,
      stderr: capture(),
      pinEnv: pinEnv(),
      env: { CHECKRIDE_GATE_RETRY: '0' },
    });
    expect(result.exitCode).toBe(0);
    expect((JSON.parse(stdout.text()) as { followup_message: string }).followup_message).toContain('the fix is an install rather than an edit');
  });

  test('a package manager that is not on PATH is a refusal, not an unexplained red', async () => {
    const stderr = capture();
    const result = await runGate({
      cwd: dir,
      spawn: printing('checkride: could not start `pnpm`: spawn pnpm ENOENT\n'),
      stdout: capture(),
      stderr,
      pinEnv: pinEnv(),
    });
    expect(result.refusal).toContain('PATH');
    expect(stderr.text()).toContain('could not run');
  });

  /** With a pin to name, the message says which Node the repo wanted and which one ran. */
  test('names the repo’s pin and the Node the hook actually got', async () => {
    const stderr = capture();
    await runGate({
      cwd: dir,
      spawn: printing(PNPM_ENGINE_REFUSAL),
      stdout: capture(),
      stderr,
      pinEnv: pinnedRepo('22.22.3', { installed: false }),
    });
    expect(stderr.text()).toContain('the repo pins 22.22.3 (.nvmrc)');
    expect(stderr.text()).toContain('Node 24.9.0');
    expect(stderr.text()).toContain('CHECKRIDE_NODE_BIN');
  });
});

/**
 * Aligning the child to the repo's Node pin — the half that stops the refusal
 * from happening at all. Narrow by construction: only an explicit `.nvmrc` /
 * `.node-version`, only when the running Node does not satisfy it, only an
 * interpreter already installed, and never without saying so.
 */
describe('runGate — aligning to the repo’s Node pin', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-gate-pin-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  test('puts the pinned interpreter in front of the child’s PATH', async () => {
    const { spawn, path } = capturingSpawn();
    await runGate({
      cwd: dir,
      spawn,
      stdout: capture(),
      stderr: capture(),
      env: { PATH: '/usr/bin' },
      pinEnv: pinnedRepo('22.22.3', { installed: true }),
    });
    expect(path()).toBe(`${join('/home/dev', '.nvm', 'versions', 'node', 'v22.22.3', 'bin')}:/usr/bin`);
  });

  test('says so — which Node a pipeline ran on is never changed silently', async () => {
    const stderr = capture();
    await runGate({
      cwd: dir,
      spawn: exits(0),
      stdout: capture(),
      stderr,
      env: { PATH: '/usr/bin' },
      pinEnv: pinnedRepo('22.22.3', { installed: true }),
    });
    expect(stderr.text()).toContain('running the check on Node 22.22.3');
    expect(stderr.text()).toContain('.nvmrc pins 22.22.3');
    expect(stderr.text()).toContain('this hook started on 24.9.0');
  });

  test('leaves a healthy environment alone', async () => {
    const { spawn, path } = capturingSpawn();
    const stderr = capture();
    await runGate({
      cwd: dir,
      spawn,
      stdout: capture(),
      stderr,
      env: { PATH: '/usr/bin' },
      // The running Node already satisfies the pin: nothing to do.
      pinEnv: pinnedRepo('24.9.0', { installed: true }),
    });
    expect(path()).toBe('/usr/bin');
    expect(stderr.text()).not.toContain('running the check on Node');
  });

  test('CHECKRIDE_NODE_BIN=off declines to align at all', async () => {
    const { spawn, path } = capturingSpawn();
    const pinned = pinnedRepo('22.22.3', { installed: true });
    await runGate({
      cwd: dir,
      spawn,
      stdout: capture(),
      stderr: capture(),
      env: { PATH: '/usr/bin' },
      pinEnv: { ...pinned, variable: () => 'off' },
    });
    expect(path()).toBe('/usr/bin');
  });

  test('strips CHECKRIDE_CONFIG, CHECKRIDE_BASE, CHECKRIDE_DEFAULTS and CHECKRIDE_PINS, so the check reads the repo’s own config, base and pins', async () => {
    let seen: Record<string, string | undefined> = {};
    await runGate({
      cwd: dir,
      spawn: (_command, _args, opts) => { seen = opts.env; return Promise.resolve(0); },
      stdout: capture(),
      stderr: capture(),
      env: { PATH: '/usr/bin', CHECKRIDE_CONFIG: '/agent/ci.json', CHECKRIDE_BASE: 'origin/pr-base', CHECKRIDE_DEFAULTS: '/agent/defaults.json', CHECKRIDE_PINS: '/agent/mise.toml' },
      pinEnv: pinEnv(),
    });
    expect(seen).toEqual({ PATH: '/usr/bin' });
  });

  // F47
  test('strips CHECKRIDE_OUT, so the check writes .check/ and the verdict reads what it wrote', async () => {
    let seen: Record<string, string | undefined> = {};
    const stdout = capture();
    const result = await runGate({
      cwd: dir,
      spawn: async (_command, _args, opts) => {
        seen = opts.env;
        await mkdir(join(dir, '.check'), { recursive: true });
        await writeFile(join(dir, '.check', 'summary.json'), JSON.stringify({
          schema_version: 1,
          timestamp: new Date().toISOString(),
          ok: false,
          checks_run: 1,
          total_duration_ms: 10,
          checks: [{ adapter: 'oxlint', name: 'lint', description: 'lint', ok: false, exit_code: 1, duration_ms: 10, output_file: null }],
        }));
        return 1;
      },
      stdout,
      stderr: capture(),
      env: { PATH: '/usr/bin', CHECKRIDE_OUT: '/agent/out' },
      pinEnv: pinEnv(),
    });
    expect(seen).toEqual({ PATH: '/usr/bin' });
    // A red the gate read from `.check/` blocks with that run's failures.
    expect(result.exitCode).toBe(2);
    expect(stdout.text()).toContain('1 of 1 failed: lint');
  });

  test('CHECKRIDE_NODE_BIN=<dir> is used verbatim, whatever the layouts hold', async () => {
    const { spawn, path } = capturingSpawn();
    await runGate({
      cwd: dir,
      spawn,
      stdout: capture(),
      stderr: capture(),
      env: { PATH: '/usr/bin' },
      pinEnv: { ...pinEnv(), variable: () => '/opt/node22/bin' },
    });
    expect(path()).toBe('/opt/node22/bin:/usr/bin');
  });
});

/**
 * Cursor loads a repo's `.claude/settings.json` hooks alongside its own and runs
 * every matching source, so a repo wired for both harnesses would fire two full
 * pipelines into one `.check/` for a single turn. The Claude-protocol run is the
 * one that stands down — only when a Cursor gate is actually registered, so a
 * stale environment variable costs a duplicate run, never the gate.
 */
describe('runGate — deferring to a native Cursor gate', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'checkride-gate-defer-'));
    await mkdir(join(dir, '.check'), { recursive: true });
    await writeFile(join(dir, DIRTY_MARKER), '');
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const underCursor = { CURSOR_PROJECT_DIR: '/repo' };

  async function writeCursorHooks(command: string): Promise<void> {
    await mkdir(join(dir, '.cursor'), { recursive: true });
    await writeFile(join(dir, '.cursor', 'hooks.json'), JSON.stringify({ hooks: { stop: [{ command }] } }));
  }

  test('stands down when Cursor is running the repo’s Claude hooks', async () => {
    await writeCursorHooks('sh .cursor/hooks/checkride-gate.sh');
    const result = await runGate({ cwd: dir, harness: 'claude', spawn: never, env: underCursor, stdout: capture(), stderr: capture() });
    expect(result).toEqual({ exitCode: 0, ran: false, green: true, refusal: null });
  });

  test('leaves the edit marker for the Cursor gate that will run', async () => {
    await writeCursorHooks('sh .cursor/hooks/checkride-gate.sh');
    await runGate({ cwd: dir, harness: 'claude', spawn: never, env: underCursor, stdout: capture(), stderr: capture() });
    expect(existsSync(join(dir, DIRTY_MARKER))).toBe(true);
  });

  test('does not stand down for the cursor protocol itself — that is the gate', async () => {
    await writeCursorHooks('sh .cursor/hooks/checkride-gate.sh');
    const result = await runGate({ cwd: dir, harness: 'cursor', spawn: exits(1), env: underCursor, stdout: capture(), stderr: capture() });
    expect(result.ran).toBe(true);
  });

  test('runs normally under Claude Code, however the repo is wired', async () => {
    await writeCursorHooks('sh .cursor/hooks/checkride-gate.sh');
    const result = await runGate({ cwd: dir, harness: 'claude', spawn: exits(1), env: {}, stdout: capture(), stderr: capture() });
    expect(result).toEqual({ exitCode: 2, ran: true, green: false, refusal: null });
  });

  test('runs when Cursor has hooks but no checkride gate among them', async () => {
    await writeCursorHooks('./notify.sh');
    const result = await runGate({ cwd: dir, harness: 'claude', spawn: exits(1), env: underCursor, stdout: capture(), stderr: capture() });
    expect(result.ran).toBe(true);
  });

  test('runs when there is no Cursor config at all', async () => {
    const result = await runGate({ cwd: dir, harness: 'claude', spawn: exits(1), env: underCursor, stdout: capture(), stderr: capture() });
    expect(result.ran).toBe(true);
  });
});

/**
 * The gate profile — a narrower run for the stop hook than for `check` itself.
 *
 * The gate fires on every turn that touched a file, and a full pipeline is
 * minutes in a large repo. Paid per edit, that is enough friction that the
 * rational response is to switch the gate off, which loses the guarantee
 * outright. A profile is the middle, and the whole of its cost is that its green
 * means less — so the tests that matter here are the ones about saying so.
 */
describe('runGate — the gate profile', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-gate-profile-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  test('with no package.json, runs the checkride mise pins, or the one on PATH, as a hard gate (R6.6)', async () => {
    let seen: readonly string[] = [];
    const spawn: GateSpawn = (command, args) => {
      seen = [command, ...args];
      return Promise.resolve(1);
    };
    await writeFile(join(dir, 'mise.toml'), '[tools]\n"npm:checkride" = "0.14.0"\n');
    const stderr = capture();
    await runGate({ cwd: dir, spawn, stdout: capture(), stderr, pinEnv: pinEnv(), profile: { only: ['types'] } });
    expect(seen).toEqual(['mise', 'exec', '--', 'checkride', '--strict', '--digest', '--only', 'types']);
    expect(stderr.text()).toContain('Run `mise exec -- checkride triage` for full triage.');
    expect(stderr.text()).toContain('run `mise exec -- checkride` for the rest');

    await rm(join(dir, 'mise.toml'));
    await runGate({ cwd: dir, spawn, stdout: capture(), stderr: capture(), pinEnv: pinEnv(), profile: null });
    expect(seen).toEqual(['checkride', '--strict', '--digest']);
  });

  test('appends the profile after the gate’s own flags, so the profile wins', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { check: 'checkride' } }));
    const { spawn, args } = capturingArgs();
    await runGate({
      cwd: dir,
      spawn,
      stdout: capture(),
      stderr: capture(),
      pinEnv: pinEnv(),
      profile: { only: ['types', 'lint'], changed: true },
    });
    expect(args()).toEqual(['run', 'check', '--strict', '--digest', '--only', 'types,lint', '--changed']);
  });

  test('npm still gets its `--` before any of them', async () => {
    const { spawn, args } = capturingArgs();
    await writeFile(join(dir, 'package.json'), '{}');
    await runGate({ cwd: dir, pm: 'npm', spawn, stdout: capture(), stderr: capture(), pinEnv: pinEnv(), profile: { only: ['types'] } });
    expect(args()).toEqual(['run', 'check', '--', '--strict', '--digest', '--only', 'types']);
  });

  /**
   * The point of the whole feature, and its price. A gate that ran two of
   * eighteen slots and reported a bare `green ✔` has told the reader the work is
   * done, which is exactly what it does not know.
   */
  test('a narrowed green names its narrowing', async () => {
    const stdout = capture();
    await runGate({
      cwd: dir,
      spawn: exits(0),
      stdout,
      stderr: capture(),
      env: terminal,
      pinEnv: pinEnv(),
      profile: { only: ['types', 'lint'] },
      now: fakeClock(4100),
    });
    const { systemMessage } = JSON.parse(stdout.text()) as { systemMessage: string };
    expect(systemMessage).toBe('\n\ncheckride green in 4.1s ✔ (only types, lint)');
  });

  test('a narrowed red says the same, and points past itself', async () => {
    const stderr = capture();
    const stdout = capture();
    await runGate({
      cwd: dir,
      spawn: exits(1),
      stdout,
      stderr,
      pinEnv: pinEnv(),
      profile: { skip: ['test', 'mutation'] },
    });
    expect((JSON.parse(stdout.text()) as { systemMessage: string }).systemMessage).toContain('without test, mutation');
    // Fixing what the profile found may not be enough; say where the rest is.
    expect(stderr.text()).toContain('ran a profile, not the full check');
  });

  /** No profile, no clause: the note must not appear on a run that was complete. */
  test('a gate with no profile reports exactly what it did before', async () => {
    const stdout = capture();
    await runGate({
      cwd: dir,
      spawn: exits(0),
      stdout,
      stderr: capture(),
      env: terminal,
      pinEnv: pinEnv(),
      profile: null,
      now: fakeClock(4100),
    });
    expect((JSON.parse(stdout.text()) as { systemMessage: string }).systemMessage).toBe('\n\ncheckride green in 4.1s ✔');
  });

  test('reads the profile from checkride.config.json when none is passed', async () => {
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ gate: { only: ['types'] } }));
    const { spawn, args } = capturingArgs();
    const stdout = capture();
    await runGate({ cwd: dir, spawn, stdout, stderr: capture(), pinEnv: pinEnv() });
    expect(args()).toContain('--only');
    expect((JSON.parse(stdout.text()) as { systemMessage: string }).systemMessage).toContain('only types');
  });

  /**
   * A typo in the profile is a config mistake, and the gate says so before it
   * spawns anything. Left to the run, the check would refuse `--only`, a flag
   * nobody typed, and the gate would read the missing summary as a red.
   */
  test('a profile token no check answers to blocks naming its key, and nothing runs', async () => {
    const cases: readonly (readonly [GateProfile, string])[] = [
      [{ only: ['types', 'lints'] }, "unknown token 'lints' in gate.only"],
      [{ skip: ['api:lint'] }, "unknown token 'api:lint' in gate.skip"],
    ];
    for (const [profile, message] of cases) {
      const { spawn, args } = capturingArgs();
      const stdout = capture();
      const stderr = capture();
      const result = await runGate({ cwd: dir, spawn, stdout, stderr, pinEnv: pinEnv(), profile });
      expect(result).toMatchObject({ exitCode: 2, green: false, refusal: expect.stringContaining('gate profile') });
      const body = JSON.parse(stdout.text()) as { decision: string; reason: string };
      expect(body.decision).toBe('block');
      expect(body.reason).toContain('could not run');
      expect(body.reason).toContain(message);
      expect(body.reason).toContain('Valid tokens: types, format, lint');
      expect(stderr.text()).toContain(message);
      expect(args()).toEqual([]);
    }
  });

  /**
   * A config the gate can't read is a mistake of the repo's too, so it blocks
   * the same way, naming it, rather than exiting 2 as a broken hook would.
   */
  test('a config the gate can’t read blocks naming the mistake, and under Cursor rides a followup at exit 0', async () => {
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ gate: { only: 'lint' } }));
    const { spawn, args } = capturingArgs();
    const stdout = capture();
    const result = await runGate({ cwd: dir, spawn, stdout, stderr: capture(), pinEnv: pinEnv() });
    expect(result).toMatchObject({ exitCode: 2, ran: true, green: false, refusal: "checkride.config.json can't be read" });
    const body = JSON.parse(stdout.text()) as { decision: string; reason: string };
    expect(body.decision).toBe('block');
    expect(body.reason).toContain('could not run');
    expect(body.reason).toContain('gate.only must be a list of check names (got "lint")');
    const cursor = capture();
    expect((await runGate({ cwd: dir, harness: 'cursor', spawn, stdout: cursor, stderr: capture(), pinEnv: pinEnv() })).exitCode).toBe(0);
    expect((JSON.parse(cursor.text()) as { followup_message: string }).followup_message).toContain('gate.only must be a list of check names');
    expect(args()).toEqual([]);
  });

  /** Cursor reads a non-zero stop hook as a broken one, so the same refusal rides its followup at exit 0. */
  test('under Cursor the same refusal is a followup at exit 0', async () => {
    const { spawn, args } = capturingArgs();
    const stdout = capture();
    const result = await runGate({
      cwd: dir, harness: 'cursor', spawn, stdout, stderr: capture(), pinEnv: pinEnv(), profile: { only: ['lints'] },
    });
    expect(result.exitCode).toBe(0);
    expect((JSON.parse(stdout.text()) as { followup_message: string }).followup_message).toContain("'lints' in gate.only");
    expect(args()).toEqual([]);
  });

  test('the profile from checkride.config.json is checked against its custom checks', async () => {
    const checks = { licenses: { command: 'node', args: ['-e', ''] } };
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ checks, gate: { only: ['licenses'] } }));
    const passed = capturingArgs();
    await runGate({ cwd: dir, spawn: passed.spawn, stdout: capture(), stderr: capture(), pinEnv: pinEnv() });
    expect(passed.args()).toContain('licenses');

    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ gate: { only: ['licenses'] } }));
    const refused = capturingArgs();
    const stdout = capture();
    await runGate({ cwd: dir, spawn: refused.spawn, stdout, stderr: capture(), pinEnv: pinEnv() });
    expect(stdout.text()).toContain("unknown token 'licenses' in gate.only");
    expect(refused.args()).toEqual([]);
  });

  /**
   * `"gate": {}` narrows nothing, so carrying it forward would put narrowing
   * words on a verdict that was the full check — a warning that means the
   * opposite of the truth.
   */
  test('an empty profile is no profile at all', async () => {
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ gate: {} }));
    expect(gateProfile(dir)).toBeNull();

    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ gate: { only: [] } }));
    expect(gateProfile(dir)).toBeNull();
  });

  test('a repo with no config runs the whole check', async () => {
    expect(gateProfile(dir)).toBeNull();
  });

  /**
   * A preflight narrows nothing, so it must not put narrowing words on a
   * verdict that was the full check — the same failure `"gate": {}` would cause.
   */
  test('a preflight alone is not a profile', async () => {
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ gate: { preflight: 'x.sh' } }));
    expect(gatePreflight(dir)).toBe('x.sh');
    expect(gateProfile(dir)).toBeNull();
  });

  test('no preflight is declared unless the key is there and non-empty', async () => {
    expect(gatePreflight(dir)).toBeNull();

    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ gate: { only: ['types'] } }));
    expect(gatePreflight(dir)).toBeNull();

    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ gate: { preflight: '' } }));
    expect(gatePreflight(dir)).toBeNull();
    // A local target's own file, whose `include` lists files and names no config to read.
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ lang: 'bash', include: ['*.zsh'] }));
    expect(gatePreflight(dir)).toBeNull();
  });
});

/**
 * `gate --suite <name>` gates a named suite; the hook, which passes no flag,
 * always gates the default one. The suite reaches the check as a flag and
 * never through the environment, where the gate strips it.
 */
describe('runGate — named suites', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'checkride-gate-suite-'));
    await writeFile(join(dir, 'package.json'), JSON.stringify({ scripts: { check: 'checkride' } }));
    await writeFile(join(dir, 'checkride.evals.config.json'), '{}');
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const EVALS = suiteNamed('evals');
  type Seen = { args: readonly string[]; env: Record<string, string | undefined> };

  /** A spawn that records what it was given and writes a summary of one failed check into `out`. */
  function redInto(out: string, seen: Seen[] = []): GateSpawn {
    return async (_command, args, opts) => {
      seen.push({ args, env: opts.env });
      await mkdir(join(dir, out), { recursive: true });
      await writeFile(join(dir, out, 'summary.json'), JSON.stringify({
        schema_version: 1,
        timestamp: new Date().toISOString(),
        ok: false,
        checks_run: 1,
        total_duration_ms: 10,
        checks: [{ adapter: 'oxlint', name: 'lint', description: 'lint', ok: false, exit_code: 1, duration_ms: 10, output_file: null }],
      }));
      return 1;
    };
  }

  test('a bare gate strips a stray CHECKRIDE_SUITE and passes no --suite, so it gates the default suite', async () => {
    const seen: Seen[] = [];
    const stdout = capture();
    const result = await runGate({
      cwd: dir, pm: 'pnpm', spawn: redInto('.check', seen), stdout, stderr: capture(),
      env: { PATH: '/usr/bin', CHECKRIDE_SUITE: 'evals' }, pinEnv: pinEnv(),
    });
    expect(seen).toEqual([{ args: ['run', 'check', '--strict', '--digest'], env: { PATH: '/usr/bin' } }]);
    expect(result.exitCode).toBe(2);
    // The verdict reads the default suite's directory and names its files.
    expect(stdout.text()).toContain('1 of 1 failed: lint');
    expect(stdout.text()).toContain('read .check/summary.json');
    expect(stdout.text()).not.toContain('suites');
  });

  test('the gate strips CHECKRIDE_ANNOTATE, so the check it spawns writes no annotation into the hook’s output', async () => {
    const seen: Seen[] = [];
    const stdout = capture();
    const stderr = capture();
    const result = await runGate({
      cwd: dir, pm: 'pnpm', spawn: redInto('.check', seen), stdout, stderr,
      env: { PATH: '/usr/bin', CHECKRIDE_ANNOTATE: 'github', GITHUB_ACTIONS: 'true' }, pinEnv: pinEnv(),
    });
    // The variable is gone and no --annotate flag stands in for it; one the gate has no use for passes through.
    expect(seen).toEqual([{ args: ['run', 'check', '--strict', '--digest'], env: { PATH: '/usr/bin', GITHUB_ACTIONS: 'true' } }]);
    expect(result.exitCode).toBe(2);
    expect(`${stdout.text()}${stderr.text()}`).not.toContain('::error');
  });

  test('the gate strips CHECKRIDE_SUMMARY, so the check it spawns appends no table to a CI job’s step summary', async () => {
    const seen: Seen[] = [];
    await runGate({
      cwd: dir, pm: 'pnpm', spawn: redInto('.check', seen), stdout: capture(), stderr: capture(),
      env: { PATH: '/usr/bin', CHECKRIDE_SUMMARY: 'github', GITHUB_STEP_SUMMARY: '/tmp/summary.md' }, pinEnv: pinEnv(),
    });
    // The variable is gone and no --summary flag stands in for it; the file it would name passes through untouched.
    expect(seen).toEqual([{ args: ['run', 'check', '--strict', '--digest'], env: { PATH: '/usr/bin', GITHUB_STEP_SUMMARY: '/tmp/summary.md' } }]);
  });

  test('gate --suite passes the suite as a flag, still strips the variable, and reads the suite’s directory', async () => {
    const seen: Seen[] = [];
    const stdout = capture();
    const stderr = capture();
    const result = await runGate({
      cwd: dir, pm: 'pnpm', suite: 'evals', spawn: redInto(EVALS.out, seen), stdout, stderr,
      env: { PATH: '/usr/bin', CHECKRIDE_SUITE: 'perf' }, pinEnv: pinEnv(),
    });
    expect(seen).toEqual([{ args: ['run', 'check', '--strict', '--digest', '--suite', 'evals'], env: { PATH: '/usr/bin' } }]);
    expect(result).toMatchObject({ exitCode: 2, green: false, refusal: null });
    expect(stdout.text()).toContain('1 of 1 failed: lint');
    expect(stderr.text()).toContain('read .check/suites/evals/summary.json, fix the failing slot');
    expect(stderr.text()).toContain('Run `pnpm exec checkride triage --suite evals` for full triage.');
  });

  test('npm reaches the script’s flags after its --, the suite among them', async () => {
    const seen: Seen[] = [];
    await runGate({ cwd: dir, pm: 'npm', suite: 'evals', spawn: redInto(EVALS.out, seen), stdout: capture(), stderr: capture(), env: {}, pinEnv: pinEnv() });
    expect(seen[0]?.args).toEqual(['run', 'check', '--', '--strict', '--digest', '--suite', 'evals']);
  });

  test('gate --suite never reads the default suite’s summary as its own verdict', async () => {
    const stderr = capture();
    // The check wrote the default suite's directory, as a script that drops its flags would.
    await runGate({ cwd: dir, pm: 'pnpm', suite: 'evals', spawn: redInto('.check'), stdout: capture(), stderr, env: {}, pinEnv: pinEnv() });
    expect(stderr.text()).toContain('this run wrote no .check/suites/evals/summary.json, so nothing in .check/suites/evals/ describes it — run `pnpm check --suite evals` to see why');
  });

  test('a green suite gate leaves the edit marker for the default suite’s gate, which clears it', async () => {
    await mkdir(join(dir, '.check'), { recursive: true });
    await writeFile(join(dir, DIRTY_MARKER), '');
    const green = { cwd: dir, pm: 'pnpm' as const, spawn: exits(0), stdout: capture(), stderr: capture(), env: {}, pinEnv: pinEnv() };
    expect((await runGate({ ...green, suite: 'evals', ifDirty: true })).green).toBe(true);
    expect(existsSync(join(dir, DIRTY_MARKER))).toBe(true);
    expect((await runGate({ ...green, ifDirty: true })).green).toBe(true);
    expect(existsSync(join(dir, DIRTY_MARKER))).toBe(false);
  });

  test('gate --suite reads the gate profile of the suite’s config, not the repo’s', async () => {
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ gate: { skip: ['test'] } }));
    await writeFile(join(dir, 'checkride.evals.config.json'), JSON.stringify({ checks: { evals: { command: 'node' } }, gate: { only: ['evals'] } }));
    const seen: Seen[] = [];
    await runGate({ cwd: dir, pm: 'pnpm', suite: 'evals', spawn: redInto(EVALS.out, seen), stdout: capture(), stderr: capture(), env: {}, pinEnv: pinEnv() });
    expect(seen[0]?.args).toEqual(['run', 'check', '--strict', '--digest', '--only', 'evals', '--suite', 'evals']);
  });

  test('a suite profile naming a check the suite doesn’t declare blocks, naming the suite’s config', async () => {
    // `lint` is a slot of the default suite, and no check of this one.
    await writeFile(join(dir, 'checkride.evals.config.json'), JSON.stringify({ checks: { evals: { command: 'node' } }, gate: { only: ['lint'] } }));
    const stderr = capture();
    const result = await runGate({ cwd: dir, pm: 'pnpm', suite: 'evals', spawn: never, stdout: capture(), stderr, env: {}, pinEnv: pinEnv() });
    expect(result.green).toBe(false);
    expect(stderr.text()).toContain('Fix `gate` in checkride.evals.config.json.');
  });

  /** npm hands a script's flags to npm itself unless `--` comes first, so a follow-up without it would run the default suite. */
  test('each command a suite verdict names reaches the suite under npm, behind its --', async () => {
    await writeFile(join(dir, 'checkride.evals.config.json'), JSON.stringify({ checks: { evals: { command: 'node' }, judge: { command: 'node' } }, gate: { only: ['evals'] } }));
    const stderr = capture();
    // The check wrote nothing into the suite's directory, so the verdict names the command to run.
    await runGate({ cwd: dir, pm: 'npm', suite: 'evals', spawn: exits(1), stdout: capture(), stderr, env: {}, pinEnv: pinEnv() });
    expect(stderr.text()).toContain('run `npm run check -- --suite evals` to see why');
    expect(stderr.text()).toContain('Run `npx --no-install checkride triage --suite evals` for full triage.');
    expect(stderr.text()).toContain('This gate ran a profile, not the full check — run `npm run check -- --suite evals` for the rest.');
    expect(stderr.text()).not.toContain('npm run check --suite');
  });

  test('a launch refusal under a suite names the suite’s check to run by hand, behind npm’s --', async () => {
    const stderr = capture();
    await runGate({ cwd: dir, pm: 'npm', suite: 'evals', spawn: printing(PNPM_ENGINE_REFUSAL), stdout: capture(), stderr, env: {}, pinEnv: pinEnv() });
    expect(stderr.text()).toContain('Run `npm run check -- --suite evals` in a terminal to see the same failure directly.');
    expect(stderr.text()).toContain('`.check/suites/evals/` holds nothing from this turn');
  });

  test('the default suite’s verdict names commands each package manager runs from the repo', async () => {
    for (const [pm, check, triage] of [
      ['pnpm', 'pnpm check', 'pnpm exec checkride triage'],
      ['npm', 'npm run check', 'npm exec checkride triage'],
      ['yarn', 'yarn run check', 'yarn exec checkride triage'],
      ['bun', 'bun run check', 'bunx --no-install checkride triage'],
    ] as const) {
      const stderr = capture();
      await runGate({ cwd: dir, pm, spawn: exits(1), stdout: capture(), stderr, env: {}, pinEnv: pinEnv() });
      expect(stderr.text()).toContain(`run \`${check}\` to see why`);
      expect(stderr.text()).toContain(`Run \`${triage}\` for full triage.`);
    }
  });

  /**
   * `gate --suite <name>` hands the name through as typed. A name that is no
   * suite's is the repo's to fix, so it blocks in the harness's protocol: a
   * usage error's bare exit 2 is a broken hook to Cursor, which then lets the
   * turn end.
   */
  describe('a name --suite can’t gate', () => {
    const cases = [
      ['perf', "--suite names 'perf', which has no config"],
      ['Evals', 'invalid suite name "Evals"'],
      ['', '--suite was passed with no name'],
    ] as const;

    for (const [name, problem] of cases) {
      test(`${JSON.stringify(name)} blocks under Claude Code with a decision body and the reason, and nothing spawns`, async () => {
        const stdout = capture();
        const stderr = capture();
        const result = await runGate({ cwd: dir, pm: 'pnpm', suite: name, spawn: never, stdout, stderr, env: {}, pinEnv: pinEnv() });
        expect(result).toMatchObject({ exitCode: 2, ran: true, green: false, refusal: "the suite --suite names can't be gated" });
        const body = JSON.parse(stdout.text()) as { decision: string; reason: string; systemMessage: string };
        expect(body.decision).toBe('block');
        expect(body.reason).toContain('checkride: the gate could not run');
        expect(body.reason).toContain(problem);
        expect(body.reason).toContain('Nothing ran: no check executed and no artifact was written.');
        expect(body.systemMessage).toContain("checkride could not run in");
        expect(stderr.text()).toContain(problem);
      });

      test(`${JSON.stringify(name)} answers Cursor with a followup_message and exit 0`, async () => {
        const stdout = capture();
        const stderr = capture();
        const result = await runGate({ cwd: dir, pm: 'pnpm', harness: 'cursor', suite: name, spawn: never, stdout, stderr, env: {}, pinEnv: pinEnv() });
        expect(result).toMatchObject({ exitCode: 0, green: false });
        const body = JSON.parse(stdout.text()) as Record<string, string>;
        expect(Object.keys(body)).toEqual(['followup_message']);
        expect(body['followup_message']).toContain(problem);
        expect(stderr.text()).toBe('');
      });
    }

    test('the listing of suites that do exist rides in the verdict', async () => {
      const stdout = capture();
      await runGate({ cwd: dir, pm: 'pnpm', suite: 'perf', spawn: never, stdout, stderr: capture(), env: {}, pinEnv: pinEnv() });
      expect((JSON.parse(stdout.text()) as { reason: string }).reason).toContain('the suites here are evals');
    });

    test('a name that is a suite’s gates it, as the resolved suite does', async () => {
      const seen: Seen[] = [];
      await runGate({ cwd: dir, pm: 'pnpm', suite: 'evals', spawn: redInto(EVALS.out, seen), stdout: capture(), stderr: capture(), env: { CHECKRIDE_SUITE: 'perf' }, pinEnv: pinEnv() });
      expect(seen[0]?.args).toEqual(['run', 'check', '--strict', '--digest', '--suite', 'evals']);
    });
  });

  test('a suite config the gate can’t read blocks, naming the file by its short name', async () => {
    await writeFile(join(dir, 'checkride.evals.config.json'), '{ not json');
    const stderr = capture();
    const result = await runGate({ cwd: dir, pm: 'pnpm', suite: 'evals', spawn: never, stdout: capture(), stderr, env: {}, pinEnv: pinEnv() });
    expect(result.refusal).toBe("checkride.evals.config.json can't be read");
    expect(stderr.text()).toContain('invalid checkride.evals.config.json:');
    expect(stderr.text()).not.toContain(join(dir, 'checkride.evals.config.json'));
    expect(stderr.text()).toContain('Fix checkride.evals.config.json.');
  });
});
