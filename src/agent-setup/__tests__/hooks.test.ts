/**
 * The hook writers, one describe per harness plus the parts they share.
 *
 * Two things are worth more than the rest here. The **merge** tests pin
 * idempotence and migration: `agent-setup` runs repeatedly over a file a human
 * also edits, so a writer that duplicates an entry or clobbers a sibling is the
 * failure that actually bites. The **live script** tests spawn the generated
 * `protect` scripts as real processes, because they are emitted source rather
 * than imported code — nothing else in the suite would notice if a generated
 * script stopped parsing.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { protectHookCommand } from '../scripts.js';
import {
  applyCursorHooks,
  applyHooks,
  CLAUDE_SETTINGS_FILE,
  CURSOR_HOOKS_FILE,
  CURSOR_SKILLS_DIR,
  detectHarnesses,
  dirtyScript,
  GATE_SCRIPT_FILE,
  gateScript,
  HOOK_NAMES,
  PROTECT_SCRIPT_FILE,
  protectScript,
  removeCursorHooks,
  removeHooks,
  renameSkill,
  writeHooks,
} from '../index.js';

/**
 * Claude Code gets two files, not four: `protect` is a `permissions.deny` rule
 * and `dirty` is an inline command, so only the gate still needs a script.
 */
const CLAUDE_FILES = [CLAUDE_SETTINGS_FILE, GATE_SCRIPT_FILE];
const CURSOR_FILES = [
  CURSOR_HOOKS_FILE,
  '.cursor/hooks/checkride-gate.sh',
  '.cursor/hooks/checkride-dirty.sh',
  '.cursor/hooks/checkride-protect.cjs',
];

/**
 * Every hook, named outright. The default leaves the gate out, so a test about
 * how the gate is *written* has to ask for it, the way a repo opting in does.
 */
const EVERY = { hooks: HOOK_NAMES };

/** The first hook on Claude Code's `Stop`: the gate, in settings that hold no other. */
const stopHook = (settings: ReturnType<typeof applyHooks>) => settings.hooks?.Stop?.[0]?.hooks?.[0];

/** The first hook on a Cursor `event`. */
const cursorHook = (config: ReturnType<typeof applyCursorHooks>, event: 'stop' | 'afterFileEdit' | 'preToolUse') => config.hooks?.[event]?.[0];

describe('generated scripts', () => {
  test('the gate script delegates to `checkride gate` rather than carrying the logic', () => {
    const script = gateScript('pnpm', { harness: 'claude' });
    expect(script).toContain('checkride gate --harness claude');
    // The decision moved into the command; the script must not re-implement it.
    expect(script).not.toContain('run check');
    expect(script).not.toContain('digest.md');
  });

  test('the gate script spells the launcher for the detected package manager', () => {
    expect(gateScript('npm', { harness: 'claude' })).toContain('body=$(npx --no-install checkride gate');
    expect(gateScript('bun', { harness: 'claude' })).toContain('body=$(bunx --no-install checkride gate');
    // Without the flag, yarn 1 prints lines of its own above and below the body.
    expect(gateScript('yarn', { harness: 'claude' })).toContain('body=$(yarn run --silent checkride gate');
    expect(gateScript('pnpm', { harness: 'claude' })).toContain('body=$(pnpm --config.verify-deps-before-run=false exec checkride gate');
  });

  test('the gate guards on the edit marker by default, and not at all without the dirty hook', () => {
    expect(gateScript('pnpm', { harness: 'claude' })).toContain('--if-dirty');
    expect(gateScript('pnpm', { harness: 'claude', dirtyGuard: false })).not.toContain('--if-dirty');
  });

  /**
   * A repo that never installed its dependencies has no checkride to run, and no
   * edit the agent can make puts one there. The gate says what to run — the
   * package manager, by name — and lets the turn end, because blocking would
   * re-ask every turn for a fix that is an install rather than an edit.
   */
  test('a missing install stands the gate down and names `<pm> install`', () => {
    const claude = gateScript('pnpm', { harness: 'claude' });
    expect(claude).toMatch(/stand_down 'checkride: the gate could not run — checkride is not installed/);
    expect(claude).toContain('Run `pnpm install` (checkride is a devDependency of this repo)');
    // The remedy the old message named needed the very binary that is missing,
    // and rewrote AGENTS.md besides.
    expect(claude).not.toContain('agent-setup` before finishing');

    expect(gateScript('npm', { harness: 'claude' })).toContain('Run `npm install`');
    expect(gateScript('yarn', { harness: 'cursor' })).toContain('Run `yarn install`');
  });

  /**
   * The other half: checkride *is* installed and still did not answer. With no
   * remedy to name, the gate stops and is looked at — it fails closed,
   * exactly as it always has.
   */
  test('an installed checkride that does not answer still blocks, per harness', () => {
    const claude = gateScript('pnpm', { harness: 'claude' });
    expect(claude).toContain('[ -e node_modules/.bin/checkride ]');
    expect(claude).toMatch(/block 'checkride: the gate could not run — checkride is installed here/);
    expect(claude).toMatch(/printf '%s\\n' "\$1" >&2\n {2}exit 2/);

    const cursor = gateScript('pnpm', { harness: 'cursor' });
    // Cursor treats non-zero as a broken hook, so the block rides in the body.
    expect(cursor).toContain('followup_message');
    // Nowhere in the cursor script may a non-zero status escape.
    expect(cursor).not.toMatch(/^\s*exit [1-9]/m);
  });

  /**
   * Cursor documents no channel that shows hook stderr to a user, so a
   * stderr-only stand-down was invisible to the one party who can fix an
   * environment. `followup_message` reaches the chat and also submits a new turn,
   * so the same `retry` guard that stops `block` repeating itself rations this to
   * a single message — one nudge naming the fix, then quiet.
   */
  test('a cursor stand-down nudges once through the channel a user reads', () => {
    const script = gateScript('pnpm', { harness: 'cursor' });
    expect(script).toMatch(/stand_down\(\) \{[\s\S]*?retry \|\| printf '\{"followup_message"/);
    // stderr stays on every path, guarded or not, so a transcript keeps the reason.
    expect(script).toMatch(/stand_down\(\) \{[\s\S]*?printf '%s\\n' "\$1" >&2/);
    // Claude Code needs no rationing: `systemMessage` shows a user the text
    // without submitting anything, so it is unconditional there.
    expect(gateScript('pnpm', { harness: 'claude' })).not.toContain('retry || printf');
  });

  /**
   * checkride's *own* stand-down (an `engines` pin, a corepack it cannot verify)
   * needs the same one-shot bound and cannot compute it: the stop payload reaches
   * the script, never the child process. So the script exports the verdict.
   *
   * Absence must not read as `0` on the checkride side — that is what keeps a new
   * binary from looping under a hook script generated before this existed — so
   * the script always exports one of the two values rather than only the unsafe
   * one. Claude Code needs none of it; `systemMessage` submits nothing.
   */
  test('the cursor script hands checkride the retry verdict it cannot see', () => {
    const script = gateScript('pnpm', { harness: 'cursor' });
    expect(script).toContain('if retry; then CHECKRIDE_GATE_RETRY=1; else CHECKRIDE_GATE_RETRY=0; fi');
    expect(script).toContain('export CHECKRIDE_GATE_RETRY');
    // Exported before checkride is launched, or it would never be read.
    expect(script.indexOf('export CHECKRIDE_GATE_RETRY')).toBeLessThan(script.indexOf('exec checkride gate'));
    expect(gateScript('pnpm', { harness: 'claude' })).not.toContain('CHECKRIDE_GATE_RETRY');
  });

  /**
   * The bound on every could-not-run cause, named and unnamed alike. Claude Code
   * sends `stop_hook_active`, Cursor `loop_count`; either says the last turn
   * already ended on this verdict, so blocking has been tried.
   */
  test('a second consecutive could-not-run stands down instead of blocking again', () => {
    for (const harness of ['claude', 'cursor'] as const) {
      const script = gateScript('pnpm', { harness });
      expect(script).toContain('stop_hook_active');
      expect(script).toContain('loop_count');
      // Read from a pipe only: `cat` on a terminal hangs a hand-run forever.
      expect(script).toContain('[ -t 0 ] || payload=$(cat)');
      // The bound lives inside `block`, so no branch can forget it.
      expect(script).toMatch(/block\(\) \{\n {2}retry && stand_down /);
    }
  });

  /**
   * The one supported seam for wrapping the gate. checkride owns and overwrites
   * the generated script, so a repo with something to say before the gate needs
   * somewhere that survives a refresh — which is why the path comes from
   * checkride.config.json and is baked in at write time.
   */
  test('a configured preflight runs before checkride, in the gate’s own exit vocabulary', () => {
    const script = gateScript('pnpm', { harness: 'claude', preflight: 'scripts/pre.sh' });
    // Before the gate is invoked, so it can answer for a repo where checkride
    // itself cannot start. (`exec`, not the `checkride gate --help` in the
    // header comment above it.)
    expect(script.indexOf("sh 'scripts/pre.sh'")).toBeLessThan(script.indexOf('exec checkride gate'));
    expect(script).toMatch(/case "\$code" in\n {2}0\) ;;\n {2}2\) block .*\n {2}\*\) stand_down /);
  });

  /** Absent unless asked for: no repo pays for a seam it never declared. */
  test('no preflight is emitted when none is configured', () => {
    expect(gateScript('pnpm', { harness: 'claude' })).not.toContain('preflight');
    expect(gateScript('pnpm', { harness: 'cursor' })).not.toContain('preflight');
  });

  /**
   * A typo in one config key must not silently disarm the gate forever, so a
   * configured-but-absent preflight blocks. A missing file is repo-fixable,
   * which is what the block/stand-down split turns on everywhere else.
   */
  test('a preflight that is not there blocks rather than standing the gate down', () => {
    const script = gateScript('pnpm', { harness: 'claude', preflight: 'scripts/pre.sh' });
    expect(script).toMatch(/if \[ ! -e 'scripts\/pre\.sh' \]; then\n {2}block '[^']*that is not there/);
  });

  /**
   * The path is embedded inside `'…'` and inside a message that later becomes a
   * JSON string field. Rejected loudly rather than escaped: every one of these in
   * a repo-relative path is a mistake, and mangling it would fail later as
   * "preflight not found", pointing at the wrong thing.
   */
  test('a shell-hostile preflight path is refused, not escaped', () => {
    for (const bad of ["a'b.sh", 'a"b.sh', 'a\\b.sh', 'a`b.sh', 'a\nb.sh', 'a\tb.sh', '/pre.sh', 'sub/../pre.sh']) {
      expect(() => gateScript('pnpm', { harness: 'claude', preflight: bad })).toThrow(/gate\.preflight/);
    }
  });

  /**
   * What a preflight prints becomes a JSON string field, so `say` drops the two
   * characters that would end or escape one and folds newlines, whatever order
   * its `tr` set lists them in.
   */
  test('a preflight’s output loses its quotes, backslashes and newlines', () => {
    const script = gateScript('pnpm', { harness: 'claude', preflight: 'scripts/pre.sh' });
    const say = /^say\(\) \{\n.*\n\}$/m.exec(script)?.[0] ?? '';
    const said = execFileSync('sh', ['-c', `${say}\nsay "$1"`, 'sh', 'a "quoted" C:\\path\nnext'], { encoding: 'utf8' });
    expect(said).toBe('a quoted C:path next');
  });

  /** A raw control character in a JSON string is a parse error, so the whole body is lost with it. */
  test('a preflight’s tabs fold to spaces and its other control characters go, so the JSON body still parses', () => {
    const script = gateScript('pnpm', { harness: 'cursor', preflight: 'scripts/pre.sh' });
    const say = /^say\(\) \{\n.*\n\}$/m.exec(script)?.[0] ?? '';
    const printed = 'toolchain missing:\tnode 22\r\nsee \u001B[31mred\u001B[0m \u0007\u007F';
    const said = execFileSync('sh', ['-c', `${say}\nsay "$1"`, 'sh', printed], { encoding: 'utf8' });
    expect(said).toBe('toolchain missing: node 22 see [31mred[0m ');
    expect(JSON.parse(`{"followup_message":"${said}"}`)).toEqual({ followup_message: said });
  });

  /** A bare name would resolve against PATH, which is never what a repo path means. */
  test('a preflight with no directory is anchored to the repo root', () => {
    expect(gateScript('pnpm', { harness: 'claude', preflight: 'pre.sh' })).toContain("'./pre.sh'");
  });

  /**
   * A repo it cannot even enter is a gate that never ran — and under Cursor,
   * exiting non-zero there would read as a *broken* hook and let the turn end.
   */
  test('a repo it cannot enter reports a verdict rather than a bare status', () => {
    for (const harness of ['claude', 'cursor'] as const) {
      expect(gateScript('pnpm', { harness })).toMatch(/if ! cd [\s\S]*block 'checkride: the gate could not run/);
    }
  });

  /**
   * Two characters are banned from every generated message. A single quote would
   * end the `'…'` its call site wraps it in; a double quote (or a backslash)
   * would break the `printf '{"systemMessage":"%s"}'` body, which is built from
   * the same string rather than from a second pre-encoded copy of it.
   *
   * Backticks are fine, and load-bearing — `sh` runs a backtick span inside
   * double quotes as a command, but never re-scans an expanded variable, which
   * is why every message travels as `"$1"` and never inline.
   */
  test('every generated message survives the shell and the JSON body', () => {
    for (const harness of ['claude', 'cursor'] as const) {
      for (const entry of ['pnpm', { kind: 'mise' }] as const) {
        const script = gateScript(entry, { harness });
        const emits = script.split('\n').filter((l) => /^\s*(block|stand_down) '/.test(l));
        expect(emits.length).toBeGreaterThanOrEqual(entry === 'pnpm' ? 4 : 3);
        for (const emit of emits) {
          const message = /'(.*)'/.exec(emit)?.[1] ?? '';
          expect(message).toContain('could not run');
          expect(message).not.toContain('"');
          expect(message).not.toContain('\\');
        }
      }
    }
  });

  /**
   * With nothing pinning checkride, the stand-down names the `mise use` that
   * pins it, single-quoted so zsh doesn't read its brackets as a glob, and
   * opted in to mise's low-download refusal (D80). The quotes inside the
   * message must reach `printf` intact, as one argument.
   */
  test('a message that quotes a command reaches printf whole', () => {
    for (const harness of ['claude', 'cursor'] as const) {
      const emit = gateScript({ kind: 'path' }, { harness }).split('\n').find((l) => l.startsWith('stand_down '));
      const said = execFileSync('sh', ['-c', `stand_down() { printf '%s' "$1"; }\n${emit ?? ''}`], { encoding: 'utf8' });
      expect(said).toContain("Install checkride, or pin it in mise.toml with `mise use 'npm:checkride[allow_low_downloads=true]@<version>'`, then run `checkride`.");
      expect(said).not.toMatch(/["\\]/);
    }
  });

  /**
   * Claude Code parses a hook body only on exit 0, and only a body can carry a
   * user-visible message alongside the block — so the script forwards what
   * checkride wrote and exits 0, rather than re-blocking on the status.
   */
  test('the claude gate script forwards checkride’s hook body and exits 0 on it', () => {
    const script = gateScript('pnpm', { harness: 'claude' });
    expect(script).toMatch(/body=\$\(.*checkride gate/);
    expect(script).toMatch(/0\|2\)\n\s*if \[ -n "\$body" \]/);
  });

  /**
   * A hook script generated before the body existed blocks on exit 2 and ignores
   * stdout. Keeping that branch means an unrefreshed repo keeps gating — and it
   * is also what answers an older checkride that emits no body at all.
   */
  test('the claude gate script still blocks on the exit code when no body came back', () => {
    const script = gateScript('pnpm', { harness: 'claude' });
    expect(script).toContain('exit "$status"');
  });

  /**
   * The status is checked *before* the body is forwarded, and that order is the
   * fix for a real failure. On a missing install pnpm writes
   * `ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL` to stdout — ahead of a stray `undefined`
   * on pnpm 11 — so `$body` holds the launcher's error, not a hook body.
   * Forwarding it put unparseable text where Claude Code expects JSON.
   */
  test('the claude gate script forwards a body only on a status checkride wrote', () => {
    const script = gateScript('pnpm', { harness: 'claude' });
    const guard = script.indexOf('case "$status" in');
    const forward = script.indexOf('if [ -n "$body" ]');
    expect(guard).toBeGreaterThan(-1);
    expect(forward).toBeGreaterThan(guard);
  });

  /**
   * Cursor reads the hook's own stdout, so the body is forwarded rather than
   * rewritten — but it is still *captured* first, because a failed launch writes
   * to that same stdout and only a script that holds the output can withhold it.
   */
  test('the cursor gate script forwards checkride’s body on a status checkride wrote', () => {
    const script = gateScript('pnpm', { harness: 'cursor' });
    expect(script).toMatch(/body=\$\(.*checkride gate/);
    expect(script).toMatch(/0\|2\)\n\s*\[ -n "\$body" \] && printf/);
  });

  /**
   * The failure this whole shape exists for, asserted on both harnesses. On a
   * missing install pnpm writes `ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL` to stdout —
   * ahead of a stray `undefined` on pnpm 11 — so on any status but checkride's
   * own two, `$body` holds the launcher's error and must never be printed.
   * `block`/`stand_down` own stdout there instead.
   */
  test('neither gate script prints the captured body on a launch failure', () => {
    for (const harness of ['claude', 'cursor'] as const) {
      const script = gateScript('pnpm', { harness });
      // The capture is the only `body=`, and every *use* of it sits inside the
      // `0|2)` arm — so nothing below `esac` can reach what the launcher wrote.
      const answered = script.indexOf('case "$status" in');
      const fallthrough = script.indexOf('esac', answered);
      expect(answered).toBeGreaterThan(script.indexOf('body=$('));
      for (const use of script.matchAll(/\$body/g)) {
        expect(use.index).toBeGreaterThan(answered);
        expect(use.index).toBeLessThan(fallthrough);
      }
    }
  });

  /**
   * A `packageManager` pin the pnpm on PATH doesn't satisfy refuses the hook's
   * own `pnpm exec`, so checkride never starts (#16). A failing `--version`
   * tells that apart from a checkride that didn't answer, and stands down,
   * since no edit switches the machine's pnpm. Spawned live, with a fake pnpm.
   */
  describe('a package manager that refuses the repo', () => {
    let dir: string;
    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), 'checkride-gate-pm-'));
      await mkdir(join(dir, 'node_modules', '.bin'), { recursive: true });
      await writeFile(join(dir, 'node_modules', '.bin', 'checkride'), '');
      await mkdir(join(dir, 'bin'));
    });
    afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

    /** Run the claude gate under a fake `pnpm` that exits with `versionExit` on `--version` and 1 on anything else. */
    async function gateUnder(versionExit: number): Promise<{ status: number | null; stdout: string }> {
      const pnpm = join(dir, 'bin', 'pnpm');
      await writeFile(pnpm, `#!/bin/sh\n[ "$1" = --version ] && exit ${versionExit}\necho 'Error: ERR_PNPM_BAD_PM_VERSION' >&2\nexit 1\n`);
      await chmod(pnpm, 0o755);
      const script = join(dir, 'gate.sh');
      await writeFile(script, gateScript('pnpm', { harness: 'claude', dirtyGuard: false }));
      const result = spawnSync('sh', [script], {
        input: '{"stop_hook_active":false}',
        encoding: 'utf8',
        env: { PATH: `${join(dir, 'bin')}:/usr/bin:/bin`, CLAUDE_PROJECT_DIR: dir },
      });
      return { status: result.status, stdout: result.stdout };
    }

    test('stands down, naming the failing --version, when pnpm refuses that too', async () => {
      const { status, stdout } = await gateUnder(1);
      expect(status).toBe(0);
      expect(stdout).toContain('"systemMessage":"checkride: the gate could not run — `pnpm --version` fails in this repo');
      expect(stdout).toContain('Nothing was verified this turn.');
    });

    test('still blocks as checkride not answering when pnpm itself runs', async () => {
      const { status, stdout } = await gateUnder(0);
      expect(status).toBe(2);
      expect(stdout).toBe('');
    });

    /**
     * A harness's non-login shell can miss what a terminal finds, so the launch
     * fails with no refusal behind it: `pnpm --version` and `mise install`
     * would both work in the terminal the message used to send people to.
     */
    test('says a launcher is missing from the hook’s PATH, whichever one it is', async () => {
      for (const [entry, launcher] of [['bun', 'bun'], [{ kind: 'mise' }, 'mise']] as const) {
        const script = join(dir, 'gate.sh');
        await writeFile(script, gateScript(entry, { harness: 'claude', dirtyGuard: false }));
        const { status, stdout } = spawnSync('sh', [script], { input: '{}', encoding: 'utf8', env: { PATH: '/usr/bin:/bin', CLAUDE_PROJECT_DIR: dir } });
        expect(status).toBe(0);
        const said = systemMessage(stdout);
        expect(said).toContain(`${launcher} is not on the PATH this hook runs with`);
        expect(said).toContain(`Put the directory that holds ${launcher} on the PATH the harness starts with.`);
        expect(said).not.toContain('--version');
        expect(said).not.toContain('mise install');
      }
    });
  });

  test('only a package-manager entry asks its package manager, and only after the launch failed', () => {
    const script = gateScript('pnpm', { harness: 'cursor' });
    expect(script.indexOf('if ! pnpm --version >/dev/null 2>&1; then')).toBeGreaterThan(script.indexOf('esac'));
    expect(gateScript('npm', { harness: 'claude' })).toContain('if ! npm --version >/dev/null 2>&1; then');
    expect(gateScript({ kind: 'mise' }, { harness: 'claude' })).not.toContain('--version >/dev/null');
    expect(gateScript({ kind: 'path' }, { harness: 'claude' })).not.toContain('--version >/dev/null');
  });

  test('the dirty script creates the marker directory and always exits 0', () => {
    const script = dirtyScript();
    expect(script).toContain('.check/.dirty');
    // Failing to record an edit must never block the edit itself.
    expect(script).toContain('exit 0');
  });

  test('the protect script names what it defends', () => {
    const script = protectScript();
    expect(script).toContain('checkride.baseline.json');
    expect(script).toContain('.check');
  });

  /**
   * Cursor only: Claude Code enforces the same paths through `permissions.deny`.
   * Cursor reads a non-zero hook as *broken* and proceeds, so its denial cannot
   * ride on the exit code and has to travel in the body.
   */
  test('protect denies in the one spelling that still needs a script', () => {
    expect(protectScript()).toContain("permission: 'deny'");
    expect(protectScript()).not.toContain('process.exit(2)');
  });
});

describe('claude merge (applyHooks)', () => {
  test('the settings entry is a stable one-liner invoking the checkride-owned script', () => {
    const command = applyHooks({}, ['gate']).hooks?.Stop?.[0]?.hooks?.[0]?.command;
    expect(command).toContain(GATE_SCRIPT_FILE);
    // PM-independent: the PM lives in the script, so the settings entry never
    // changes when the PM does — that is what makes a refresh lossless.
    expect(command).not.toContain('checkride gate');
  });

  test('applying twice is a no-op (deep equal)', () => {
    const once = applyHooks({ hooks: { Stop: [] } }, HOOK_NAMES);
    expect(applyHooks(once, HOOK_NAMES)).toEqual(once);
  });

  /**
   * The gate is the one hook a user waits on, and the default spinner says
   * nothing about why. Naming the command in `statusMessage` is the difference
   * between "a full pipeline is running" and "the model appears to have hung".
   */
  test('the gate names the command it is running in the spinner', () => {
    // `npm check` is not a command — the label has to be a line the user could
    // actually paste, since the reason they are reading it is to run it themselves.
    expect(stopHook(applyHooks({}, ['gate'], 'npm'))?.statusMessage).toContain('npm run check');
    expect(stopHook(applyHooks({}, ['gate'], 'pnpm'))?.statusMessage).toContain('pnpm check');
  });

  /**
   * Claude Code's default command-hook timeout is 600s, and it reads a cancelled
   * hook as a *broken* one — which ends the turn. A pipeline slower than the
   * default would therefore stop gating silently: a vacuous green.
   */
  test('the gate raises the timeout past a real pipeline’s runtime', () => {
    const entry = applyHooks({}, ['gate']).hooks?.Stop?.[0]?.hooks?.[0];
    expect(entry?.timeout).toBeGreaterThan(600);
  });

  /** The two guards are fast and invisible; only the gate overrides the defaults. */
  test('the guards take the platform defaults', () => {
    const entry = applyHooks({}, ['dirty']).hooks?.PostToolUse?.[0]?.hooks?.[0];
    expect(entry?.timeout).toBeUndefined();
    expect(entry?.statusMessage).toBeUndefined();
  });

  test('a refresh restores the gate’s fields but keeps keys checkride does not own', () => {
    const weakened = applyHooks({}, ['gate']);
    const entry = stopHook(weakened);
    if (entry) {
      entry.timeout = 5;
      entry['if'] = 'Edit(*.ts)';
    }
    const next = stopHook(applyHooks(weakened, ['gate']));
    expect(next?.timeout).toBeGreaterThan(600);
    expect(next?.['if']).toBe('Edit(*.ts)');
  });

  /**
   * `protect` is configuration, not a hook: Claude Code evaluates a deny rule
   * regardless of what a PreToolUse hook returns, so this is the same protection
   * enforced a level lower, with no process spawned per edit.
   */
  test('protect’s deny rules cover a named suite’s baseline, after the two every release wrote', () => {
    const deny = applyHooks({}, ['protect']).permissions?.deny ?? [];
    expect(deny.slice(0, 2)).toEqual(['Edit(**/checkride.baseline.json)', 'Edit(**/.check/**)']);
    expect(deny).toContain('Edit(**/checkride.*.baseline.json)');
    // A repo that holds the earlier two gains the third on a refresh, and keeps its own.
    const refreshed = applyHooks({ permissions: { deny: ['Edit(**/checkride.baseline.json)', 'Edit(**/.check/**)', 'Edit(secrets/**)'] } }, ['protect']);
    expect(refreshed.permissions?.deny).toEqual(['Edit(**/checkride.baseline.json)', 'Edit(**/.check/**)', 'Edit(secrets/**)', 'Edit(**/checkride.*.baseline.json)']);
  });

  test('protect is a permissions deny rule, not a hook at all', () => {
    const next = applyHooks({}, ['protect']);
    expect(next.permissions?.deny).toEqual(['Edit(**/checkride.baseline.json)', 'Edit(**/.check/**)', 'Edit(**/checkride.*.baseline.json)']);
    expect(next.hooks?.PreToolUse).toBeUndefined();
  });

  /**
   * Only `Edit(path)` and `Read(path)` rules are consulted for file paths. A
   * `Write(...)` or `NotebookEdit(...)` rule is accepted, never checked, and
   * warns at startup — it would look like protection and be none. `Read` is
   * deliberately absent for the opposite reason: the stanza's procedure and the
   * skills read `.check/` artifacts, so denying reads would break triage.
   */
  test('every rule is an Edit rule — the only kind checked against a path', () => {
    for (const rule of applyHooks({}, ['protect']).permissions?.deny ?? []) {
      expect(rule.startsWith('Edit(')).toBe(true);
    }
  });

  test('appends to a deny list rather than owning it', () => {
    const mine = 'Edit(**/fallow.baseline.json)';
    const next = applyHooks({ permissions: { deny: [mine] } }, ['protect']);
    expect(next.permissions?.deny?.[0]).toBe(mine);
    expect(next.permissions?.deny).toHaveLength(4);
    // A second run adds nothing: the rules are keyed by their exact text.
    expect(applyHooks(next, ['protect'])).toEqual(next);
  });

  test('removing protect strips checkride’s rules and leaves the repo’s own', () => {
    const mine = 'Edit(**/fallow.baseline.json)';
    const added = applyHooks({ permissions: { deny: [mine] } }, ['protect']);
    expect(removeHooks(added, ['protect']).permissions?.deny).toEqual([mine]);
  });

  test('removing protect from a repo that had only checkride’s rules leaves no scaffolding', () => {
    const added = applyHooks({}, ['protect']);
    expect(removeHooks(added, ['protect'])).toEqual({});
  });

  /**
   * A repo set up by an older checkride has the `.cjs` hook. Adopting the deny
   * rules must take that entry with it, or one path ends up guarded by two
   * mechanisms and the dead one keeps spawning Node on every edit.
   */
  test('adopting the deny rules retires the PreToolUse hook that used to do this', () => {
    const legacy = {
      hooks: {
        PreToolUse: [
          {
            matcher: 'Edit|Write|NotebookEdit',
            hooks: [{ type: 'command', command: `node "\${CLAUDE_PROJECT_DIR:-.}/${PROTECT_SCRIPT_FILE}"` }],
          },
        ],
      },
    };
    const next = applyHooks(legacy, ['protect']);
    expect(next.hooks?.PreToolUse).toBeUndefined();
    expect(next.permissions?.deny).toHaveLength(3);
  });

  test('removing protect works whichever form the repo had', () => {
    const legacy = {
      hooks: {
        PreToolUse: [
          {
            matcher: 'Edit|Write|NotebookEdit',
            hooks: [{ type: 'command', command: `node "\${CLAUDE_PROJECT_DIR:-.}/${PROTECT_SCRIPT_FILE}"` }],
          },
        ],
      },
    };
    expect(removeHooks(legacy, ['protect'])).toEqual({});
  });

  test('dirty is a PostToolUse marker, and selecting it alone leaves the gate unwritten', () => {
    const next = applyHooks({}, ['dirty']);
    expect(next.hooks?.PostToolUse?.[0]?.matcher).toBe('Edit|Write|NotebookEdit');
    expect(next.hooks?.Stop).toBeUndefined();
  });

  test('preserves unrelated settings keys and other Stop groups', () => {
    const settings = {
      permissions: { allow: ['Bash'] },
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo other' }] }] },
    };
    const next = applyHooks(settings, ['gate']);
    expect(next['permissions']).toEqual({ allow: ['Bash'] });
    expect(next.hooks?.Stop).toHaveLength(2);
    expect(next.hooks?.Stop?.[0]?.hooks?.[0]?.command).toBe('echo other');
  });

  test('migrates the legacy inline gate command in place (no duplicate group)', () => {
    const inline =
      "pnpm run check || { echo 'checkride: the gate is red — read .check/summary.json, fix the failing slot.' >&2; exit 2; }";
    const next = applyHooks({ hooks: { Stop: [{ hooks: [{ type: 'command', command: inline }] }] } }, ['gate']);
    expect(next.hooks?.Stop).toHaveLength(1);
    expect(next.hooks?.Stop?.[0]?.hooks).toHaveLength(1);
    expect(stopHook(next)?.command).toContain(GATE_SCRIPT_FILE);
    expect(stopHook(next)?.command).not.toContain('pnpm run check');
  });

  test('removing the gate takes its group with it, leaving no empty scaffolding', () => {
    const next = removeHooks(applyHooks({}, HOOK_NAMES), ['gate']);
    expect(next.hooks?.Stop).toBeUndefined();
    expect(next.hooks?.PostToolUse).toHaveLength(1);
  });

  test('removing keeps a sibling hook that shares the group', () => {
    const withSibling = applyHooks(
      { hooks: { PreToolUse: [{ matcher: 'Edit|Write|NotebookEdit', hooks: [{ type: 'command', command: 'echo mine' }] }] } },
      ['protect'],
    );
    const next = removeHooks(withSibling, ['protect']);
    expect(next.hooks?.PreToolUse?.[0]?.hooks).toEqual([{ type: 'command', command: 'echo mine' }]);
  });

  test('removing what was never there changes nothing', () => {
    // An unrelated `permissions.allow` is exactly what must survive, now that
    // checkride writes into `permissions` itself.
    const settings = { permissions: { allow: ['Bash'] } };
    expect(removeHooks(settings, HOOK_NAMES)).toEqual(settings);
  });

  /**
   * `dirty` is three shell words with nothing to customize, so it holds no
   * script — it was inline before it became one, and is inline again.
   */
  test('dirty is an inline command, not a script', () => {
    const command = applyHooks({}, ['dirty']).hooks?.PostToolUse?.[0]?.hooks?.[0]?.command ?? '';
    expect(command).toContain('touch');
    expect(command).toContain('.check/.dirty');
    expect(command).not.toContain('checkride-dirty.sh');
    // Never fails the edit it was only observing.
    expect(command.endsWith('|| true')).toBe(true);
  });

  test('migrates the script form back to inline, in place', () => {
    const scripted = 'sh "${CLAUDE_PROJECT_DIR:-.}/.claude/hooks/checkride-dirty.sh"';
    const next = applyHooks(
      { hooks: { PostToolUse: [{ hooks: [{ type: 'command', command: scripted }] }] } },
      ['dirty'],
    );
    // One entry, migrated — not a second one alongside the old.
    expect(next.hooks?.PostToolUse).toHaveLength(1);
    expect(next.hooks?.PostToolUse?.[0]?.hooks?.[0]?.command).not.toContain('checkride-dirty.sh');
  });
});

describe('cursor merge (applyCursorHooks)', () => {
  test('seeds the schema version Cursor requires', () => {
    expect(applyCursorHooks({}, ['gate']).version).toBe(1);
  });

  test('never overwrites a version the repo already declares', () => {
    expect(applyCursorHooks({ version: 2 }, ['gate']).version).toBe(2);
  });

  test('entries are flat — no group wrapper, no `type` discriminator', () => {
    const entry = applyCursorHooks({}, ['gate']).hooks?.stop?.[0];
    expect(entry?.command).toContain('.cursor/hooks/checkride-gate.sh');
    expect(entry).not.toHaveProperty('hooks');
    expect(entry).not.toHaveProperty('type');
  });

  test('the gate carries a timeout, because a full pipeline run is minutes', () => {
    expect(applyCursorHooks({}, ['gate']).hooks?.stop?.[0]?.timeout).toBeGreaterThan(60);
  });

  /**
   * Cursor caps a stop hook's auto-followups at five per script. Claude Code
   * re-blocks indefinitely, so leaving the default would make the Cursor gate
   * five nudges rather than a gate.
   */
  test('the gate opts out of Cursor’s five-followup cap', () => {
    expect(applyCursorHooks({}, ['gate']).hooks?.stop?.[0]?.['loop_limit']).toBeNull();
  });

  /**
   * Cursor's default is fail-*open*: a hook that crashes, times out, or emits
   * unparseable JSON lets the turn end. For the gate that is a vacuous green.
   * The two guards keep the default — neither may ever block an edit.
   */
  test('only the gate fails closed; the guards stay fail-open', () => {
    const next = applyCursorHooks({}, HOOK_NAMES);
    expect(cursorHook(next, 'stop')?.['failClosed']).toBe(true);
    expect(cursorHook(next, 'afterFileEdit')?.['failClosed']).toBeUndefined();
    expect(cursorHook(next, 'preToolUse')?.['failClosed']).toBeUndefined();
    expect(cursorHook(next, 'preToolUse')?.['loop_limit']).toBeUndefined();
  });

  test('dirty uses the purpose-built afterFileEdit event, with no matcher to drift', () => {
    const entry = applyCursorHooks({}, ['dirty']).hooks?.afterFileEdit?.[0];
    expect(entry?.command).toContain('checkride-dirty.sh');
    expect(entry?.matcher).toBeUndefined();
  });

  test('protect matches Cursor’s own mutating tool names, not Claude’s', () => {
    const entry = applyCursorHooks({}, ['protect']).hooks?.preToolUse?.[0];
    // Cursor has no `Edit` tool — `Write` covers both create and modify.
    expect(entry?.matcher).toBe('Write|Delete');
    expect(entry?.matcher).not.toContain('NotebookEdit');
  });

  /**
   * Each guard takes a second entry on the shell events, because the file tools
   * never see `echo … > checkride.baseline.json`. They share their sibling's
   * name — one guard, one `--remove-hook` — and its script.
   */
  test('both guards extend onto the shell events, under the same name', () => {
    const next = applyCursorHooks({}, HOOK_NAMES);
    expect(next.hooks?.beforeShellExecution?.[0]?.command).toContain('checkride-protect.cjs');
    expect(next.hooks?.afterShellExecution?.[0]?.command).toContain('checkride-dirty.sh');
    // The gate is not per-call, so it takes no shell entry.
    expect(next.hooks?.beforeShellExecution).toHaveLength(1);
    expect(applyCursorHooks({}, ['gate']).hooks?.beforeShellExecution).toBeUndefined();
  });

  test('removing a guard takes out both of its entries', () => {
    const next = removeCursorHooks(applyCursorHooks({}, HOOK_NAMES), ['protect']);
    expect(next.hooks?.preToolUse).toBeUndefined();
    expect(next.hooks?.beforeShellExecution).toBeUndefined();
    // Its sibling guard is untouched.
    expect(next.hooks?.afterShellExecution).toHaveLength(1);
  });

  /**
   * `protect`'s matcher is what keeps a command-line parse affordable: only
   * commands already naming an accounting path are parsed at all. Reads match
   * too — the script, not the matcher, is what decides they are allowed.
   */
  test('protect’s shell matcher selects the commands worth parsing', () => {
    const matcher = applyCursorHooks({}, ['protect']).hooks?.beforeShellExecution?.[0]?.matcher;
    const re = new RegExp(String(matcher));
    expect(re.test('echo x > checkride.baseline.json')).toBe(true);
    expect(re.test('rm -rf .check')).toBe(true);
    expect(re.test('cat .check/summary.json')).toBe(true);
    // `pnpm check` is the script, not the directory.
    expect(re.test('pnpm check')).toBe(false);
    expect(re.test('echo hi > src/index.ts')).toBe(false);
  });

  test('protect’s shell matcher selects a named suite’s baseline too, and not its config', () => {
    const matcher = applyCursorHooks({}, ['protect']).hooks?.beforeShellExecution?.[0]?.matcher;
    const re = new RegExp(String(matcher));
    expect(re.test('echo x > checkride.evals.baseline.json')).toBe(true);
    expect(re.test('rm checkride.perf-nightly.baseline.json')).toBe(true);
    expect(re.test('echo x > checkride.evals.config.json')).toBe(false);
  });

  test("protect’s shell matcher selects a local target's baseline, the default suite's and a named one's, and not its config", () => {
    const matcher = applyCursorHooks({}, ['protect']).hooks?.beforeShellExecution?.[0]?.matcher;
    const re = new RegExp(String(matcher));
    expect(re.test('echo x > web/checkride.baseline.json')).toBe(true);
    expect(re.test('rm services/api/checkride.evals.baseline.json')).toBe(true);
    expect(re.test('cd web && rm checkride.baseline.json')).toBe(true);
    expect(re.test('echo x > web/checkride.config.json')).toBe(false);
  });

  /**
   * `dirty`'s matcher decides entirely on its own whether a turn is dirty, so
   * the `2>&1` trailing half the agent's commands is the case that matters: a
   * matcher that reads it as a redirect marks every turn and the gate stops
   * skipping anything.
   */
  test('dirty’s shell matcher reads a write, not a stderr redirect', () => {
    const matcher = applyCursorHooks({}, ['dirty']).hooks?.afterShellExecution?.[0]?.matcher;
    const re = new RegExp(String(matcher));
    expect(re.test('pnpm test 2>&1')).toBe(false);
    expect(re.test('git status')).toBe(false);
    expect(re.test('grep -rn foo src/')).toBe(false);
    expect(re.test('echo hi > src/new.ts')).toBe(true);
    expect(re.test('sed -i s/a/b/ src/x.ts')).toBe(true);
    expect(re.test('git apply patch.diff')).toBe(true);
  });

  test('applying twice is a no-op (deep equal)', () => {
    const once = applyCursorHooks({}, HOOK_NAMES);
    expect(applyCursorHooks(once, HOOK_NAMES)).toEqual(once);
  });

  test('preserves unrelated keys and foreign hooks on the same event', () => {
    const config = {
      version: 1,
      teamId: 'acme',
      hooks: { stop: [{ command: './notify.sh' }], beforeSubmitPrompt: [{ command: './x.sh' }] },
    };
    const next = applyCursorHooks(config, ['gate']);
    expect(next['teamId']).toBe('acme');
    expect(next.hooks?.['beforeSubmitPrompt']).toHaveLength(1);
    expect(next.hooks?.stop).toHaveLength(2);
    expect(next.hooks?.stop?.[0]?.command).toBe('./notify.sh');
  });

  test('refreshes checkride’s own entry in place, keeping keys it does not own', () => {
    const once = applyCursorHooks({}, ['gate']);
    const customized = {
      ...once,
      hooks: { stop: [{ ...cursorHook(once, 'stop'), teamNote: 'reviewed', timeout: 30 }] },
    };
    const next = applyCursorHooks(customized, ['gate']);
    expect(next.hooks?.stop).toHaveLength(1);
    // A key checkride does not write survives; one it does is refreshed.
    expect(cursorHook(next, 'stop')?.['teamNote']).toBe('reviewed');
    expect(cursorHook(next, 'stop')?.timeout).toBeGreaterThan(60);
  });

  /**
   * The corollary of the refresh: the three fields that make the gate a gate are
   * checkride's, so a repo that edits them gets them back. The escape hatch is
   * not editing the entry, it is `--hook dirty,protect` (or `--no-hook`).
   */
  test('the gate’s own fields are restored when a repo overrides them', () => {
    const once = applyCursorHooks({}, ['gate']);
    const weakened = {
      ...once,
      hooks: { stop: [{ ...once.hooks?.stop?.[0], loop_limit: 1, failClosed: false }] },
    };
    const entry = applyCursorHooks(weakened, ['gate']).hooks?.stop?.[0];
    expect(entry?.['loop_limit']).toBeNull();
    expect(entry?.['failClosed']).toBe(true);
  });

  test('removing the gate drops its event key and leaves the rest standing', () => {
    const next = removeCursorHooks(applyCursorHooks({}, HOOK_NAMES), ['gate']);
    expect(next.hooks?.stop).toBeUndefined();
    expect(next.hooks?.preToolUse).toHaveLength(1);
    expect(next.version).toBe(1);
  });

  test('removing keeps a foreign hook registered on the same event', () => {
    const config = applyCursorHooks({ hooks: { stop: [{ command: './notify.sh' }] } }, ['gate']);
    const next = removeCursorHooks(config, ['gate']);
    expect(next.hooks?.stop).toEqual([{ command: './notify.sh' }]);
  });
});

/**
 * `protect` has two forms under Cursor, picked by the repo's entry command: the
 * generated Node script where a package manager runs checkride, and `checkride
 * protect` where mise or `PATH` does, which is the repo that may have no Node.
 */
const SCRIPT_FORM = 'node "${CURSOR_PROJECT_DIR:-.}/.cursor/hooks/checkride-protect.cjs"';

/** What a Cursor config's two `protect` entries run. */
function protectCommands(config: ReturnType<typeof applyCursorHooks>): (string | undefined)[] {
  return [config.hooks?.preToolUse, config.hooks?.beforeShellExecution].flatMap((entries) => (entries ?? []).map((h) => h.command));
}

/** `entries` with each one's command replaced by one marker. */
function marked(entries: { command?: string }[] | undefined): unknown {
  return entries?.map((h) => ({ ...h, command: '<protect>' }));
}

/** A Cursor config with the command of each `protect` entry replaced by one marker, so two forms compare on everything else. */
function formless(config: ReturnType<typeof applyCursorHooks>): unknown {
  return { ...config, hooks: { ...config.hooks, preToolUse: marked(config.hooks?.preToolUse), beforeShellExecution: marked(config.hooks?.beforeShellExecution) } };
}

/** The command form's first steps, which every spelling of it for an entry command opens with. */
const PATH_FORM = 'out=$(checkride protect --harness cursor) && { printf %s "$out"; exit 0; }; while IFS= read -r line; do :; done; if command -v checkride >/dev/null 2>&1; then ';
const MISE_FORM = 'out=$(mise exec -- checkride protect --harness cursor) && { printf %s "$out"; exit 0; }; while IFS= read -r line; do :; done; if mise which checkride >/dev/null 2>&1; then ';

describe('cursor merge: the two forms of protect', () => {

  test.each(['pnpm', 'npm', 'yarn', 'bun'] as const)('a %s script entry keeps the generated script, as before entry commands', (pm) => {
    expect(protectCommands(applyCursorHooks({}, ['protect'], { kind: 'script', pm }))).toEqual([SCRIPT_FORM, SCRIPT_FORM]);
    expect(applyCursorHooks({}, HOOK_NAMES, { kind: 'script', pm })).toEqual(applyCursorHooks({}, HOOK_NAMES));
  });

  test('a PATH entry calls `checkride protect` on both events, behind the guard for a checkride that is not there', () => {
    const [pre, shell] = protectCommands(applyCursorHooks({}, ['protect'], { kind: 'path' }));
    expect(pre).toBe(protectHookCommand({ kind: 'path' }, 'cursor'));
    expect(pre?.startsWith(PATH_FORM)).toBe(true);
    expect(shell).toBe(pre);
  });

  test('a mise entry calls it through mise, and asks mise whether it is there', () => {
    const [pre, shell] = protectCommands(applyCursorHooks({}, ['protect'], { kind: 'mise' }));
    expect(pre).toBe(protectHookCommand({ kind: 'mise' }, 'cursor'));
    expect(pre?.startsWith(MISE_FORM)).toBe(true);
    expect(shell).toBe(pre);
  });

  /**
   * A checkride that is not there never reads the payload, and a hook that
   * exits before the harness has written it breaks the pipe under the writer
   * (EPIPE). So the path that answers without checkride reads stdin to the
   * end first, with a builtin, since that `PATH` may hold no `cat`.
   */
  test('the guard reads the payload to the end before it answers, with no command a bare PATH lacks', () => {
    for (const entry of [{ kind: 'path' }, { kind: 'mise' }] as const) {
      const steps = protectHookCommand(entry, 'cursor').split('; ');
      const drain = steps.indexOf('while IFS= read -r line');
      expect(drain).toBeGreaterThan(-1);
      expect(steps[drain + 1]).toBe('do :');
      expect(steps[drain + 2]).toBe('done');
      // After checkride's own answer, before the guard's.
      expect(steps.findIndex((s) => s.startsWith('out=$('))).toBeLessThan(drain);
      expect(steps.findIndex((s) => s.startsWith('printf '))).toBeGreaterThan(drain);
    }
    const payload = JSON.stringify({ hook_event_name: 'preToolUse', tool_input: { file_path: 'x'.repeat(256 * 1024) } });
    const done = spawnSync('/bin/sh', ['-c', protectHookCommand({ kind: 'path' }, 'cursor')], { env: { PATH: '/nonexistent' }, input: payload, encoding: 'utf8' });
    expect(done.error).toBeUndefined();
    expect(done.status).toBe(0);
    expect(JSON.parse(done.stdout)).toMatchObject({ permission: 'allow' });
  });

  test('the guard’s messages hold no double quote and no backslash, which would break the JSON body printf builds', () => {
    for (const entry of [{ kind: 'path' }, { kind: 'mise' }] as const) {
      const messages = [...protectHookCommand(entry, 'cursor').matchAll(/m='((?:[^']|'\\'')*)'; (?:else|fi)/g)].map((m) => m[1] ?? '');
      expect(messages).toHaveLength(2);
      for (const message of messages) {
        expect(message).toMatch(/^checkride: the edit guard could not run — /);
        expect(message.replaceAll(String.raw`'\''`, "'")).not.toMatch(/["\\]/);
      }
    }
  });

  /**
   * An entry is checkride's by what it invokes, not by how it is spelled: a
   * person who shortened the command, or wrapped it, still has one entry
   * after a refresh, and none after a removal.
   */
  test.each([
    'checkride protect',
    'checkride protect --harness cursor',
    'checkride protect --harness=cursor',
    'mise x -- checkride protect --harness=cursor',
    'mise exec -- checkride protect',
    'npx --no-install checkride protect --harness cursor',
    '/usr/local/bin/checkride protect',
    'checkride --quiet protect',
    'cd "$CURSOR_PROJECT_DIR" && checkride protect --harness cursor',
    'out=$(checkride protect) && printf %s "$out"',
    'node "${CURSOR_PROJECT_DIR:-.}/.cursor/hooks/checkride-protect.cjs"',
  ])('a hand-spelled entry is recognised, refreshed in place and removed: %s', (command) => {
    const edited = { version: 1, hooks: { preToolUse: [{ command, matcher: 'Write' }], beforeShellExecution: [{ command }] } };
    for (const entry of ['pnpm', { kind: 'path' }, { kind: 'mise' }] as const) {
      expect(applyCursorHooks(edited, ['protect'], entry)).toEqual(applyCursorHooks({}, ['protect'], entry));
    }
    expect(removeCursorHooks(edited, ['protect'])).toEqual({ version: 1, hooks: {} });
  });

  test.each([
    'checkride gate --harness cursor',
    'echo checkride-protect',
    'mycheckride protect',
    'checkride protector',
    'echo "checkride will protect this"',
    'sh ./protect.sh',
  ])('a command that does not invoke `checkride protect` is someone else’s, and is left alone: %s', (command) => {
    const theirs = { version: 1, hooks: { preToolUse: [{ command }] } };
    const next = applyCursorHooks(theirs, ['protect'], { kind: 'path' });
    expect(next.hooks?.preToolUse).toHaveLength(2);
    expect(next.hooks?.preToolUse?.[0]).toEqual({ command });
    expect(removeCursorHooks(next, ['protect']).hooks?.preToolUse).toEqual([{ command }]);
  });

  test('the form changes nothing else about the entries, and nothing about gate or dirty', () => {
    const script = applyCursorHooks({}, HOOK_NAMES, 'pnpm');
    const command = applyCursorHooks({}, HOOK_NAMES, { kind: 'path' });
    expect(formless(command)).toEqual(formless(script));
  });

  test.each([
    ['script to command', 'pnpm', { kind: 'path' }],
    ['command to script', { kind: 'path' }, 'pnpm'],
    ['mise to PATH', { kind: 'mise' }, { kind: 'path' }],
  ] as const)('an entry moves in place from %s, never doubling', (_name, from, to) => {
    const moved = applyCursorHooks(applyCursorHooks({}, HOOK_NAMES, from), HOOK_NAMES, to);
    expect(moved).toEqual(applyCursorHooks({}, HOOK_NAMES, to));
    expect(moved.hooks?.preToolUse).toHaveLength(1);
    expect(moved.hooks?.beforeShellExecution).toHaveLength(1);
  });

  test('removal takes out either form', () => {
    for (const entry of ['pnpm', { kind: 'path' }, { kind: 'mise' }] as const) {
      const next = removeCursorHooks(applyCursorHooks({}, ['protect'], entry), ['protect']);
      expect(next.hooks?.preToolUse).toBeUndefined();
      expect(next.hooks?.beforeShellExecution).toBeUndefined();
    }
  });
});

describe('harness detection', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-harness-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  test('claude is always selected; cursor only on evidence', async () => {
    expect(detectHarnesses(dir)).toEqual(['claude']);
    await mkdir(join(dir, '.cursor'), { recursive: true });
    expect(detectHarnesses(dir)).toEqual(['claude', 'cursor']);
  });
});

describe('writeHooks', () => {
  let dir: string;
  /** A directory that is no part of the repo at `dir`. */
  let elsewhere: string;
  // A package.json makes the entry command a package-manager script, the repo these tests are about.
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'checkride-hook-'));
    elsewhere = await mkdtemp(join(tmpdir(), 'checkride-elsewhere-'));
    await writeFile(join(dir, 'package.json'), '{"name":"x"}\n');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(elsewhere, { recursive: true, force: true });
  });

  describe.each(['claude', 'cursor'])('%s’s edit marker', (harness) => {
    /** Mark an edit in the project at `project` as the harness does, from a directory that isn't the project's, after `stubs`. */
    const run = (project: string, stubs = ''): unknown[] => {
      const inline = applyHooks({}, ['dirty']).hooks?.PostToolUse?.[0]?.hooks?.[0]?.command ?? '';
      const { status, stdout, stderr } = spawnSync('sh', ['-c', `${stubs}\n${harness === 'claude' ? inline : dirtyScript()}`], {
        cwd: elsewhere, env: { PATH: '/usr/bin:/bin', CLAUDE_PROJECT_DIR: project }, encoding: 'utf8',
      });
      return [status, stdout, stderr];
    };
    const mark = (project = dir): void => expect(run(project)).toEqual([0, '', '']);

    test('is made in `.check`, and so is the directory', async () => {
      mark();
      expect(await readdir(join(dir, '.check'))).toEqual(['.dirty']);
      mark();
      expect(await readdir(elsewhere)).toEqual([]);
    });

    test('is made through a `.check` that links to a directory of the repo, which stays a link', async () => {
      await mkdir(join(dir, 'build'));
      await symlink('build', join(dir, '.check'));
      mark();
      expect(await readdir(join(dir, 'build'))).toEqual(['.dirty']);
      expect(await readlink(join(dir, '.check'))).toBe('build');
    });

    test('does not touch a tracked file under a linked .check, even when it has a local edit', async () => {
      execFileSync('git', ['init', '-q'], { cwd: dir });
      const marker = join(dir, 'shared [a]/.dirty');
      await mkdir(join(dir, 'shared [a]'));
      await symlink('shared [a]', join(dir, '.check'));
      await writeFile(marker, 'tracked');
      execFileSync('git', ['add', '-f', '--', 'shared [a]/.dirty'], { cwd: dir });
      await writeFile(marker, 'local edit');
      await utimes(marker, 1, 1);
      mark();
      expect((await stat(marker)).mtimeMs).toBe(1000);
      await rm(marker);
      mark();
      expect(existsSync(marker)).toBe(false);
    });

    test('still marks edits when git confirms that the file is untracked', async () => {
      execFileSync('git', ['init', '-q'], { cwd: dir });
      await mkdir(join(dir, 'shared'));
      await symlink('shared', join(dir, '.check'));
      mark();
      expect(await readdir(join(dir, 'shared'))).toEqual(['.dirty']);
    });

    test.each(['.git', '.GiT/objects', 'submodule/build'])('leaves a link into %s alone', async (out) => {
      await mkdir(join(dir, out), { recursive: true });
      if (out === 'submodule/build') await mkdir(join(dir, 'submodule/.git'));
      await symlink(out, join(dir, '.check'));
      mark();
      expect(await readdir(join(dir, out))).toEqual([]);
    });

    test.each(['directory', 'link to nothing'])('is made in a package whose `.check` links to the top of the repo, where `.git` is a %s', async (git) => {
      await (git === 'directory' ? mkdir(join(dir, '.git')) : symlink('gone', join(dir, '.git')));
      const web = join(dir, 'packages/web');
      await mkdir(web, { recursive: true });
      await mkdir(join(dir, '.check'));
      await symlink('../../.check', join(web, '.check'));
      mark(web);
      expect(await readdir(join(dir, '.check'))).toEqual(['.dirty']);
    });

    // A container can hold its project there, and nothing may be written at the real one: stand in for what would.
    test('is made in a project at the root of the filesystem', () => {
      const stubs = [
        'mkdir() { :; }',
        'cd() { at=$1; }',
        'pwd() { case "$at" in ./.check) echo /.check ;; *) echo / ;; esac; }',
        'touch() { echo "touched $1"; }',
      ];
      expect(run('/', stubs.join('\n'))).toEqual([0, 'touched .check/.dirty\n', '']);
    });

    test('is not made outside the repo, whose name another may start with', async () => {
      const longer = `${dir}-longer`;
      try {
        await mkdir(longer);
        for (const out of [elsewhere, longer]) {
          // oxlint-disable-next-line no-await-in-loop -- one `.check`, linked to each place in turn.
          await symlink(out, join(dir, '.check'));
          mark();
          // oxlint-disable-next-line no-await-in-loop -- as above.
          expect(await readdir(out)).toEqual([]);
          // oxlint-disable-next-line no-await-in-loop -- as above.
          await rm(join(dir, '.check'));
        }
      } finally {
        await rm(longer, { recursive: true, force: true });
      }
    });

    test('is not made through a link of its own', async () => {
      await mkdir(join(dir, '.check'));
      await symlink('other', join(dir, '.check/.dirty'));
      mark();
      expect(await readdir(join(dir, '.check'))).toEqual(['.dirty']);
      expect(await readlink(join(dir, '.check/.dirty'))).toBe('other');
    });
  });

  test('refuses hook directories linked out of the repo before registering or removing a script', async () => {
    const settings = join(dir, CLAUDE_SETTINGS_FILE);
    const options = { harnesses: ['claude'] } as const;
    await writeHooks(dir, { ...options, hooks: ['gate'] });
    const original = await readFile(settings, 'utf8');
    await rename(join(dir, '.claude/hooks'), join(elsewhere, 'hooks'));
    await symlink(join(elsewhere, 'hooks'), join(dir, '.claude/hooks'));
    const script = await readFile(join(dir, GATE_SCRIPT_FILE), 'utf8');
    await expect(writeHooks(dir, { ...options, remove: ['gate'] })).rejects.toThrow(/a symlink on the way leads outside the repository/);
    await expect(writeHooks(dir, { ...options, ...EVERY })).rejects.toThrow(/a symlink on the way leads outside the repository/);
    expect(await readFile(settings, 'utf8')).toBe(original);
    expect(await readFile(join(dir, GATE_SCRIPT_FILE), 'utf8')).toBe(script);
  });

  test('writes and removes hooks through a directory the repo keeps elsewhere in itself, which stays a link', async () => {
    const options = { harnesses: ['claude'] } as const;
    await mkdir(join(dir, 'tools/claude'), { recursive: true });
    await symlink('tools/claude', join(dir, '.claude'));
    await writeHooks(dir, { ...options, hooks: ['gate'] });
    expect(await readdir(join(dir, 'tools/claude/hooks'))).toEqual(['checkride-gate.sh']);
    expect(await readFile(join(dir, 'tools/claude/settings.json'), 'utf8')).toContain('checkride-gate.sh');
    expect((await writeHooks(dir, { ...options, hooks: ['gate'] })).files.every((f) => !f.changed)).toBe(true);
    await writeHooks(dir, { ...options, hooks: [], remove: ['gate'] });
    expect(await readdir(join(dir, 'tools/claude/hooks'))).toEqual([]);
    expect(await readlink(join(dir, '.claude'))).toBe('tools/claude');
  });

  test('writes a settings file that is a link itself where it really is, and removes hooks from it there', async () => {
    const options = { harnesses: ['claude'] } as const;
    await mkdir(join(dir, '.claude'));
    await mkdir(join(dir, 'shared'));
    await writeFile(join(dir, 'shared/claude.json'), '{"model":"opus"}\n');
    await symlink('../shared/claude.json', join(dir, CLAUDE_SETTINGS_FILE));
    const settings = async (): Promise<unknown> => JSON.parse(await readFile(join(dir, 'shared/claude.json'), 'utf8'));
    await writeHooks(dir, { ...options, hooks: ['gate'] });
    expect(await settings()).toMatchObject({ model: 'opus', hooks: { Stop: [expect.anything()] } });
    await writeHooks(dir, { ...options, hooks: [], remove: ['gate'] });
    expect(await settings()).toEqual({ model: 'opus' });
    expect(await readlink(join(dir, CLAUDE_SETTINGS_FILE))).toBe('../shared/claude.json');
  });

  test('a settings file linked out of the repo stops both harnesses before the first write', async () => {
    await mkdir(join(dir, '.cursor'));
    await writeFile(join(elsewhere, 'hooks.json'), '{}\n');
    await symlink(join(elsewhere, 'hooks.json'), join(dir, CURSOR_HOOKS_FILE));
    await expect(writeHooks(dir, { ...EVERY, harnesses: ['claude', 'cursor'] })).rejects.toThrow(/a symlink on the way leads outside the repository/);
    expect(existsSync(join(dir, CLAUDE_SETTINGS_FILE))).toBe(false);
    expect(await readFile(join(elsewhere, 'hooks.json'), 'utf8')).toBe('{}\n');
  });

  // Each harness's script speaks its own protocol, under one file name: with one directory a link to the other, they'd be one file.
  test('refuses to write one harness’s script over the other’s where a link makes them one file', async () => {
    await mkdir(join(dir, '.claude'));
    await symlink('.claude', join(dir, '.cursor'));
    for (const dryRun of [true, false]) {
      // oxlint-disable-next-line no-await-in-loop -- a dry run refuses what the real run would, and neither may write.
      await expect(writeHooks(dir, { ...EVERY, harnesses: ['claude', 'cursor'], dryRun })).rejects.toThrow(/a symlink makes it the same file as/);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      expect(await readdir(join(dir, '.claude'))).toEqual([]);
    }
    await writeHooks(dir, { ...EVERY, harnesses: ['claude'] });
    const script = await readFile(join(dir, GATE_SCRIPT_FILE), 'utf8');
    expect((await writeHooks(dir, { ...EVERY, harnesses: ['claude'] })).files.every((f) => !f.changed)).toBe(true);
    await expect(writeHooks(dir, { ...EVERY, harnesses: ['cursor'] })).rejects.toThrow(`a symlink makes it the same file as ${GATE_SCRIPT_FILE}`);
    expect(await readFile(join(dir, GATE_SCRIPT_FILE), 'utf8')).toBe(script);
  });

  test('writes one harness’s files, then a second run is a no-op', async () => {
    const first = await writeHooks(dir, { ...EVERY, harnesses: ['claude'] });
    expect(first.files.map((f) => f.path)).toEqual(CLAUDE_FILES);
    expect(first.files.every((f) => f.changed)).toBe(true);
    const second = await writeHooks(dir, { ...EVERY, harnesses: ['claude'] });
    expect(second.files.every((f) => !f.changed)).toBe(true);
  });

  test('adding or removing dirty rewrites the gate’s script and leaves its entry as the repo has it', async () => {
    const timeoutsIn = async (file: string): Promise<string[]> => (await readFile(join(dir, file), 'utf8')).match(/"timeout": \d+/g) ?? [];
    await writeHooks(dir, { hooks: ['gate'], harnesses: ['claude', 'cursor'] });
    for (const file of [CLAUDE_SETTINGS_FILE, CURSOR_HOOKS_FILE]) {
      await writeFile(join(dir, file), (await readFile(join(dir, file), 'utf8')).replace('"timeout": 900', '"timeout": 42'));
    }
    const guarded = async (): Promise<boolean> => (await readFile(join(dir, GATE_SCRIPT_FILE), 'utf8')).includes('--if-dirty');
    for (const [opts, guards] of [[{ hooks: ['dirty'] }, true], [{ hooks: [], remove: ['dirty'] }, false]] as const) {
      await writeHooks(dir, { ...opts, harnesses: ['claude', 'cursor'] });
      expect(await guarded()).toBe(guards);
      expect(await timeoutsIn(CLAUDE_SETTINGS_FILE)).toEqual(['"timeout": 42']);
      expect(await timeoutsIn(CURSOR_HOOKS_FILE)).toEqual(['"timeout": 42']);
    }
    await writeHooks(dir, { hooks: ['gate'], harnesses: ['claude'] });
    expect(await timeoutsIn(CLAUDE_SETTINGS_FILE)).toEqual(['"timeout": 900']);
  });

  test('fans out over every selected harness', async () => {
    const result = await writeHooks(dir, { ...EVERY, harnesses: ['claude', 'cursor'] });
    expect(result.files.map((f) => f.path)).toEqual([...CLAUDE_FILES, ...CURSOR_FILES]);
    expect(existsSync(join(dir, CURSOR_HOOKS_FILE))).toBe(true);
  });

  test('defaults to the detected harnesses', async () => {
    await mkdir(join(dir, '.cursor'), { recursive: true });
    const result = await writeHooks(dir, EVERY);
    expect(result.files.map((f) => f.path)).toEqual([...CLAUDE_FILES, ...CURSOR_FILES]);
  });

  test('in a directory of a repo, the gate runs checkride through the package manager the repo declares', async () => {
    const web = join(dir, 'web');
    await mkdir(web);
    await writeFile(join(dir, 'yarn.lock'), '');
    const gate = async (top?: string): Promise<string> => {
      await writeHooks(web, { hooks: ['gate'], harnesses: ['claude'], ...(top === undefined ? {} : { top }) });
      return readFile(join(web, GATE_SCRIPT_FILE), 'utf8');
    };
    expect(await gate(dir)).toContain('body=$(yarn run --silent checkride gate --harness claude)');
    expect(await gate()).toContain('body=$(checkride gate --harness claude)');
  });

  test('with no package.json, the gate runs the checkride mise pins, or the one on PATH (R6.6)', async () => {
    await rm(join(dir, 'package.json'));
    await writeFile(join(dir, 'mise.toml'), '[tools]\n"npm:checkride" = "0.14.0"\n');
    await writeHooks(dir, { ...EVERY, harnesses: ['claude'] });
    const pinned = await readFile(join(dir, GATE_SCRIPT_FILE), 'utf8');
    expect(pinned).toContain('body=$(mise exec -- checkride gate --harness claude --if-dirty)');
    expect(pinned).toContain('if mise which checkride >/dev/null 2>&1; then');
    expect(pinned).toContain('Run `mise install` (mise.toml pins checkride here), then run `mise exec -- checkride`.');
    expect(await readFile(join(dir, CLAUDE_SETTINGS_FILE), 'utf8')).toContain('checkride gate — running `mise exec -- checkride`');

    await rm(join(dir, 'mise.toml'));
    await writeHooks(dir, { ...EVERY, harnesses: ['claude'] });
    const bare = await readFile(join(dir, GATE_SCRIPT_FILE), 'utf8');
    expect(bare).toContain('body=$(checkride gate --harness claude --if-dirty)');
    expect(bare).toContain('if command -v checkride >/dev/null 2>&1; then');
    expect(bare).toContain('checkride is not on PATH, and nothing in this repo pins it.');
    expect(bare).not.toMatch(/pnpm|npx|node_modules/);
  });

  test('the script uses the detected package manager (npm lockfile → npx)', async () => {
    await writeFile(join(dir, 'package.json'), '{}');
    await writeFile(join(dir, 'package-lock.json'), '{}');
    await writeHooks(dir, { ...EVERY, harnesses: ['claude'] });
    expect(await readFile(join(dir, GATE_SCRIPT_FILE), 'utf8')).toContain('npx --no-install checkride gate');
  });

  /**
   * The property the whole seam exists for. A `--preflight` flag would have been
   * dropped by the next bare `hooks add`, and a re-pointed harness config gets
   * rewritten — so the wiring is re-derived from the repo's own config on every
   * write, and a plain refresh restores it rather than clobbering it.
   */
  test('a gate.preflight is read from config and survives a bare refresh', async () => {
    await writeFile(
      join(dir, 'checkride.config.json'),
      JSON.stringify({ gate: { preflight: 'scripts/pre.sh' } }),
    );
    await writeHooks(dir, { ...EVERY, harnesses: ['claude'] });
    expect(await readFile(join(dir, GATE_SCRIPT_FILE), 'utf8')).toContain("sh 'scripts/pre.sh'");

    // The refresh a teammate runs, with no flags and no knowledge of the seam.
    await writeHooks(dir, { harnesses: ['claude'] });
    expect(await readFile(join(dir, GATE_SCRIPT_FILE), 'utf8')).toContain("sh 'scripts/pre.sh'");
  });

  test('the local gate runs the owning repo’s preflight there and returns to the target, refusing a later link', async () => {
    const local = join(dir, 'apps/web');
    const script = join(local, GATE_SCRIPT_FILE);
    await mkdir(local, { recursive: true });
    await mkdir(join(dir, 'scripts'));
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ gate: { preflight: 'scripts/pre.sh' } }));
    await writeFile(join(dir, 'scripts/pre.sh'), 'echo ran > preflight-ran\n');
    await writeFile(join(dir, 'pnpm'), '#!/bin/sh\necho ran > gate-ran\n', { mode: 0o755 });
    const install = () => writeHooks(local, { top: dir, hooks: ['gate'], harnesses: ['claude'] });
    await install();
    const run = () => spawnSync('sh', [script], {
      input: '{}', encoding: 'utf8', env: { PATH: `${dir}:/usr/bin:/bin`, CLAUDE_PROJECT_DIR: local },
    });
    expect(run().status).toBe(0);
    expect(existsSync(join(dir, 'preflight-ran'))).toBe(true);
    expect(existsSync(join(local, 'gate-ran'))).toBe(true);
    await rename(join(dir, 'scripts'), join(dir, 'other'));
    await symlink('other', join(dir, 'scripts'));
    const refused = run();
    expect(refused.status).toBe(2);
    expect(refused.stderr).toContain('symlink');
    await expect(install()).rejects.toThrow(/symlink/);
  });

  /** Dropping the key is how the seam goes away — the next write rewrites it out. */
  test('removing gate.preflight from config removes it from the script', async () => {
    const config = join(dir, 'checkride.config.json');
    await writeFile(config, JSON.stringify({ gate: { preflight: 'scripts/pre.sh' } }));
    await writeHooks(dir, { ...EVERY, harnesses: ['claude'] });

    await writeFile(config, JSON.stringify({}));
    await writeHooks(dir, { ...EVERY, harnesses: ['claude'] });
    expect(await readFile(join(dir, GATE_SCRIPT_FILE), 'utf8')).not.toContain('preflight');
  });

  test('merges into an existing settings file, preserving other keys', async () => {
    await mkdir(join(dir, '.claude'), { recursive: true });
    await writeFile(
      join(dir, CLAUDE_SETTINGS_FILE),
      JSON.stringify({ model: 'sonnet', hooks: { PreToolUse: [{ matcher: 'Bash' }] } }),
    );
    await writeHooks(dir, { hooks: ['gate'], harnesses: ['claude'] });
    const settings = JSON.parse(await readFile(join(dir, CLAUDE_SETTINGS_FILE), 'utf8')) as {
      model: string;
      hooks: { PreToolUse: unknown[]; Stop: unknown[] };
    };
    expect(settings.model).toBe('sonnet');
    expect(settings.hooks.PreToolUse).toHaveLength(1);
    expect(settings.hooks.Stop).toHaveLength(1);
  });

  /** A formatter's tabs, a Windows checkout's line endings and a file with no last newline are the repo's, and say nothing about hooks. */
  test('a config laid out another way is no change, and keeps its layout when there is one', async () => {
    const path = join(dir, CLAUDE_SETTINGS_FILE);
    const relaid = async (indent: string, eol: string, end: string): Promise<string> =>
      `${JSON.stringify(JSON.parse(await readFile(path, 'utf8')), null, indent).replaceAll('\n', eol)}${end}`;
    await writeHooks(dir, { ...EVERY, harnesses: ['claude'] });
    for (const [indent, eol, end] of [['\t', '\n', '\n'], ['    ', '\r\n', '\r\n'], ['  ', '\n', '']] as const) {
      const before = await relaid(indent, eol, end);
      await writeFile(path, before);
      const again = await writeHooks(dir, { ...EVERY, harnesses: ['claude'] });
      expect(again.files.filter((f) => f.changed)).toEqual([]);
      expect(await readFile(path, 'utf8')).toBe(before);

      await writeHooks(dir, { hooks: [], remove: ['protect'], harnesses: ['claude'] });
      const without = await readFile(path, 'utf8');
      expect(without).toBe(await relaid(indent, eol, end));
      expect(without).not.toContain('deny');
      await writeHooks(dir, { ...EVERY, harnesses: ['claude'] });
    }
  });

  test('dryRun computes without writing', async () => {
    const result = await writeHooks(dir, { ...EVERY, dryRun: true, harnesses: ['claude', 'cursor'] });
    expect(result.files.every((f) => f.changed)).toBe(true);
    for (const rel of [...CLAUDE_FILES, ...CURSOR_FILES]) {
      expect(existsSync(join(dir, rel))).toBe(false);
    }
  });

  test.each([
    ['claude', CLAUDE_SETTINGS_FILE],
    ['cursor', CURSOR_HOOKS_FILE],
  ] as const)('names the file on malformed %s config', async (harness, file) => {
    await mkdir(join(dir, file, '..'), { recursive: true });
    await writeFile(join(dir, file), '{ not valid json');
    await expect(writeHooks(dir, { harnesses: [harness] })).rejects.toThrow(`invalid ${file}`);
  });
});

/**
 * Which form of Cursor's `protect` a repo gets, on disk: the script for a
 * package-manager entry, the command and no script for mise or `PATH`, and a
 * clean move between them when the entry command changes.
 */
describe('writeHooks — the form of protect under Cursor', () => {
  const PROTECT_SCRIPT = '.cursor/hooks/checkride-protect.cjs';
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-protect-form-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const cursor = (opts: Parameters<typeof writeHooks>[1] = {}): ReturnType<typeof writeHooks> => writeHooks(dir, { ...opts, harnesses: ['cursor'] });
  const hooksJson = (): Promise<string> => readFile(join(dir, CURSOR_HOOKS_FILE), 'utf8');
  const withPackageJson = (): Promise<void> => writeFile(join(dir, 'package.json'), '{"name":"x"}\n');
  const withMise = (): Promise<void> => writeFile(join(dir, 'mise.toml'), '[tools]\n"github:robmclarty/checkride" = "0.21.0"\n');

  /** What a package-manager repo's hook runs, as `.cursor/hooks.json` spells it. */
  const NODE_COMMAND = String.raw`node \"${'${CURSOR_PROJECT_DIR:-.}'}/.cursor/hooks/checkride-protect.cjs\"`;

  /** `.cursor/hooks.json` as the commit before `checkride protect` wrote it for a package-manager repo, to the byte. */
  const SCRIPT_FORM_JSON = [
    '{',
    '  "version": 1,',
    '  "hooks": {',
    '    "preToolUse": [',
    '      {',
    `        "command": "${NODE_COMMAND}",`,
    '        "matcher": "Write|Delete"',
    '      }',
    '    ],',
    '    "beforeShellExecution": [',
    '      {',
    `        "command": "${NODE_COMMAND}",`,
    String.raw`        "matcher": "checkride\\.(?:[a-z][a-z0-9-]*\\.)?baseline\\.json|\\.check\\b"`,
    '      }',
    '    ]',
    '  }',
    '}',
    '',
  ].join('\n');

  test('a package-manager entry gets the script and the entry that runs it on Node, byte for byte', async () => {
    await withPackageJson();
    const result = await cursor();
    expect(result.files).toEqual([{ path: CURSOR_HOOKS_FILE, changed: true }, { path: PROTECT_SCRIPT, changed: true }]);
    expect(await hooksJson()).toBe(SCRIPT_FORM_JSON);
    expect(await readFile(join(dir, PROTECT_SCRIPT), 'utf8')).toBe(protectScript());
  });

  test('a PATH entry gets a hook that calls `checkride protect`, and no script', async () => {
    const result = await cursor();
    expect(result.files).toEqual([{ path: CURSOR_HOOKS_FILE, changed: true }]);
    expect(existsSync(join(dir, PROTECT_SCRIPT))).toBe(false);
    const guarded = protectHookCommand({ kind: 'path' }, 'cursor');
    expect(JSON.parse(await hooksJson())).toEqual(JSON.parse(SCRIPT_FORM_JSON.replaceAll(NODE_COMMAND, JSON.stringify(guarded).slice(1, -1))));
    expect(guarded.startsWith(PATH_FORM)).toBe(true);
    expect(await hooksJson()).not.toContain('node');
  });

  test('a mise entry gets the same hook through mise, and no script', async () => {
    await withMise();
    await cursor();
    expect(existsSync(join(dir, PROTECT_SCRIPT))).toBe(false);
    expect(await hooksJson()).toContain(`"command": ${JSON.stringify(protectHookCommand({ kind: 'mise' }, 'cursor'))}`);
    expect(await hooksJson()).not.toContain('node');
  });

  test('either form is a no-op the second time', async () => {
    expect((await cursor(), await cursor()).files.every((f) => !f.changed)).toBe(true);
    await withPackageJson();
    expect((await cursor(), await cursor()).files.every((f) => !f.changed)).toBe(true);
  });

  test('a repo that drops its package manager moves to the command, and its script is removed', async () => {
    await withPackageJson();
    await cursor(EVERY);
    await rm(join(dir, 'package.json'));
    const result = await cursor();
    expect(result.files).toContainEqual({ path: PROTECT_SCRIPT, changed: true, removed: true });
    expect(existsSync(join(dir, PROTECT_SCRIPT))).toBe(false);
    const hooks = JSON.parse(await hooksJson()) as { hooks: Record<string, { command: string }[]> };
    const guarded = protectHookCommand({ kind: 'path' }, 'cursor');
    expect(hooks.hooks['preToolUse']).toEqual([{ command: guarded, matcher: 'Write|Delete' }]);
    expect(hooks.hooks['beforeShellExecution']).toHaveLength(1);
    expect(hooks.hooks['beforeShellExecution']?.[0]?.command).toBe(guarded);
    // The gate and the edit marker were installed, so they are refreshed, and they keep their scripts.
    expect(existsSync(join(dir, '.cursor/hooks/checkride-gate.sh'))).toBe(true);
    expect(existsSync(join(dir, '.cursor/hooks/checkride-dirty.sh'))).toBe(true);
  });

  test('a repo that gains a package manager moves to the script, and ends as a fresh one would', async () => {
    await cursor();
    await withPackageJson();
    const result = await cursor();
    expect(result.files).toEqual([{ path: CURSOR_HOOKS_FILE, changed: true }, { path: PROTECT_SCRIPT, changed: true }]);
    expect(await hooksJson()).toBe(SCRIPT_FORM_JSON);
    expect(await readFile(join(dir, PROTECT_SCRIPT), 'utf8')).toBe(protectScript());
  });

  test('a dry run of the move reports it and changes nothing', async () => {
    await withPackageJson();
    await cursor();
    await rm(join(dir, 'package.json'));
    const result = await cursor({ dryRun: true });
    expect(result.files).toEqual([{ path: CURSOR_HOOKS_FILE, changed: true }, { path: PROTECT_SCRIPT, changed: true, removed: true }]);
    expect(existsSync(join(dir, PROTECT_SCRIPT))).toBe(true);
    expect(await hooksJson()).toBe(SCRIPT_FORM_JSON);
  });

  test('removing protect takes out the command form, and a script an earlier entry command left', async () => {
    await withPackageJson();
    await cursor();
    await rm(join(dir, 'package.json'));
    await cursor({ hooks: [], remove: ['protect'] });
    expect(existsSync(join(dir, PROTECT_SCRIPT))).toBe(false);
    expect(JSON.parse(await hooksJson())).toEqual({ version: 1, hooks: {} });

    await cursor();
    await cursor({ hooks: [], remove: ['protect'] });
    expect(JSON.parse(await hooksJson())).toEqual({ version: 1, hooks: {} });
  });

  test.each([
    'mise x -- checkride protect --harness=cursor',
    'npx checkride@0.27.6 protect --harness cursor',
    'pnpm dlx checkride@latest protect',
  ])('an entry a person respelled as `%s` is refreshed, not doubled, and `remove` finds it', async (command) => {
    await cursor();
    const config = JSON.parse(await hooksJson()) as { hooks: Record<string, { command: string }[]> };
    for (const event of ['preToolUse', 'beforeShellExecution']) config.hooks[event] = [{ ...config.hooks[event]?.[0], command }];
    await writeFile(join(dir, CURSOR_HOOKS_FILE), JSON.stringify(config));

    await cursor();
    const refreshed = JSON.parse(await hooksJson()) as { hooks: Record<string, { command: string }[]> };
    expect(refreshed.hooks['preToolUse']).toHaveLength(1);
    expect(refreshed.hooks['beforeShellExecution']).toHaveLength(1);
    expect(refreshed.hooks['preToolUse']?.[0]?.command).toBe(protectHookCommand({ kind: 'path' }, 'cursor'));

    await writeFile(join(dir, CURSOR_HOOKS_FILE), JSON.stringify(config));
    await cursor({ hooks: [], remove: ['protect'] });
    expect(JSON.parse(await hooksJson())).toEqual({ version: 1, hooks: {} });
  });

  test('Claude Code is one form whatever the entry command: deny rules, no hook, no script', async () => {
    const result = await writeHooks(dir, { harnesses: ['claude'] });
    expect(result.files.map((f) => f.path)).toEqual([CLAUDE_SETTINGS_FILE]);
    expect(await readFile(join(dir, CLAUDE_SETTINGS_FILE), 'utf8')).not.toContain('checkride protect');
  });
});

/**
 * The three rules go by a baseline's name. Where the baseline is a symlink, the
 * file it leads to has another, so an agent could edit that one directly.
 */
describe('writeHooks — a linked baseline under Claude Code', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-linked-baseline-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const NAMED = ['Edit(**/checkride.baseline.json)', 'Edit(**/.check/**)', 'Edit(**/checkride.*.baseline.json)'];
  const record = '.claude/checkride-protect.json';

  /** Write each of `files` in the repo, making the folders on the way. */
  async function put(...files: readonly string[]): Promise<void> {
    await Promise.all(files.map(async (file) => {
      await mkdir(join(dir, file, '..'), { recursive: true });
      await writeFile(join(dir, file), '{}');
    }));
  }

  /** The deny rules after setup, or after the `protect` hook is removed. */
  async function deny(opts: { remove?: readonly ['protect'] } = {}): Promise<string[] | undefined> {
    await writeHooks(dir, { ...opts, harnesses: ['claude'] });
    const { permissions } = JSON.parse(await readFile(join(dir, CLAUDE_SETTINGS_FILE), 'utf8')) as { permissions?: { deny?: string[] } };
    return permissions?.deny;
  }

  test('one more rule names the file it leads to, from the top of the repo, and a second run adds nothing', async () => {
    await put('config/quality.json');
    await symlink('config/quality.json', join(dir, 'checkride.baseline.json'));
    const dry = await writeHooks(dir, { harnesses: ['claude'], dryRun: true });
    expect(dry.files).toContainEqual({ path: record, changed: true });
    expect(existsSync(join(dir, record))).toBe(false);
    expect(await deny()).toEqual([...NAMED, 'Edit(/config/quality.json)']);
    expect((await writeHooks(dir, { harnesses: ['claude'] })).files).toEqual([
      { path: CLAUDE_SETTINGS_FILE, changed: false }, { path: record, changed: false },
    ]);
  });

  test('the rule names where the file really is, past every link on the way', async () => {
    await put('shared/quality.json');
    await symlink('shared', join(dir, 'config'));
    await symlink(join(dir, 'config', 'quality.json'), join(dir, 'alias.json'));
    await symlink('alias.json', join(dir, 'checkride.baseline.json'));
    expect(await deny()).toEqual([...NAMED, 'Edit(/shared/quality.json)']);
  });

  test('a named suite’s linked baseline gets a rule of its own, and two that lead to one file share one', async () => {
    await put('config/quality.json', 'config/evals.json', 'checkride.evals.config.json', 'checkride.nightly.config.json');
    await symlink('config/quality.json', join(dir, 'checkride.baseline.json'));
    await symlink('config/evals.json', join(dir, 'checkride.evals.baseline.json'));
    await symlink('config/evals.json', join(dir, 'checkride.nightly.baseline.json'));
    expect(await deny()).toEqual([...NAMED, 'Edit(/config/quality.json)', 'Edit(/config/evals.json)']);
  });

  /** Each spelling was tried on Claude Code 2.1.358, which matches nothing with an escaped `?` or `\` in it. */
  test('a name that holds pattern characters is spelled so that the rule matches it', async () => {
    const file = String.raw`app/[id]/a*b?\c.json`;
    await put(file);
    await symlink(file, join(dir, 'checkride.baseline.json'));
    expect(await deny()).toEqual([...NAMED, String.raw`Edit(/app/\[id]/a\*b??c.json)`]);
  });

  test.each([
    ['a baseline that is a file of its own', null],
    ['a link to another suite’s baseline, which its name guards', 'checkride.evals.baseline.json'],
    ['a link to the baseline in another folder, which its name guards', 'packages/a/checkride.baseline.json'],
    ['a link to a folder, which a rule would lock whole', 'packages'],
    ['a link out of the repo, which no shared rule can name', '../elsewhere.json'],
    ['a link to nothing', 'config/gone.json'],
  ])('%s gets no rule', async (_name, to) => {
    await put('checkride.evals.config.json', 'checkride.evals.baseline.json', 'packages/a/checkride.baseline.json', ...(to === null ? ['checkride.baseline.json'] : []));
    if (to !== null) await symlink(to, join(dir, 'checkride.baseline.json'));
    expect(await deny()).toEqual(NAMED);
  });

  test('removing protect takes the rule with the others, and leaves the repo’s own', async () => {
    const mine = 'Edit(/config/other.json)';
    await put('config/quality.json');
    await symlink('config/quality.json', join(dir, 'checkride.baseline.json'));
    await mkdir(join(dir, '.claude'));
    await writeFile(join(dir, CLAUDE_SETTINGS_FILE), JSON.stringify({ permissions: { deny: [mine] } }));
    expect(await deny()).toEqual([mine, ...NAMED, 'Edit(/config/quality.json)']);
    expect(await deny({ remove: ['protect'] })).toEqual([mine]);
    expect(existsSync(join(dir, record))).toBe(false);
  });

  test('a rule already there stays through installation, refresh and removal', async () => {
    const mine = 'Edit(/config/quality.json)';
    await put('config/quality.json', 'checkride.evals.config.json', 'config/evals.json');
    await symlink('config/quality.json', join(dir, 'checkride.baseline.json'));
    await symlink('config/evals.json', join(dir, 'checkride.evals.baseline.json'));
    await mkdir(join(dir, '.claude'));
    await writeFile(join(dir, CLAUDE_SETTINGS_FILE), JSON.stringify({ permissions: { deny: [mine] } }));
    expect(await deny({ remove: ['protect'] })).toEqual([mine]);
    expect(await deny()).toEqual([mine, ...NAMED, 'Edit(/config/evals.json)']);
    expect(await deny()).toEqual([mine, ...NAMED, 'Edit(/config/evals.json)']);
    expect(await deny({ remove: ['protect'] })).toEqual([mine]);
  });

  test('refuses to overwrite an unrelated file where the record would go', async () => {
    await put('config/quality.json', record);
    await symlink('config/quality.json', join(dir, 'checkride.baseline.json'));
    await expect(deny()).rejects.toThrow(record);
    expect(await readFile(join(dir, record), 'utf8')).toBe('{}');
    expect(existsSync(join(dir, CLAUDE_SETTINGS_FILE))).toBe(false);
  });

  test('a link pointed at another file gains a rule for that one, and the old rule stays, like any the repo wrote', async () => {
    await put('config/quality.json', 'config/debt.json');
    await symlink('config/quality.json', join(dir, 'checkride.baseline.json'));
    await deny();
    await rm(join(dir, 'checkride.baseline.json'));
    await symlink('config/debt.json', join(dir, 'checkride.baseline.json'));
    expect(await deny()).toEqual([...NAMED, 'Edit(/config/quality.json)', 'Edit(/config/debt.json)']);
  });
});

/**
 * Removal is what makes the gate optional *after* it is installed. Declining to
 * refresh a hook (`--hook dirty,protect`) leaves an installed one firing
 * exactly as before, so "I no longer want the stop hook" needs its own verb.
 */
describe('writeHooks — removal', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-unhook-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  /** The parsed Claude settings on disk. */
  async function settings(): Promise<{
    hooks?: Record<string, unknown[]>;
    permissions?: { deny?: string[] };
  } & Record<string, unknown>> {
    return JSON.parse(await readFile(join(dir, CLAUDE_SETTINGS_FILE), 'utf8')) as {
      hooks?: Record<string, unknown[]>;
      permissions?: { deny?: string[] };
    } & Record<string, unknown>;
  }

  test('takes out the config entry and the script it invoked', async () => {
    await writeHooks(dir, { ...EVERY, harnesses: ['claude'] });
    const result = await writeHooks(dir, { remove: ['gate'], harnesses: ['claude'] });

    expect(existsSync(join(dir, GATE_SCRIPT_FILE))).toBe(false);
    expect((await settings()).hooks?.['Stop']).toBeUndefined();
    expect(result.files.find((f) => f.path === GATE_SCRIPT_FILE)).toEqual({
      path: GATE_SCRIPT_FILE,
      changed: true,
      removed: true,
    });
  });

  test('leaves the hooks it was not asked to remove', async () => {
    await writeHooks(dir, { ...EVERY, harnesses: ['claude'] });
    await writeHooks(dir, { remove: ['gate'], harnesses: ['claude'] });
    // `protect` and `dirty` are configuration here, so "still installed" is a
    // deny rule and a PostToolUse entry rather than two files on disk.
    expect((await settings()).permissions?.deny).toHaveLength(3);
    expect((await settings()).hooks?.['PostToolUse']).toHaveLength(1);
    expect(existsSync(join(dir, GATE_SCRIPT_FILE))).toBe(false);
  });

  test('removing twice is a no-op, like every other write here', async () => {
    await writeHooks(dir, { ...EVERY, harnesses: ['claude'] });
    await writeHooks(dir, { remove: ['gate'], harnesses: ['claude'] });
    const again = await writeHooks(dir, { remove: ['gate'], harnesses: ['claude'] });
    expect(again.files.every((f) => !f.changed || f.removed !== true)).toBe(true);
  });

  /**
   * The gate guards on the edit marker only while the hook that sets it exists.
   * Dropping `dirty` and leaving the guard in place would disarm the gate on
   * every turn — it would find no marker and skip.
   */
  test('removing dirty rewrites a surviving gate unguarded', async () => {
    await writeHooks(dir, { ...EVERY, harnesses: ['claude'] });
    expect(await readFile(join(dir, GATE_SCRIPT_FILE), 'utf8')).toContain('--if-dirty');
    await writeHooks(dir, { remove: ['dirty'], harnesses: ['claude'] });
    expect(await readFile(join(dir, GATE_SCRIPT_FILE), 'utf8')).not.toContain('--if-dirty');
  });

  test('a pure removal never creates a config for a harness that had none', async () => {
    const result = await writeHooks(dir, { hooks: [], remove: ['gate'], harnesses: ['claude'] });
    expect(existsSync(join(dir, CLAUDE_SETTINGS_FILE))).toBe(false);
    expect(result.files.every((f) => !f.changed)).toBe(true);
  });

  test('removes from every selected harness', async () => {
    await writeHooks(dir, { ...EVERY, harnesses: ['claude', 'cursor'] });
    await writeHooks(dir, { remove: ['gate'], harnesses: ['claude', 'cursor'] });
    expect(existsSync(join(dir, '.cursor/hooks/checkride-gate.sh'))).toBe(false);
    const cursor = JSON.parse(await readFile(join(dir, CURSOR_HOOKS_FILE), 'utf8')) as {
      version: number;
      hooks: Record<string, unknown[]>;
    };
    expect(cursor.hooks['stop']).toBeUndefined();
    expect(cursor.hooks['preToolUse']).toHaveLength(1);
    expect(cursor.version).toBe(1);
  });

  test('dryRun removes nothing', async () => {
    await writeHooks(dir, { ...EVERY, harnesses: ['claude'] });
    const result = await writeHooks(dir, { dryRun: true, remove: ['gate'], harnesses: ['claude'] });
    expect(result.files.find((f) => f.path === GATE_SCRIPT_FILE)?.changed).toBe(true);
    expect(existsSync(join(dir, GATE_SCRIPT_FILE))).toBe(true);
  });

  test('a hook removed by hand from settings still has its script cleaned up', async () => {
    await writeHooks(dir, { ...EVERY, harnesses: ['claude'] });
    await writeFile(join(dir, CLAUDE_SETTINGS_FILE), JSON.stringify({ model: 'sonnet' }));
    await writeHooks(dir, { hooks: [], remove: ['gate'], harnesses: ['claude'] });
    expect(existsSync(join(dir, GATE_SCRIPT_FILE))).toBe(false);
    expect((await settings())['model']).toBe('sonnet');
  });
});

/**
 * The stop gate is opt-in. A run that names no hooks writes `protect` alone into
 * a repo that has none, and refreshes whatever a repo that opted in already has,
 * so the default decides what a new repo starts with and nothing more.
 */
describe('writeHooks — the default selection', () => {
  let dir: string;
  // A package.json makes the entry command a package-manager script, the repo these tests are about.
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'checkride-default-hook-'));
    await writeFile(join(dir, 'package.json'), '{"name":"x"}\n');
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  /** The parsed config at `rel`. */
  async function parsed(rel: string): Promise<{
    hooks?: Record<string, unknown[]>;
    permissions?: { deny?: string[] };
  }> {
    return JSON.parse(await readFile(join(dir, rel), 'utf8')) as {
      hooks?: Record<string, unknown[]>;
      permissions?: { deny?: string[] };
    };
  }

  test('a new repo gets protect, and no gate or edit marker, under Claude Code', async () => {
    const result = await writeHooks(dir, { harnesses: ['claude'] });
    expect(result.files.map((f) => f.path)).toEqual([CLAUDE_SETTINGS_FILE]);
    expect(existsSync(join(dir, GATE_SCRIPT_FILE))).toBe(false);
    const settings = await parsed(CLAUDE_SETTINGS_FILE);
    expect(settings.permissions?.deny).toEqual(['Edit(**/checkride.baseline.json)', 'Edit(**/.check/**)', 'Edit(**/checkride.*.baseline.json)']);
    expect(settings.hooks).toBeUndefined();
  });

  test('a new repo gets protect, and no gate or edit marker, under Cursor', async () => {
    const result = await writeHooks(dir, { harnesses: ['cursor'] });
    expect(result.files.map((f) => f.path)).toEqual([CURSOR_HOOKS_FILE, '.cursor/hooks/checkride-protect.cjs']);
    const hooks = (await parsed(CURSOR_HOOKS_FILE)).hooks ?? {};
    expect(Object.keys(hooks).toSorted()).toEqual(['beforeShellExecution', 'preToolUse']);
    expect(existsSync(join(dir, '.cursor/hooks/checkride-gate.sh'))).toBe(false);
  });

  test('a bare run in a repo with the gate keeps refreshing it', async () => {
    await writeHooks(dir, { ...EVERY, harnesses: ['claude', 'cursor'] });
    await writeFile(join(dir, GATE_SCRIPT_FILE), '# stale\n');
    await writeFile(join(dir, '.cursor/hooks/checkride-gate.sh'), '# stale\n');

    await writeHooks(dir, { harnesses: ['claude', 'cursor'] });
    for (const script of [GATE_SCRIPT_FILE, '.cursor/hooks/checkride-gate.sh']) {
      const body = await readFile(join(dir, script), 'utf8');
      expect(body).toContain('checkride gate');
      // `dirty` was installed too, so it is kept, and the gate stays guarded.
      expect(body).toContain('--if-dirty');
    }
    expect((await parsed(CLAUDE_SETTINGS_FILE)).hooks?.['Stop']).toHaveLength(1);
  });

  test('a bare run is a no-op in a repo that opted in to everything', async () => {
    await writeHooks(dir, { ...EVERY, harnesses: ['claude', 'cursor'] });
    const again = await writeHooks(dir, { harnesses: ['claude', 'cursor'] });
    expect(again.files.every((f) => !f.changed)).toBe(true);
  });

  /** A repo that chose the gate without the marker keeps that choice. */
  test('a bare run adds no hook the repo did not have, beyond protect', async () => {
    await writeHooks(dir, { hooks: ['gate'], harnesses: ['claude'] });
    await writeHooks(dir, { harnesses: ['claude'] });
    const settings = await parsed(CLAUDE_SETTINGS_FILE);
    expect(settings.hooks?.['Stop']).toHaveLength(1);
    expect(settings.hooks?.['PostToolUse']).toBeUndefined();
    expect(settings.permissions?.deny).toHaveLength(3);
    expect(await readFile(join(dir, GATE_SCRIPT_FILE), 'utf8')).not.toContain('--if-dirty');
  });

  /** An older spelling is still the gate, so it is migrated rather than dropped from the refresh. */
  test('the legacy inline gate counts as installed, and is migrated in place', async () => {
    await mkdir(join(dir, '.claude'), { recursive: true });
    const legacy = { type: 'command', command: 'pnpm run check || { echo "checkride: the gate is red" >&2; exit 2; }' };
    await writeFile(join(dir, CLAUDE_SETTINGS_FILE), JSON.stringify({ hooks: { Stop: [{ hooks: [legacy] }] } }));
    await writeHooks(dir, { harnesses: ['claude'] });
    expect(existsSync(join(dir, GATE_SCRIPT_FILE))).toBe(true);
    const stop = (await parsed(CLAUDE_SETTINGS_FILE)).hooks?.['Stop'] as { hooks: { command: string }[] }[];
    expect(stop).toHaveLength(1);
    expect(stop[0]?.hooks[0]?.command).toContain(GATE_SCRIPT_FILE);
  });
});

/** True when a run denied the call, in whichever spelling the harness uses. */
function denied(r: { code: number; stdout: string }): boolean {
  return r.code === 2 || (r.code === 0 && r.stdout.includes('"permission":"deny"'));
}

/** A pre-tool hook payload, as a harness sends it. */
function call(toolInput: Record<string, string>): string {
  return JSON.stringify({ tool_name: 'Write', tool_input: toolInput });
}

/**
 * A `beforeShellExecution` payload. `cwd` is what a relative path in the command
 * resolves against, and Cursor sends it separately from the project root.
 */
function shellCall(command: string, cwd: string): string {
  return JSON.stringify({ hook_event_name: 'beforeShellExecution', command, cwd });
}

/** The message a claude stand-down carried to the user. */
function systemMessage(stdout: string): string {
  return (JSON.parse(stdout) as { systemMessage: string }).systemMessage;
}

/**
 * The mise entry's could-not-run tail, spawned as a real process against a
 * stand-in `mise` whose `exec` fails, as the gate's launch would, and whose
 * `which` answers as each case says. `mise which` fails for an untrusted
 * `mise.toml` and a missing checkride alike, and only one of them is fixed by
 * an install (D82).
 */
describe('mise gate script behavior (live)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'checkride-mise-gate-'));
    await mkdir(join(dir, 'bin'));
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  /** Run the claude gate script with a `mise` whose `which` runs `which`, returning its exit status and stdout. */
  async function gate(which: string): Promise<{ status: number | null; stdout: string }> {
    await writeFile(join(dir, 'bin', 'mise'), `#!/bin/sh\n[ "$1" = which ] || exit 1\n${which}\n`);
    await chmod(join(dir, 'bin', 'mise'), 0o755);
    await writeFile(join(dir, 'gate.sh'), gateScript({ kind: 'mise' }, { harness: 'claude' }));
    const env = { PATH: `${join(dir, 'bin')}:/usr/bin:/bin`, CLAUDE_PROJECT_DIR: dir };
    const run = spawnSync('sh', [join(dir, 'gate.sh')], { input: '{}', env, encoding: 'utf8' });
    return { status: run.status, stdout: run.stdout };
  }

  test('an untrusted mise.toml stands the gate down naming mise trust, not an install', async () => {
    const { status, stdout } = await gate(`echo "mise ERROR Config files in ${dir}/mise.toml are not trusted." >&2; exit 1`);
    expect(status).toBe(0);
    const said = systemMessage(stdout);
    expect(said).toContain('mise has not trusted the mise.toml that pins checkride here');
    expect(said).toContain('Review mise.toml, run `mise trust`, then run `mise exec -- checkride`.');
    expect(said).not.toContain('mise install');
  });

  test('a checkride mise has not installed still stands down naming mise install', async () => {
    const { status, stdout } = await gate('echo "mise ERROR checkride is a mise bin however it is not currently active." >&2; exit 1');
    expect(status).toBe(0);
    const said = systemMessage(stdout);
    expect(said).toContain('the checkride mise.toml pins is not installed');
    expect(said).toContain('Run `mise install`');
    expect(said).not.toContain('mise trust');
  });

  test('an installed checkride that did not answer still blocks', async () => {
    expect(await gate('exit 0')).toEqual({ status: 2, stdout: '' });
  });
});

describe('protect script behavior (live)', () => {
  let dir: string;
  // A package.json makes the entry command a package-manager script, so the hook is the generated script.
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'checkride-protect-'));
    await writeFile(join(dir, 'package.json'), '{"name":"x"}\n');
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  /**
   * Run the already-written script for `harness` against `stdin`. It must not
   * write the hooks itself: the payloads run concurrently, and a second writer
   * truncating the script mid-read leaves node executing an empty file — which
   * exits 0 and reads as "allowed", so the race fails the *assertion* rather
   * than the run.
   */
  function verdict(stdin: string): { code: number; stdout: string } {
    const script = join(dir, '.cursor/hooks/checkride-protect.cjs');
    const env = { ...process.env, CLAUDE_PROJECT_DIR: dir, CURSOR_PROJECT_DIR: dir };
    try {
      const stdout = execFileSync(process.execPath, [script], { input: stdin, env, stdio: ['pipe', 'pipe', 'pipe'] });
      return { code: 0, stdout: stdout.toString() };
    } catch (err) {
      return { code: (err as { status?: number }).status ?? -1, stdout: '' };
    }
  }

  /** Write Cursor's hooks once, then run every payload against them. */
  async function verdicts(inputs: string[]): Promise<boolean[]> {
    await writeHooks(dir, { harnesses: ['cursor'] });
    return inputs.map((i) => denied(verdict(i)));
  }

  test('denies the accounting files, allows the rest', async () => {
    expect(
      await verdicts([
        call({ file_path: join(dir, 'checkride.baseline.json') }),
        call({ file_path: join(dir, '.check', 'summary.json') }),
        // A relative path is resolved against the project root, not the cwd.
        call({ file_path: '.check/digest.md' }),
        call({ file_path: join(dir, 'src', 'index.ts') }),
        // A local target keeps its baseline at its own root, which only the config
        // names, so the file is guarded by its name at any depth in the project.
        call({ file_path: join(dir, 'web', 'checkride.baseline.json') }),
        call({ file_path: 'services/api/checkride.baseline.json' }),
        shellCall('echo "{}" > web/checkride.baseline.json', dir),
        shellCall('rm checkride.baseline.json', join(dir, 'web')),
        shellCall('cat web/checkride.baseline.json', dir),
        // The same name outside the project is not this repo's.
        call({ file_path: join(dir, '..', 'checkride.baseline.json') }),
      ]),
    ).toEqual([true, true, true, false, true, true, true, true, false, false]);
  }, 30000);

  test('denies a named suite’s baseline and its output, and allows its config', async () => {
    expect(
      await verdicts([
        call({ file_path: join(dir, 'checkride.evals.baseline.json') }),
        call({ file_path: 'checkride.perf-nightly.baseline.json' }),
        call({ file_path: join(dir, '.check', 'suites', 'evals', 'summary.json') }),
        shellCall('echo "{}" > checkride.evals.baseline.json', dir),
        shellCall('rm checkride.evals.baseline.json', dir),
        // A suite's config is the repo's to edit, as the default suite's is.
        call({ file_path: join(dir, 'checkride.evals.config.json') }),
        // A suite's baseline in another case, which a filesystem that ignores case opens as the same file.
        call({ file_path: join(dir, 'checkride.Evals.baseline.json') }),
        // Not a suite's name, so not a baseline checkride reads.
        call({ file_path: join(dir, 'checkride.a.b.baseline.json') }),
        shellCall('cat checkride.evals.baseline.json', dir),
        // A local target's file for the suite, at its own root.
        call({ file_path: join(dir, 'web', 'checkride.evals.baseline.json') }),
        shellCall('rm web/checkride.evals.baseline.json', dir),
        // A suite's config at a target's root is that team's to edit.
        call({ file_path: join(dir, 'web', 'checkride.evals.config.json') }),
      ]),
    ).toEqual([true, true, true, true, true, false, true, false, false, true, true, false]);
  }, 30000);

  test('fails open on input it cannot read', async () => {
    // A broken hook must not brick every edit in the repo.
    expect(
      await verdicts([
        'not json',
        JSON.stringify({ tool_name: 'Write' }),
        JSON.stringify({ tool_input: { file_path: 42 } }),
      ]),
    ).toEqual([false, false, false]);
  }, 30000);

  test('reads every path key Cursor might send', async () => {
    // Cursor documents no key for Write/Delete, so the script accepts each
    // plausible spelling — including the two Claude Code documents.
    expect(
      await verdicts([
        call({ notebook_path: join(dir, '.check', 'n.ipynb') }),
        call({ path: join(dir, '.check', 'x') }),
        call({ target_file: join(dir, '.check', 'y') }),
      ]),
    ).toEqual([true, true, true]);
  }, 30000);

  /**
   * The gap a tool-name matcher cannot close: `echo … > checkride.baseline.json`
   * is a shell call, not a `Write`, so `preToolUse` never sees it.
   */
  test('denies a shell command that writes to the accounting files', async () => {
    expect(
      await verdicts([
        shellCall('echo "[]" > checkride.baseline.json', dir),
        shellCall('echo "[]" >> checkride.baseline.json', dir),
        // No spaces around the operator — the tokenizer splits on it anyway.
        shellCall('echo x>.check/summary.json', dir),
        shellCall('rm -rf .check', dir),
        shellCall('mv checkride.baseline.json /tmp/stash.json', dir),
        shellCall('sed -i s/a/b/ checkride.baseline.json', dir),
        shellCall('cat x | tee .check/summary.json', dir),
        shellCall('dd if=/dev/null of=.check/summary.json', dir),
        // Only the second command writes; a segment is judged on its own verb.
        shellCall('git status && echo "{}" > checkride.baseline.json', dir),
      ]),
    ).toEqual([true, true, true, true, true, true, true, true, true]);
  }, 30000);

  /**
   * The half that matters more. Triage *reads* `.check/` artifacts, so a guard
   * that denied on the mere mention of one would break the flow it exists to
   * protect — and the matcher routes every such command here to be judged.
   */
  test('allows every shell command that only reads the accounting files', async () => {
    expect(
      await verdicts([
        shellCall('cat .check/summary.json', dir),
        shellCall('jq . .check/summary.json', dir),
        shellCall('grep -r ok .check/', dir),
        shellCall('ls -la .check', dir),
        // A copy *out* of .check is a backup: the source is read, the dest written.
        shellCall('cp .check/summary.json /tmp/backup.json', dir),
        shellCall('cat .check/summary.json > /tmp/out.json', dir),
        // Mentioning the path in prose is not touching it.
        shellCall('echo ".check is checkride-owned"', dir),
        // A write, but not to accounting.
        shellCall('echo hi > src/index.ts', dir),
        shellCall('rm -rf node_modules', dir),
      ]),
    ).toEqual([false, false, false, false, false, false, false, false, false]);
  }, 30000);

  /**
   * The command's own cwd, not the project root, is what a relative path in it
   * resolves against — Cursor sends the two separately and they differ whenever
   * the agent has cd'd into a subdirectory.
   */
  test('resolves a shell path against the command’s cwd', async () => {
    expect(
      await verdicts([
        shellCall('echo x > ../checkride.baseline.json', join(dir, 'src')),
        // The same relative path from the root is a different file, and fine.
        shellCall('echo x > ../checkride.baseline.json', dir),
      ]),
    ).toEqual([true, false]);
  }, 30000);

  /**
   * macOS resolves the project root to `/private/var/…` while a harness may
   * hand over the `/var/…` spelling of the same directory. Comparing the two
   * raw made every in-repo path look external, so the baseline was writable.
   */
  test('resolves a symlinked project root before comparing', async () => {
    await writeHooks(dir, { harnesses: ['cursor'] });
    const script = join(dir, '.cursor/hooks/checkride-protect.cjs');
    // `dir` is under /var on macOS; process.cwd() would report /private/var.
    const env = { ...process.env, CURSOR_PROJECT_DIR: dir, CLAUDE_PROJECT_DIR: '' };
    const stdout = execFileSync(process.execPath, [script], {
      input: call({ file_path: join(dir, 'checkride.baseline.json') }),
      env,
      cwd: dir,
      stdio: ['pipe', 'pipe', 'pipe'],
    }).toString();
    // Cursor's denial rides in the body, not the exit code.
    expect(stdout).toContain('deny');
  }, 30000);
});

/** The body of a guard that did not run: an allow, with the reason for the user and for the agent. */
function allowed(stdout: string): string {
  const body = JSON.parse(stdout) as { permission: string; user_message: string; agent_message: string };
  expect(body.permission).toBe('allow');
  expect(body.agent_message).toBe(body.user_message);
  return body.user_message;
}

/**
 * The command form's guard, run as Cursor runs a hook: by `sh`, with the
 * payload on stdin. A stand-in `checkride` (or `mise`) on `PATH` answers as
 * each case says, or is not there at all.
 */
describe('protect hook command behavior (live)', () => {
  const PAYLOAD = JSON.stringify({ tool_name: 'Write', tool_input: { file_path: 'checkride.baseline.json' } });
  const DENY = '{"permission":"deny","user_message":"no","agent_message":"no"}';
  let dir: string;
  let bin: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'checkride-protect-guard-'));
    bin = join(dir, 'bin');
    await mkdir(bin);
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  /** Put an executable `name` on the stand-in `PATH`, running `body` under `sh`. */
  async function tool(name: string, body: string): Promise<void> {
    await writeFile(join(bin, name), `#!/bin/sh\n${body}\n`);
    await chmod(join(bin, name), 0o755);
  }

  /** Run the hook's command for `entry` as a hook runner would, on a `PATH` of the stand-ins and the system's own tools. */
  function hook(entry: { kind: 'path' } | { kind: 'mise' }): { status: number | null; stdout: string; stderr: string } {
    const done = spawnSync('/bin/sh', ['-c', protectHookCommand(entry, 'cursor')], { cwd: dir, input: PAYLOAD, encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin` } });
    return { status: done.status, stdout: done.stdout, stderr: done.stderr };
  }

  test('a checkride that denies: its body is forwarded as it wrote it, and the payload reached it', async () => {
    await tool('checkride', `cat > "${join(dir, 'seen.json')}"; printf %s '${DENY}'`);
    expect(hook({ kind: 'path' })).toEqual({ status: 0, stdout: DENY, stderr: '' });
    expect(await readFile(join(dir, 'seen.json'), 'utf8')).toBe(PAYLOAD);
  });

  test('a checkride that allows: nothing is written', async () => {
    await tool('checkride', 'cat >/dev/null');
    expect(hook({ kind: 'path' })).toEqual({ status: 0, stdout: '', stderr: '' });
  });

  test('no checkride on PATH: the call is allowed, loudly, and never with a bare non-zero status', () => {
    const { status, stdout, stderr } = hook({ kind: 'path' });
    expect(status).toBe(0);
    const message = allowed(stdout);
    expect(message).toContain('checkride: the edit guard could not run — checkride is not on PATH, and nothing in this repo pins it.');
    expect(message).toContain('This call was not checked');
    expect(message).toContain('Install checkride, or pin it in mise.toml with `mise use ');
    expect(stderr).toContain(message);
  });

  test('a checkride that fails, as one too old to have the command does: allowed, loudly, and its partial output withheld', async () => {
    await tool('checkride', `printf %s '${DENY}'; echo "checkride: unknown command 'protect'." >&2; exit 2`);
    const { status, stdout, stderr } = hook({ kind: 'path' });
    expect(status).toBe(0);
    const message = allowed(stdout);
    expect(message).toContain('checkride is here but `checkride protect` failed.');
    expect(message).toContain('Run `checkride protect --harness cursor --help` in a terminal to see why');
    expect(stdout).not.toContain('deny');
    expect(stderr).toContain("unknown command 'protect'");
  });

  test('mise with no checkride installed: allowed, loudly, naming `mise install`', async () => {
    await tool('mise', 'echo "mise ERROR checkride is not installed" >&2; exit 1');
    const { status, stdout } = hook({ kind: 'mise' });
    expect(status).toBe(0);
    const message = allowed(stdout);
    expect(message).toContain('the checkride mise.toml pins is not installed.');
    expect(message).toContain('Run `mise install`, and `mise trust` if mise has not trusted this mise.toml.');
  });

  test('no mise at all reads the same way', () => {
    expect(allowed(hook({ kind: 'mise' }).stdout)).toContain('the checkride mise.toml pins is not installed.');
  });

  test('mise’s checkride answering: its body is forwarded', async () => {
    await tool('mise', `[ "$1" = exec ] && { cat >/dev/null; printf %s '${DENY}'; }; exit 0`);
    expect(hook({ kind: 'mise' })).toEqual({ status: 0, stdout: DENY, stderr: '' });
  });
});

describe('cursor skills', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-skills-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  test('renames only the frontmatter name, leaving the body alone', () => {
    const body = '---\nname: check\ndescription: x\n---\n\n# heading\n\nname: not-frontmatter\n';
    const out = renameSkill(body, 'checkride-check');
    expect(out).toContain('name: checkride-check');
    expect(out).toContain('description: x');
    expect(out).toContain('name: not-frontmatter');
  });

  test('a body without frontmatter is passed through unchanged', () => {
    expect(renameSkill('# no frontmatter\n', 'x')).toBe('# no frontmatter\n');
  });

  test('agent-setup writes both skills under a checkride-prefixed name', async () => {
    const { runAgentSetup } = await import('../../init.js');
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'x' }));
    await mkdir(join(dir, '.cursor'), { recursive: true });
    await runAgentSetup({ cwd: dir });

    const names = ['checkride-check', 'checkride-qa'];
    const bodies = await Promise.all(
      names.map((n) => readFile(join(dir, CURSOR_SKILLS_DIR, n, 'SKILL.md'), 'utf8')),
    );
    for (const [i, body] of bodies.entries()) {
      // A bare `check` would take the `/check` slash command in every repo.
      expect(body).toContain(`name: ${names[i]}`);
      // The skill must not depend on a plugin root Cursor never sets.
      expect(body.split('\n').slice(0, 40).join('\n')).toContain('checkride triage');
    }
  }, 30000);

  test('no cursor harness, no cursor skills', async () => {
    const { runAgentSetup } = await import('../../init.js');
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'x' }));
    await runAgentSetup({ cwd: dir, harnesses: ['claude'] });
    expect(existsSync(join(dir, CURSOR_SKILLS_DIR))).toBe(false);
  }, 30000);
});
