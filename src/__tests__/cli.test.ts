import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import type { CliDeps } from '../cli.js';
import { parseCliArgs, parseHooksArgs, parseInitArgs, runCli } from '../cli.js';

function sink(): { write: (text: string) => boolean; text: () => string } {
  const lines: string[] = [];
  return { write: (text: string) => { lines.push(text); return true; }, text: () => lines.join('') };
}

/** A config whose one custom check, `probe`, exits with `code`. */
const probeConfig = (code: number): string =>
  JSON.stringify({ checks: { probe: { command: process.execPath, args: ['-e', `process.exit(${code})`] } } });

describe('parseCliArgs', () => {
  test('defaults to the run command with empty flags', () => {
    const { command, flags } = parseCliArgs([]);
    expect(command).toBe('run');
    expect(flags).toMatchObject({ bail: false, json: false, all: false, only: null });
  });

  test('parses lists and boolean flags', () => {
    const { flags } = parseCliArgs(['--only', 'types,lint', '--bail']);
    expect(flags.only).toEqual(['types', 'lint']);
    expect(flags.bail).toBe(true);
  });

  test('trims whitespace and drops empties in list flags', () => {
    expect(parseCliArgs(['--skip', ' docs , , spell ']).flags.skip).toEqual(['docs', 'spell']);
  });

  test('parses --strict (off by default)', () => {
    expect(parseCliArgs(['--strict']).flags.strict).toBe(true);
    expect(parseCliArgs([]).flags.strict).toBe(false);
  });

  test('reads a leading subcommand positional', () => {
    expect(parseCliArgs(['init']).command).toBe('init');
    expect(parseCliArgs(['run', '--json']).command).toBe('run');
  });
});

describe('parseInitArgs', () => {
  test('parses every init flag', () => {
    const opts = parseInitArgs([
      'init', '--shape', 'monorepo', '--name', 'demo', '--scope', '@s',
      '--license', 'MIT', '--author', 'Me', '--dry-run', '--add', 'lint,spell',
    ]);
    expect(opts).toMatchObject({
      shape: 'monorepo', name: 'demo', scope: '@s', license: 'MIT', author: 'Me',
      dryRun: true, add: ['lint', 'spell'],
    });
  });

  test('omits unset flags (so defaults apply)', () => {
    const opts = parseInitArgs(['init']);
    expect(opts.shape).toBeUndefined();
    expect(opts.name).toBeUndefined();
    expect(opts.dryRun).toBeUndefined();
    expect(opts.add).toBeUndefined();
  });

  test('rejects an invalid shape', () => {
    expect(() => parseInitArgs(['init', '--shape', 'nope'])).toThrow('invalid --shape');
  });

  test('parses --lang, a shape of that language and --module', () => {
    expect(parseInitArgs(['init', '--lang', 'go', '--shape', 'workspace', '--module', 'github.com/acme/api'])).toMatchObject({
      lang: 'go',
      shape: 'workspace',
      module: 'github.com/acme/api',
    });
    expect(parseInitArgs(['init', '--lang', 'rust', '--shape', 'crate'])).toMatchObject({ lang: 'rust', shape: 'crate' });
  });

  test('rejects an unknown --lang', () => {
    expect(() => parseInitArgs(['init', '--lang', 'cobol'])).toThrow("invalid --lang 'cobol' (expected ts | go | rust)");
  });

  test('a shape another language takes exits 2 before writing anything', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'checkride-cli-lang-'));
    try {
      const err = sink();
      const code = await runCli(['init', '--lang', 'go', '--shape', 'crate'], { cwd: dir, stdout: sink(), stderr: err });
      expect(code).toBe(2);
      expect(err.text()).toContain("--lang go takes --shape module | workspace, not 'crate'");
      expect(await readdir(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('parses --baseline and --force', () => {
    expect(parseInitArgs(['init', '--baseline'])).toMatchObject({ baseline: true });
    expect(parseInitArgs(['init', '--force'])).toMatchObject({ force: true });
    // Absent stays absent, so `runInit` applies its own default.
    expect(parseInitArgs(['init']).baseline).toBeUndefined();
  });
});

describe('parseHooksArgs', () => {
  test('takes the action and hook names as positionals', () => {
    expect(parseHooksArgs(['hooks', 'remove', 'protect'])).toEqual({ action: 'remove', hooks: ['protect'] });
    expect(parseHooksArgs(['hooks', 'add', 'gate,dirty'])).toEqual({ action: 'add', hooks: ['gate', 'dirty'] });
    expect(parseHooksArgs(['hooks', 'add'])).toEqual({ action: 'add' });
  });

  test('parses --harness and --dry-run', () => {
    expect(parseHooksArgs(['hooks', 'add', '--harness', 'cursor', '--dry-run'])).toEqual({
      action: 'add', harnesses: ['cursor'], dryRun: true,
    });
  });

  test('an unknown action or hook name is a usage error naming the valid set', () => {
    expect(() => parseHooksArgs(['hooks', 'sideways'])).toThrow("expected 'add' or 'remove', got 'sideways'");
    expect(() => parseHooksArgs(['hooks'])).toThrow("expected 'add' or 'remove'");
    expect(() => parseHooksArgs(['hooks', 'remove', 'nope'])).toThrow('expected gate | dirty | protect');
  });

  test('an empty selection is left for runHooks to answer per action', () => {
    // Not a malformed list — `add` means all, `remove` means "say which".
    expect(parseHooksArgs(['hooks', 'remove']).hooks).toBeUndefined();
  });
});

describe('runCli help and version', () => {
  test('--help prints usage to stdout and exits 0', async () => {
    const out = sink();
    const code = await runCli(['--help'], { cwd: process.cwd(), stdout: out, stderr: sink() });
    expect(code).toBe(0);
    expect(out.text()).toContain('Usage: checkride');
    expect(out.text()).toContain('doctor');
  });

  test('-h is an alias for --help', async () => {
    const out = sink();
    expect(await runCli(['-h'], { cwd: process.cwd(), stdout: out, stderr: sink() })).toBe(0);
    expect(out.text()).toContain('Usage: checkride');
  });

  test('--version prints a semver and exits 0', async () => {
    const out = sink();
    const code = await runCli(['--version'], { cwd: process.cwd(), stdout: out, stderr: sink() });
    expect(code).toBe(0);
    expect(out.text().trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  test('-V is an alias for --version', async () => {
    const out = sink();
    expect(await runCli(['-V'], { cwd: process.cwd(), stdout: out, stderr: sink() })).toBe(0);
    expect(out.text().trim()).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe('runCli dispatch', () => {
  test('rejects an unknown command with a usage pointer', async () => {
    const err = sink();
    const code = await runCli(['bogus'], { cwd: process.cwd(), stdout: sink(), stderr: err });
    expect(code).toBe(2);
    expect(err.text()).toContain("unknown command 'bogus'");
    expect(err.text()).toContain('checkride --help');
  });

  test.each(['constructor', 'toString', '__proto__'])('%s, which every object inherits, is an unknown command like any other', async (name) => {
    const err = sink();
    expect(await runCli([name], { cwd: process.cwd(), stdout: sink(), stderr: err })).toBe(2);
    expect(err.text()).toContain(`unknown command '${name}'`);
    const [help, bogus] = [sink(), sink()];
    expect(await runCli([name, '--help'], { cwd: process.cwd(), stdout: help, stderr: sink() })).toBe(0);
    await runCli(['bogus', '--help'], { cwd: process.cwd(), stdout: bogus, stderr: sink() });
    expect(help.text()).toBe(bogus.text());
  });

  test('returns 2 on a parse error with a clean message and usage pointer', async () => {
    const err = sink();
    const code = await runCli(['--definitely-not-a-flag'], { cwd: process.cwd(), stdout: sink(), stderr: err });
    expect(code).toBe(2);
    expect(err.text()).toContain('checkride:');
    expect(err.text()).toContain('checkride --help');
    // The verbose Node "To specify a positional…" tail is trimmed.
    expect(err.text()).not.toContain('To specify a positional');
  });

  // Probes real tool versions (pnpm, git, …); Node-CLI startup alone can
  // exceed the 5s default on slow-spawn machines.
  test('doctor exits 0 on this healthy, installed project', async () => {
    const code = await runCli(['doctor', '--json'], { cwd: process.cwd(), stdout: sink(), stderr: sink() });
    expect(code).toBe(0);
  }, 30_000);
});

describe('runCli run (built-in links path)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-cli-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  function deps(): CliDeps {
    return { cwd: dir, stdout: sink(), stderr: sink() };
  }

  test('exits 0 when the only check passes', async () => {
    await writeFile(join(dir, 'README.md'), '# clean, no links\n');
    expect(await runCli(['--only', 'links'], deps())).toBe(0);
  });

  test('exits 1 when a check fails', async () => {
    await writeFile(join(dir, 'README.md'), 'broken [x](./missing.md)\n');
    expect(await runCli(['--only', 'links'], deps())).toBe(1);
  });
});

describe('runCli baseline', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-cli-baseline-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  test('writes checkride.baseline.json at repo root and exits 0', async () => {
    await writeFile(join(dir, 'README.md'), '# clean, no links\n');
    const code = await runCli(['baseline'], { cwd: dir, stdout: sink(), stderr: sink() });
    expect(code).toBe(0);
    const path = join(dir, 'checkride.baseline.json');
    expect(existsSync(path)).toBe(true);
    // A bare dir detects no fingerprintable tool, so the baseline is empty but valid.
    const written = JSON.parse(readFileSync(path, 'utf8')) as { schema_version: number; slots: unknown };
    expect(written.schema_version).toBe(1);
    expect(written.slots).toEqual({});
  });

  test('baseline appears in --help', async () => {
    const out = sink();
    await runCli(['--help'], { cwd: dir, stdout: out, stderr: sink() });
    expect(out.text()).toContain('baseline');
  });

  test('rejects an unknown flag with exit 2 and a usage pointer', async () => {
    const err = sink();
    const code = await runCli(['baseline', '--garbage'], { cwd: dir, stdout: sink(), stderr: err });
    expect(code).toBe(2);
    expect(err.text()).toContain('checkride --help');
  });
});

describe('runCli recover', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-cli-recover-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  test('appears in --help, and recover --help prints its own text', async () => {
    const out = sink();
    await runCli(['--help'], { cwd: dir, stdout: out, stderr: sink() });
    expect(out.text()).toContain('recover');
    const own = sink();
    const code = await runCli(['recover', '--help'], { cwd: dir, stdout: own, stderr: sink() });
    expect(code).toBe(0);
    expect(own.text()).toContain('restore checkride.baseline.json from git history');
    expect(own.text()).toContain('--pick');
  });

  test('a non-repo directory exits 2 with the environment error', async () => {
    const err = sink();
    const code = await runCli(['recover'], { cwd: dir, stdout: sink(), stderr: err });
    expect(code).toBe(2);
    // "not inside a git repository", or "git is required" on a machine without git.
    expect(err.text()).toContain('checkride: recover:');
  });

  test('usage errors exit 2: bad --depth, --exact without --pick, unknown flag', async () => {
    for (const argv of [['recover', '--depth', '0'], ['recover', '--depth', 'x'], ['recover', '--exact'], ['recover', '--garbage']]) {
      const err = sink();
      const code = await runCli(argv, { cwd: dir, stdout: sink(), stderr: err });
      expect(code, argv.join(' ')).toBe(2);
    }
  });

  test('a stray positional is rejected (recover takes only flags)', async () => {
    const code = await runCli(['recover', 'somewhere'], { cwd: dir, stdout: sink(), stderr: sink() });
    expect(code).toBe(2);
  });
});

describe('runCli init', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-cli-init-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  test('generates a new flat project', async () => {
    const code = await runCli(['init', '--shape', 'flat', '--name', 'demo'], { cwd: dir, stdout: sink(), stderr: sink() });
    expect(code).toBe(0);
    expect(existsSync(join(dir, 'package.json'))).toBe(true);
    expect(existsSync(join(dir, 'AGENTS.md'))).toBe(true);
  });

  test('init --help lists init flags, exits 0, and writes nothing', async () => {
    const out = sink();
    const code = await runCli(['init', '--help'], { cwd: dir, stdout: out, stderr: sink() });
    expect(code).toBe(0);
    expect(out.text()).toContain('checkride init');
    expect(out.text()).toContain('--force');
    expect(out.text()).toContain('--baseline');
    // Help short-circuits before init runs, so no scaffold is written.
    expect(existsSync(join(dir, 'package.json'))).toBe(false);
  });

  test('new-project init prints the next-steps line', async () => {
    const out = sink();
    const code = await runCli(['init', '--shape', 'flat', '--name', 'demo'], { cwd: dir, stdout: out, stderr: sink() });
    expect(code).toBe(0);
    expect(out.text()).toContain('next: pnpm install && pnpm run check');
    // The detected manager is announced ahead of the next-steps line.
    expect(out.text()).toContain('package manager: pnpm (detected)');
    expect(out.text().indexOf('package manager:')).toBeLessThan(out.text().indexOf('next:'));
  });

  test('rejects an invalid shape with exit 2', async () => {
    const err = sink();
    const code = await runCli(['init', '--shape', 'nope', '--name', 'demo'], { cwd: dir, stdout: sink(), stderr: err });
    expect(code).toBe(2);
    expect(err.text()).toContain('invalid --shape');
  });

  test('refuses to overwrite an existing file with exit 2, writing nothing', async () => {
    await writeFile(join(dir, 'README.md'), '# keep me\n');
    const err = sink();
    const code = await runCli(['init', '--shape', 'flat', '--name', 'demo'], { cwd: dir, stdout: sink(), stderr: err });
    expect(code).toBe(2);
    expect(err.text()).toContain('README.md');
    expect(existsSync(join(dir, 'package.json'))).toBe(false);
  });

  test('--force overwrites and exits 0', async () => {
    await writeFile(join(dir, 'README.md'), '# stale\n');
    const code = await runCli(['init', '--shape', 'flat', '--name', 'demo', '--force'], { cwd: dir, stdout: sink(), stderr: sink() });
    expect(code).toBe(0);
    expect(existsSync(join(dir, 'package.json'))).toBe(true);
  });
});

describe('runCli agent-setup', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-cli-agent-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  test('appears in --help', async () => {
    const out = sink();
    await runCli(['--help'], { cwd: dir, stdout: out, stderr: sink() });
    expect(out.text()).toContain('agent-setup');
  });

  test('writes the AGENTS stanza and the Stop hook, exit 0', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    const code = await runCli(['agent-setup'], { cwd: dir, stdout: sink(), stderr: sink() });
    expect(code).toBe(0);
    expect(existsSync(join(dir, 'AGENTS.md'))).toBe(true);
    expect(existsSync(join(dir, '.claude', 'settings.json'))).toBe(true);
  });

  test('refuses a flag only init takes, and --hook beside --no-hook, writing nothing', async () => {
    for (const [args, said] of [
      [['--shape', 'flat'], "Unknown option '--shape'"],
      [['--baseline'], "Unknown option '--baseline'"],
      [['--hook', 'gate', '--no-hook'], "--hook and --no-hook can't go together"],
      [['--hook', 'gate', '--remove-hook', 'gate'], "'gate' named by both --hook and --remove-hook"],
    ] as const) {
      const err = sink();
      expect(await runCli(['agent-setup', ...args], { cwd: dir, stdout: sink(), stderr: err })).toBe(2);
      expect(err.text()).toContain(said);
    }
    expect(await readdir(dir)).toEqual([]);
  });

  test('--no-hook skips the Stop hook', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    const code = await runCli(['agent-setup', '--no-hook'], { cwd: dir, stdout: sink(), stderr: sink() });
    expect(code).toBe(0);
    expect(existsSync(join(dir, 'AGENTS.md'))).toBe(true);
    expect(existsSync(join(dir, '.claude', 'settings.json'))).toBe(false);
  });
});

/**
 * `fix` was the one command with no coverage of its CLI dispatch — `runFix`
 * itself is well tested, but nothing drove it through `runCli`, so a broken
 * wiring between the two (a dropped flag, a swapped stream, a lost exit code)
 * would not have failed the build.
 */
describe('runCli fix', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-cli-fix-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  test('reports and exits 0 when no active adapter exposes a fix', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'bare' }));
    const err = sink();
    const code = await runCli(['fix'], { cwd: dir, stdout: sink(), stderr: err });
    expect(code).toBe(0);
    expect(err.text()).toContain('no active adapters');
  });

  test('runs a configured adapter fix and reports it on stderr', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fixable' }));
    // A custom check carrying `fixArgs`, so `fix` has something to run. The
    // command is a no-op node process — this asserts the dispatch, not a tool.
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({
      checks: { links: false, tidy: { command: 'node', args: ['-e', ''], fixArgs: ['-e', ''] } },
    }));
    const err = sink();
    const code = await runCli(['fix'], { cwd: dir, stdout: sink(), stderr: err });
    expect(code).toBe(0);
    expect(err.text()).toContain('fix tidy');
    expect(err.text()).toContain('✔ tidy');
  });

  test('a fix command that fails carries its exit code out of the CLI', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fixable' }));
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({
      checks: { links: false, tidy: { command: 'node', args: ['-e', ''], fixArgs: ['-e', 'process.exit(3)'] } },
    }));
    const err = sink();
    expect(await runCli(['fix'], { cwd: dir, stdout: sink(), stderr: err })).toBe(1);
    expect(err.text()).toContain('✘ tidy');
  });

  test('an unknown slot in --only is a usage error here too', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'bare' }));
    const err = sink();
    expect(await runCli(['fix', '--only', 'lints'], { cwd: dir, stdout: sink(), stderr: err })).toBe(2);
    expect(err.text()).toContain("'lints'");
  });

  test('refuses --static-only, saying why, and writes nothing', async () => {
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({
      checks: { links: false, tidy: { command: 'node', args: ['-e', ''], fixArgs: ['-e', 'require("fs").writeFileSync("touched", "")'] } },
    }));
    const err = sink();
    expect(await runCli(['fix', '--static-only'], { cwd: dir, stdout: sink(), stderr: err })).toBe(2);
    expect(err.text()).toBe("checkride: fix doesn't take --static-only: fixers rewrite files and can load the repo's code\n");
    expect(existsSync(join(dir, 'touched'))).toBe(false);
  });
});

/** The warning a config read prints for a top-level key nothing reads. */
function warning(file: string, key: string): string {
  return `checkride: ${file} has an unknown top-level key "${key}", which nothing reads`;
}

describe('runCli --config and CHECKRIDE_CONFIG', () => {
  let dir: string;
  let outside: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'checkride-cli-config-'));
    outside = await mkdtemp(join(tmpdir(), 'checkride-cli-config-outside-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  });

  function deps(env: Record<string, string> = {}, stderr = sink(), stdout = sink()): CliDeps {
    return { cwd: dir, stdout, stderr, env };
  }

  test('run, fix and doctor warn on stderr about an unknown top-level key, in the repo’s config or a named one, and go on', async () => {
    const config = JSON.parse(probeConfig(0)) as Record<string, unknown>;
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ ...config, check: {} }));
    await writeFile(join(outside, 'ci.json'), JSON.stringify({ ...config, gaet: {} }));
    for (const argv of [['--only', 'probe'], ['fix'], ['doctor']]) {
      const err = sink();
      expect(await runCli(argv, deps({}, err)), argv.join(' ')).not.toBe(2);
      expect(err.text(), argv.join(' ')).toContain(warning('checkride.config.json', 'check'));
      const named = sink();
      await runCli([...argv, '--config', join(outside, 'ci.json')], deps({}, named));
      expect(named.text(), argv.join(' ')).toContain(warning(join(outside, 'ci.json'), 'gaet'));
    }
  });

  test('--config reads that file instead of the repo’s', async () => {
    await writeFile(join(dir, 'checkride.config.json'), probeConfig(1));
    await writeFile(join(outside, 'ci.json'), probeConfig(0));
    expect(await runCli(['--only', 'probe'], deps())).toBe(1);
    expect(await runCli(['--config', join(outside, 'ci.json'), '--only', 'probe'], deps())).toBe(0);
  });

  test('the selection is validated against the named config', async () => {
    // `probe` exists only in the named file, so without the flag it is an unknown slot.
    await writeFile(join(outside, 'ci.json'), probeConfig(0));
    expect(await runCli(['--only', 'probe'], deps())).toBe(2);
    expect(await runCli(['--config', join(outside, 'ci.json'), '--only', 'probe'], deps())).toBe(0);
  });

  test('CHECKRIDE_CONFIG does the same, and the flag beats it', async () => {
    await writeFile(join(outside, 'pass.json'), probeConfig(0));
    await writeFile(join(outside, 'fail.json'), probeConfig(1));
    const env = { CHECKRIDE_CONFIG: join(outside, 'pass.json') };
    expect(await runCli(['--only', 'probe'], deps(env))).toBe(0);
    expect(await runCli(['--config', join(outside, 'fail.json'), '--only', 'probe'], deps(env))).toBe(1);
  });

  test('a relative path resolves against the working directory', async () => {
    await mkdir(join(dir, 'configs'));
    await writeFile(join(dir, 'configs', 'ci.json'), probeConfig(0));
    expect(await runCli(['--config', 'configs/ci.json', '--only', 'probe'], deps())).toBe(0);
    expect(await runCli(['--only', 'probe'], deps({ CHECKRIDE_CONFIG: 'configs/ci.json' }))).toBe(0);
  });

  test('a relative extends resolves against the named file, not the working directory', async () => {
    await writeFile(join(outside, 'base.json'), probeConfig(0));
    await writeFile(join(outside, 'ci.json'), JSON.stringify({ extends: './base.json' }));
    expect(await runCli(['--config', join(outside, 'ci.json'), '--only', 'probe'], deps())).toBe(0);
  });

  test('a missing file exits 2, names its source, and writes nothing', async () => {
    const missing = join(outside, 'nope.json');
    const flagErr = sink();
    expect(await runCli(['--config', missing], deps({}, flagErr))).toBe(2);
    expect(flagErr.text()).toContain(`--config names a missing file: ${missing}`);
    const varErr = sink();
    expect(await runCli([], deps({ CHECKRIDE_CONFIG: missing }, varErr))).toBe(2);
    expect(varErr.text()).toContain(`CHECKRIDE_CONFIG names a missing file: ${missing}`);
    expect(existsSync(join(dir, '.check'))).toBe(false);
  });

  test('--config with an empty path is a usage error; an empty variable counts as unset', async () => {
    await writeFile(join(dir, 'checkride.config.json'), probeConfig(1));
    expect(await runCli(['--config', '', '--only', 'probe'], deps())).toBe(2);
    expect(await runCli(['--only', 'probe'], deps({ CHECKRIDE_CONFIG: '' }))).toBe(1);
  });

  test('baseline --config writes the baseline at the repo root', async () => {
    await writeFile(join(outside, 'ci.json'), JSON.stringify({ checks: { links: false } }));
    expect(await runCli(['baseline', '--config', join(outside, 'ci.json')], deps())).toBe(0);
    expect(existsSync(join(dir, 'checkride.baseline.json'))).toBe(true);
    expect(existsSync(join(outside, 'checkride.baseline.json'))).toBe(false);
  });

  test('baseline with a missing --config exits 2 and writes no baseline', async () => {
    expect(await runCli(['baseline', '--config', join(outside, 'nope.json')], deps())).toBe(2);
    expect(existsSync(join(dir, 'checkride.baseline.json'))).toBe(false);
  });

  test('fix runs the named config’s fix commands', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fixable' }));
    await writeFile(join(outside, 'ci.json'), JSON.stringify({
      checks: { links: false, tidy: { command: process.execPath, args: ['-e', ''], fixArgs: ['-e', ''] } },
    }));
    const err = sink();
    expect(await runCli(['fix', '--config', join(outside, 'ci.json')], deps({}, err))).toBe(0);
    expect(err.text()).toContain('✔ tidy');
  });

  test('doctor reports the named config’s slots', async () => {
    await writeFile(join(outside, 'ci.json'), JSON.stringify({ checks: { links: false } }));
    const out = sink();
    await runCli(['doctor', '--json', '--config', join(outside, 'ci.json')], deps({}, sink(), out));
    const report = JSON.parse(out.text()) as { checks: { name: string; enablement?: string }[] };
    expect(report.checks.find((c) => c.name === 'links')?.enablement).toBe('disabled');
    expect(await runCli(['doctor', '--config', join(outside, 'nope.json')], deps())).toBe(2);
  }, 30_000);
});

describe('runCli --annotate / CHECKRIDE_ANNOTATE', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'checkride-cli-annotate-'));
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({
      checks: { links: false, probe: { command: process.execPath, args: ['-e', 'console.error("boom"); process.exit(1)'] } },
    }));
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  async function cli(argv: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
    const stdout = sink();
    const stderr = sink();
    const code = await runCli(argv, { cwd: dir, stdout, stderr, env });
    return { code, stdout: stdout.text(), stderr: stderr.text() };
  }

  const LINE = '::error title=probe::boom\n';

  test('--annotate <value> parses to its raw value, and is absent when not passed', () => {
    expect(parseCliArgs(['--annotate', 'github']).annotate).toBe('github');
    expect(parseCliArgs([])).not.toHaveProperty('annotate');
  });

  test('the flag switches annotations on, and so does the variable', async () => {
    expect((await cli(['--annotate', 'github'])).stderr.endsWith(LINE)).toBe(true);
    expect((await cli(['--annotate=github'])).stderr.endsWith(LINE)).toBe(true);
    expect((await cli([], { CHECKRIDE_ANNOTATE: 'github' })).stderr.endsWith(LINE)).toBe(true);
  });

  test('neither one given writes none, an empty variable counts as unset, and GITHUB_ACTIONS never switches it on', async () => {
    expect((await cli([])).stderr).not.toContain('::error');
    expect((await cli([], { CHECKRIDE_ANNOTATE: '' })).stderr).not.toContain('::error');
    const inActions = await cli([], { GITHUB_ACTIONS: 'true', CI: 'true' });
    expect(inActions.code).toBe(1);
    expect(inActions.stderr).not.toContain('::error');
  });

  test('a value other than github is a usage error naming what gave it and the accepted value', async () => {
    expect(await cli(['--annotate', 'gitlab'])).toEqual({ code: 2, stdout: '', stderr: "checkride: invalid --annotate 'gitlab' (expected github)\n" });
    expect(await cli([], { CHECKRIDE_ANNOTATE: 'sarif' })).toEqual({ code: 2, stdout: '', stderr: "checkride: invalid CHECKRIDE_ANNOTATE 'sarif' (expected github)\n" });
    expect((await cli(['--annotate', ''])).stderr).toBe("checkride: invalid --annotate '' (expected github)\n");
    expect((await cli(['--annotate'])).code).toBe(2);
    // Nothing ran before the error.
    expect(existsSync(join(dir, '.check'))).toBe(false);
  });

  test('the flag wins over the variable, a bad variable included', async () => {
    const both = await cli(['--annotate', 'github'], { CHECKRIDE_ANNOTATE: 'sarif' });
    expect(both.code).toBe(1);
    expect(both.stderr.endsWith(LINE)).toBe(true);
    expect((await cli(['--annotate', 'sarif'], { CHECKRIDE_ANNOTATE: 'github' })).stderr).toBe("checkride: invalid --annotate 'sarif' (expected github)\n");
  });

  test('it rides beside the other run flags, and under --json stdout still parses', async () => {
    const run = await cli(['--annotate', 'github', '--json', '--only', 'probe', '--strict', '--digest', '--bail']);
    expect(run.code).toBe(1);
    expect((JSON.parse(run.stdout) as { ok: boolean }).ok).toBe(false);
    expect(run.stderr).toBe(LINE);
  });

  test('fix, doctor, baseline and the readers don’t take the flag, and never read the variable', async () => {
    expect(await cli(['fix', '--annotate', 'github'])).toEqual({ code: 2, stdout: '', stderr: "checkride: fix doesn't take --annotate: only a run has findings to annotate\n" });
    expect(await cli(['doctor', '--annotate', 'github'])).toEqual({ code: 2, stdout: '', stderr: "checkride: doctor doesn't take --annotate: only a run has findings to annotate\n" });
    // The run-only refusal comes first, whatever else the command would refuse.
    expect((await cli(['fix', '--annotate', 'github', '--out', 'o'])).stderr).toBe("checkride: fix doesn't take --annotate: only a run has findings to annotate\n");
    for (const command of ['baseline', 'recover', 'triage', 'qa', 'gate']) {
      // oxlint-disable-next-line no-await-in-loop -- each command is one short run, asserted in turn.
      expect(await cli([command, '--annotate', 'github']), command).toMatchObject({ code: 2, stderr: expect.stringContaining("Unknown option '--annotate'") as unknown });
    }
  }, 30_000);

  test('a stray CHECKRIDE_ANNOTATE is ignored without a word by fix, doctor and baseline, whatever it holds', async () => {
    for (const value of ['github', 'sarif']) {
      const env = { CHECKRIDE_ANNOTATE: value };
      // oxlint-disable-next-line no-await-in-loop -- each command is one short run, asserted in turn.
      const fix = await cli(['fix'], env);
      expect(fix.code).toBe(0);
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const doctor = await cli(['doctor', '--json'], env);
      expect(() => JSON.parse(doctor.stdout) as unknown).not.toThrow();
      // The capture runs the failing probe, and writes no annotation for it.
      // oxlint-disable-next-line no-await-in-loop -- as above.
      const baseline = await cli(['baseline'], env);
      expect(baseline.code).toBe(0);
      for (const { stdout, stderr } of [fix, doctor, baseline]) {
        expect(`${stdout}${stderr}`).not.toContain('CHECKRIDE_ANNOTATE');
        expect(`${stdout}${stderr}`).not.toContain('::error');
      }
    }
  }, 30_000);
});

/** Whether a run's stderr redrew a board row (an escape sequence), or printed only lines. */
function redrew(text: string): boolean {
  return text.includes(`${String.fromCodePoint(27)}[`);
}

describe('runCli --progress / CHECKRIDE_PROGRESS', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'checkride-cli-progress-'));
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({
      checks: { links: false, probe: { command: process.execPath, args: ['-e', ''] } },
    }));
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  /** A run on a stderr that is a terminal 40 rows tall, with `env` as its environment. */
  async function onTerminal(argv: string[], env: Record<string, string> = {}): Promise<{ code: number; stderr: string }> {
    const err = sink();
    const stderr = { write: err.write, isTTY: true, rows: 40, columns: 120 };
    const code = await runCli(argv, { cwd: dir, stdout: sink(), stderr, env });
    return { code, stderr: err.text() };
  }

  test('--progress <value> parses to its raw value, and is absent when not passed', () => {
    expect(parseCliArgs(['--progress', 'log']).progress).toBe('log');
    expect(parseCliArgs([])).not.toHaveProperty('progress');
  });

  test('a terminal gets the board; --progress log, the variable, CI and TERM=dumb get the log', async () => {
    expect(redrew((await onTerminal([])).stderr)).toBe(true);
    expect(redrew((await onTerminal(['--progress', 'auto'])).stderr)).toBe(true);
    for (const [argv, env] of [[['--progress', 'log'], {}], [[], { CHECKRIDE_PROGRESS: 'log' }], [[], { CI: 'true' }], [[], { TERM: 'dumb' }]] as const) {
      const run = await onTerminal([...argv], { ...env });
      expect(run.code).toBe(0);
      expect(redrew(run.stderr)).toBe(false);
      expect(run.stderr).toContain('  ▸ probe  ');
    }
  });

  test('the flag wins over the variable, and an empty variable counts as unset', async () => {
    expect(redrew((await onTerminal(['--progress', 'auto'], { CHECKRIDE_PROGRESS: 'log' })).stderr)).toBe(true);
    expect(redrew((await onTerminal([], { CHECKRIDE_PROGRESS: '' })).stderr)).toBe(true);
  });

  test('the board draws its secondary text faint, unless NO_COLOR is set to anything but empty', async () => {
    const FAINT = '\u001b[2m';
    expect((await onTerminal([])).stderr).toContain(FAINT);
    expect((await onTerminal([], { NO_COLOR: '' })).stderr).toContain(FAINT);
    const plain = await onTerminal([], { NO_COLOR: '1' });
    expect(redrew(plain.stderr)).toBe(true);
    expect(plain.stderr).not.toContain(FAINT);
  });

  test('a value other than auto or log is a usage error, and fix and doctor refuse the flag', async () => {
    expect(await onTerminal(['--progress', 'board'])).toEqual({ code: 2, stderr: "checkride: invalid --progress 'board' (expected auto | log)\n" });
    expect(await onTerminal([], { CHECKRIDE_PROGRESS: 'quiet' })).toEqual({ code: 2, stderr: "checkride: invalid CHECKRIDE_PROGRESS 'quiet' (expected auto | log)\n" });
    expect(await onTerminal(['fix', '--progress', 'log'])).toEqual({ code: 2, stderr: "checkride: fix doesn't take --progress: only a run draws its checks' progress\n" });
    expect((await onTerminal(['doctor', '--progress', 'log'])).code).toBe(2);
  });
});
