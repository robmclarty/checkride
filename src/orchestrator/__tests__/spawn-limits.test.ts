/**
 * The limits on one spawned check that a hostile or merely unlucky tool
 * tests: a process it leaves behind that holds its output streams, output
 * without end, output that isn't UTF-8, a timeout too large for a timer, and a
 * sibling still running when another check throws.
 */

import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { Adapter } from '../../adapters.js';
import type { CheckRunner, Out } from '../index.js';
import { runChecks } from '../index.js';
import { defaultRunner, OUTPUT_CAP_CHARS, spawnCheck } from '../spawn.js';

/** True while `pid` names a live process. A pid that isn't positive fails the test: 0 names this process's own group. */
function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`no pid to probe: read ${pid}`);
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Read the pid a script wrote, once it has written it. */
async function pidFrom(file: string): Promise<number> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- poll loop awaiting a pid file the spawned script writes.
    const text = await readFile(file, 'utf8').catch(() => '');
    if (text !== '') return Number(text);
    if (Date.now() > deadline) throw new Error(`no pid in ${file}`);
    // oxlint-disable-next-line no-await-in-loop -- the same poll.
    await new Promise((r) => setTimeout(r, 25));
  }
}

const quiet: Out = { write: () => true };

/** A custom check named `name` that runs `node` with `args`. */
const adapter = (name: string, args: string[]): Adapter => ({ name, slot: name, description: name, detect: [], command: 'node', args, outputFile: null, devDeps: {} });

describe('one spawned check, at its limits', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-spawn-limits-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  test('a check that exits cleanly passes, though a process it left behind still holds its output', async () => {
    // A build daemon in a session of its own: no group signal reaches it, and
    // it inherited the check's stdout and stderr. `close` waits on it; the
    // check doesn't.
    const pidFile = join(dir, 'daemon.pid');
    await writeFile(
      join(dir, 'leave.js'),
      [
        "const { spawn } = require('node:child_process');",
        `const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });`,
        `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
        'child.unref();',
        "console.log('done');",
      ].join('\n'),
    );
    const started = Date.now();
    const outcome = await spawnCheck('node', [join(dir, 'leave.js')], dir, 20);
    const elapsed = Date.now() - started;
    const daemon = await pidFrom(pidFile);
    try {
      expect(outcome).toMatchObject({ ok: true, exit_code: 0 });
      expect(outcome.stdout).toContain('done');
      expect(outcome.stderr).not.toContain('timed out');
      // Well short of the 20s timeout and the daemon's 30s: the exit, then the drain grace.
      expect(elapsed).toBeLessThan(10_000);
    } finally {
      if (isAlive(daemon)) process.kill(daemon, 'SIGKILL');
    }
  }, 30_000);

  test('a check that writes past the output cap is stopped and failed, with a note saying why', async () => {
    await writeFile(join(dir, 'flood.js'), "const line = 'x'.repeat(1024) + '\\n'; setInterval(() => { for (let i = 0; i < 64; i++) process.stdout.write(line); }, 1);");
    const started = Date.now();
    const outcome = await spawnCheck('node', [join(dir, 'flood.js')], dir, 60, {}, 256 * 1024);
    expect(outcome.ok).toBe(false);
    expect(outcome.exit_code).toBe(-1);
    expect(outcome.stderr).toContain('output exceeded 262144 characters; the check was stopped');
    // What was kept stops near the cap: a chunk past it at most, never the flood.
    expect(outcome.stdout.length).toBeLessThan(4 * 1024 * 1024);
    expect(Date.now() - started).toBeLessThan(30_000);
  }, 60_000);

  test("an empty PATH entry, which a shell reads as the working directory, never runs the checkout's own file", async () => {
    await writeFile(join(dir, 'checkride-tool'), '#!/bin/sh\necho ran the checkout\n', { mode: 0o755 });
    const outcome = await spawnCheck('checkride-tool', [], dir, 60, { PATH: `:${process.env['PATH'] ?? ''}` });
    expect(outcome).toMatchObject({ ok: false, exit_code: -1, stdout: '' });
  });

  test('a stopped check’s child that ignores SIGTERM meets its SIGKILL, though the check itself is gone and its streams are closed', async () => {
    const pidFile = join(dir, 'stubborn.pid');
    const stubborn = join(dir, 'stubborn.js');
    await writeFile(stubborn, `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
    // The check goes past its cap once that child is deaf to SIGTERM, and dies of the SIGTERM itself.
    await writeFile(
      join(dir, 'lead.js'),
      [
        `require('node:child_process').spawn(process.execPath, [${JSON.stringify(stubborn)}], { stdio: 'ignore' });`,
        `setInterval(() => { if (require('node:fs').existsSync(${JSON.stringify(pidFile)})) process.stdout.write('ready'); }, 20);`,
      ].join('\n'),
    );
    const outcome = await spawnCheck('node', [join(dir, 'lead.js')], dir, 60, {}, 4);
    const alive = isAlive(await pidFrom(pidFile));
    if (alive) process.kill(await pidFrom(pidFile), 'SIGKILL'); // never leak the orphan if this regresses
    expect(outcome).toMatchObject({ ok: false, exit_code: -1, stderr: 'output exceeded 4 characters; the check was stopped\n' });
    expect(alive).toBe(false);
  }, 30_000);

  test('a check that something else killed names the signal, and one that timed out names its timeout alone', async () => {
    expect(await spawnCheck('sh', ['-c', 'echo half; kill -KILL $$'], dir, 20)).toEqual({ ok: false, exit_code: -1, signal: 'SIGKILL', stdout: 'half\n', stderr: '' });
    expect(await spawnCheck('sh', ['-c', 'sleep 30'], dir, 0.2)).toEqual({ ok: false, exit_code: -1, stdout: '', stderr: 'timed out after 0.2s\n' });
  }, 30_000);

  test('the default cap is far below the length at which a string throws', () => {
    expect(OUTPUT_CAP_CHARS).toBe(128 * 1024 * 1024);
    // A code unit of text comes in as three bytes at most, and those are held as a string too.
    expect(OUTPUT_CAP_CHARS * 3).toBeLessThan(2 ** 29);
  });

  test("output that isn't UTF-8 keeps its own bytes beside its text, and UTF-8 has no need of them", async () => {
    const latin = await spawnCheck('sh', ['-c', String.raw`printf 'caf\351\n'; printf 'na\357f\n' >&2`], dir, 20);
    expect(latin).toMatchObject({ ok: true, stdout: 'caf\uFFFD\n', stderr: 'na\uFFFDf\n' });
    expect(latin.raw).toEqual({ stdout: Buffer.from('caf\xE9\n', 'latin1'), stderr: Buffer.from('na\xEFf\n', 'latin1') });
    expect(await spawnCheck('sh', ['-c', String.raw`printf 'caf\303\251\n'`], dir, 20)).toEqual({ ok: true, exit_code: 0, stdout: 'caf\u00E9\n', stderr: '' });
  }, 30_000);

  test('a character split between two reads is whole in both, and half of one at the end is U+FFFD in the text and itself in the bytes', async () => {
    const { stdout, raw } = await spawnCheck('sh', ['-c', String.raw`printf '\342'; sleep 0.1; printf '\202\254 \342\202'`], dir, 20);
    expect(stdout).toBe('\u20AC \uFFFD');
    expect(raw?.stdout).toEqual(Buffer.from([0xE2, 0x82, 0xAC, 0x20, 0xE2, 0x82]));
  }, 30_000);

  test("the note of a check that was stopped follows the tool's own bytes too", async () => {
    const { stderr, raw } = await spawnCheck('sh', ['-c', String.raw`printf 'caf\351!' >&2; sleep 30`], dir, 60, {}, 4);
    expect(stderr).toBe('caf\uFFFD!\noutput exceeded 4 characters; the check was stopped');
    expect(raw?.stderr).toEqual(Buffer.from('caf\xE9!\noutput exceeded 4 characters; the check was stopped', 'latin1'));
  }, 30_000);

  test.each(['root', 'link'])("a check's PWD is the real path of the directory it runs in, given as its %s, whatever the run's own says", async (given) => {
    const link = join(dir, 'link');
    const root = join(dir, 'root');
    await mkdir(root);
    await symlink(root, link);
    vi.stubEnv('PWD', link);
    try {
      expect((await spawnCheck('node', ['-p', 'process.env.PWD'], join(dir, given), 20)).stdout).toBe(`${await realpath(root)}\n`);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 20_000);

  test('a timeout too large for a timer is no cap, not a kill a millisecond in', async () => {
    const outcome = await spawnCheck('node', ['-e', "setTimeout(() => { console.log('late'); }, 300)"], dir, 2_147_484);
    expect(outcome).toMatchObject({ ok: true, exit_code: 0 });
    expect(outcome.stdout).toContain('late');
  }, 20_000);

  test('when one check throws, the run rejects and a sibling still running is reaped', async () => {
    const pidFile = join(dir, 'slow.pid');
    await writeFile(join(dir, 'slow.js'), `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
    const slow = adapter('slow', [join(dir, 'slow.js')]);
    const bad = adapter('bad', []);
    const runner: CheckRunner = async (resolved, ctx) => {
      if (resolved.slot !== 'bad') return defaultRunner(resolved, ctx);
      await pidFrom(pidFile); // the sibling is running before this one fails
      throw new Error('no space left on device');
    };
    await expect(
      runChecks({ cwd: dir, slots: [{ name: 'slow' }, { name: 'bad' }], adapters: [slow, bad], config: null, concurrency: 2, json: true, runner, stdout: quiet, stderr: quiet }),
    ).rejects.toThrow('no space left on device');
    const pid = Number(await readFile(pidFile, 'utf8'));
    const alive = isAlive(pid);
    if (alive) process.kill(pid, 'SIGKILL'); // never leak the orphan if this regresses
    expect(alive).toBe(false);
  }, 30_000);
});
