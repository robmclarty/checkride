/**
 * Contract: multi-target runs (R8, R9, D48; docs/contract.md §summary.json).
 *
 * With `targets` declared, a target's slots run once for that target, from its
 * root, as `<target>:<slot>`, and write under `<out>/<target>/`. `{out}`
 * expands to that absolute directory, so two targets' tools never write one
 * report over the other. A run first deletes the directories of the targets
 * the previous summary listed and the config dropped, and nothing else.
 *
 * A local target (D8; docs/contract.md §Local targets) keeps the rest of
 * itself in `<root>/checkride.config.json`, which ranks where the target's
 * own `checks` rank. The second suite here locks what that file and its
 * entry may hold, how each refusal names the file, and that a `--config`
 * file and a config handed to `runChecks` compose as the repo's own does.
 *
 * A config may also `include` the files that declare more targets (D9;
 * docs/contract.md §Included config files). The third suite locks the flat
 * names, each refusal and the file it names, and the file `doctor` lists
 * beside each target.
 *
 * A command typed inside a local target, or beside an included file, finds
 * the config that claims the directory and runs from the repo's root (D33;
 * docs/contract.md §Running from inside a target). The last suite locks what
 * a run there covers, that every other command acts on the whole repo, that
 * `init`, `agent-setup` and `hooks` write where they're typed, from what the
 * repo around it runs, the stderr line each gives, and that without a git work
 * tree nothing walks up.
 *
 * The real CLI runs in-process with `spawn` faked, as the invariance golden
 * does, so the real adapter rows resolve and launch while nothing is
 * installed. The fake answers every spawn with `{}` on stdout, unless a case
 * gave a tool something to say, and a stderr line naming the argv and working
 * directory it was handed, and writes the report a tool given
 * `--outputFile=<path>` would write there, naming its working directory. It
 * makes no directory, so a report lands only where checkride prepared one.
 * Each case reads back where the summary says a check ran and wrote.
 */

// `execFileSync` and the rest come from the mocked module, which spreads the
// real one; only `spawn`, which every check goes through, is faked.
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { CliDeps } from '../../src/cli.js';
import { runCli } from '../../src/cli.js';
import { runChecks } from '../../src/index.js';
import { stopClock } from '../helpers/still-clock.js';

/**
 * Prefix of the stderr line the fake spawner writes, which nothing a real tool
 * prints starts with, and what a tool answers in place of `{}` and exit 0, by
 * the name its argv holds.
 */
const { MARKER, answers } = vi.hoisted(() => ({ MARKER: 'targets-spawn: ', answers: new Map<string, { stdout: string; code: number }>() }));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const { writeFileSync } = await import('node:fs');

  /** Stand in for a child process that exits at once, after writing what a tool given `--outputFile` writes. */
  function spawn(command: string, args: readonly string[], options: { cwd?: string } = {}): unknown {
    const answer = args.flatMap((arg) => answers.get(arg) ?? [])[0] ?? { stdout: '{}', code: 0 };
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), { pid: undefined, stdout, stderr });
    let open = 2;
    const drained = (): void => {
      open -= 1;
      if (open === 0) child.emit('close', answer.code, null);
    };
    stdout.on('end', drained);
    stderr.on('end', drained);
    setImmediate(() => {
      const report = args.find((arg) => arg.startsWith('--outputFile='));
      if (report !== undefined) writeFileSync(report.slice('--outputFile='.length), JSON.stringify({ cwd: options.cwd }));
      stdout.end(answer.stdout);
      stderr.end(`${MARKER}${JSON.stringify({ argv: [command, ...args], cwd: options.cwd ?? null })}\n`);
      stdout.resume();
      stderr.resume();
    });
    return child;
  }

  return { ...actual, spawn };
});

type Check = {
  name: string;
  target?: string;
  slot?: string;
  pack?: string;
  cwd?: string;
  adapter: string | null;
  skipped?: boolean;
  argv?: string[];
  output_file: string | null;
};
type Summary = { targets?: unknown; checks: Check[] };

/** A sink that keeps what it is given, so a failed run can say why. */
function buffer(): { out: CliDeps['stdout']; text: () => string } {
  let text = '';
  return { out: { write: (chunk: string) => { text += chunk; return true; } }, text: () => text };
}

/** A custom check; the fake spawner exits it 0. */
const custom = { command: 'node', args: ['-e', ''] };

/** What the fake spawner was handed for one check, read back from the stderr file the summary's check wrote in `out`. */
async function spawned(out: string, check: Check): Promise<{ argv: string[]; cwd: string }> {
  const prefix = check.target === undefined ? '' : `${check.target}/`;
  const text = await readFile(join(out, `${prefix}${check.slot ?? check.name}.stderr.txt`), 'utf8');
  const line = text.split('\n').find((l) => l.startsWith(MARKER)) ?? '';
  return JSON.parse(line.slice(MARKER.length)) as { argv: string[]; cwd: string };
}

describe('multi-target runs', () => {
  let dir: string;
  beforeEach(async () => {
    // Real, because each check's working directory comes back as the real path (macOS's /var is /private/var).
    dir = realpathSync(await mkdtemp(join(tmpdir(), 'checkride-targets-')));
    vi.stubEnv('CHECKRIDE_OUT', undefined);
    vi.stubEnv('CHECKRIDE_CONFIG', undefined);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  /** Write `files` under the repo, each path relative to it. */
  async function lay(files: Record<string, string>): Promise<void> {
    for (const [path, text] of Object.entries(files)) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), text);
    }
  }

  /** Write the config, run the CLI with `argv`, and read the summary from `out`. */
  async function run(config: unknown, argv: string[] = [], out = join(dir, '.check')): Promise<Summary> {
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify(config));
    const err = buffer();
    const code = await runCli(argv, { cwd: dir, stdout: buffer().out, stderr: err.out, env: {} });
    expect(code, err.text()).toBe(0);
    return JSON.parse(await readFile(join(out, 'summary.json'), 'utf8')) as Summary;
  }

  /** The `--out` folder the R9 cases share. */
  const outFolder = (): string => join(dir, 'out');

  /**
   * Every repo here is a workspace whose root `package.json` sits above its ts
   * targets, which `unclaimed` reports unless the config leaves it out.
   */
  const workspaceRoot = { ignore: ['package.json'] };

  const twoTargets = {
    targets: { web: { lang: 'ts', root: 'apps/web' }, api: { lang: 'ts', root: 'apps/api' } },
    checks: { links: false },
    unclaimed: workspaceRoot,
  };

  test('two ts targets each run vitest from their own root, and each report lands where the summary says', async () => {
    await lay({ 'package.json': '{"name":"repo"}', 'apps/web/vitest.config.ts': '', 'apps/api/vitest.config.ts': '' });
    const summary = await run(twoTargets, ['--only', 'test']);
    const ran = summary.checks.filter((c) => c.skipped !== true);
    expect(ran.map((c) => c.name)).toEqual(['web:test', 'api:test']);
    const out = join(dir, '.check');
    for (const check of ran) {
      const root = join(dir, 'apps', check.target ?? '');
      expect(check).toMatchObject({ adapter: 'vitest', slot: 'test', pack: 'ts', cwd: `apps/${check.target}` });
      // The summary's argv names the report, and the tool ran from the target's root.
      const flag = check.argv?.find((arg) => arg.startsWith('--outputFile=')) ?? '';
      expect(flag).toBe(`--outputFile=${join(out, check.target ?? '', 'test.json')}`);
      expect(await spawned(out, check)).toMatchObject({ cwd: root });
      expect(JSON.parse(await readFile(flag.slice('--outputFile='.length), 'utf8'))).toEqual({ cwd: root });
    }
  });

  test("a target's JSON artifact is named <target>/<file>, and that file exists", async () => {
    await lay({ 'package.json': '{"name":"repo"}', 'apps/web/.oxlintrc.json': '{}', 'apps/api/.oxlintrc.json': '{}' });
    const summary = await run(twoTargets, ['--only', 'web:lint']);
    const lint = summary.checks.find((c) => c.name === 'web:lint');
    expect(lint).toMatchObject({ adapter: 'oxlint', output_file: 'web/lint.json' });
    expect(existsSync(join(dir, '.check', 'web', 'lint.json'))).toBe(true);
    // The narrowed-away twin rides as a skipped row that still says whose it is.
    expect(summary.checks.find((c) => c.name === 'api:lint')).toMatchObject({ skipped: true, target: 'api', cwd: 'apps/api' });
  });

  test('checks follow the catalogue, scope, target order, then custom checks (R8.4)', async () => {
    await lay({ 'package.json': '{"name":"repo"}', 'apps/web/.oxlintrc.json': '{}', 'apps/api/.oxlintrc.json': '{}' });
    const summary = await run({
      targets: { web: { lang: 'ts', root: 'apps/web', checks: { probe: custom } }, api: { lang: 'ts', root: 'apps/api' } },
      packs: { ts: { checks: { e2e: custom } } },
      checks: { licenses: custom },
      unclaimed: workspaceRoot,
    });
    expect(summary.checks.map((c) => c.name)).toEqual([
      'web:types', 'api:types', 'web:lint', 'api:lint', 'struct', 'web:dead', 'api:dead', 'web:test', 'api:test',
      'docs', 'links', 'spell', 'unclaimed', 'licenses', 'web:e2e', 'web:probe', 'api:e2e',
    ]);
    expect(summary.targets).toEqual([{ name: 'web', pack: 'ts', root: 'apps/web' }, { name: 'api', pack: 'ts', root: 'apps/api' }]);
  });

  test("a repo-scope check's {out} is the absolute output directory, and it runs from the repo root", async () => {
    await lay({ 'package.json': '{"name":"repo"}', 'apps/web/.keep': '', 'apps/api/.keep': '' });
    const config = { ...twoTargets, checks: { links: false, report: { command: 'node', args: ['{out}/report.txt'] } } };
    const summary = await run(config, ['--only', 'report']);
    const report = summary.checks.find((c) => c.name === 'report');
    expect(report).toMatchObject({ slot: 'report', pack: 'repo', argv: ['node', join(dir, '.check', 'report.txt')] });
    expect(report).not.toHaveProperty('target');
    expect(await spawned(join(dir, '.check'), report as Check)).toMatchObject({ cwd: dir });
  });

  test("a target's scratch files sit under its own root's .check/", async () => {
    await lay({
      'package.json': '{"name":"repo"}',
      'apps/web/package.json': '{"name":"web"}',
      'apps/web/tsconfig.json': '{}',
      'apps/web/src/index.ts': 'export const x = 1;\n',
      'apps/web/README.md': '# web\n\n<!-- snippet: check -->\n```ts\nconst y = 1;\n```\n',
    });
    const summary = await run(
      { targets: { web: { lang: 'ts', root: 'apps/web', checks: { snippets: 'snippets' } } }, checks: { links: false } },
      ['--only', 'web:snippets'],
    );
    expect(summary.checks.find((c) => c.name === 'web:snippets')).toMatchObject({ output_file: 'web/snippets.json' });
    expect(existsSync(join(dir, 'apps', 'web', '.check', 'doc-snippets', 'tsconfig.json'))).toBe(true);
    expect(existsSync(join(dir, '.check', 'doc-snippets'))).toBe(false);
  });

  test("a separate --out doesn't permit a target to write through a linked .check", async () => {
    const repo = join(dir, 'repo');
    const config = { targets: { web: { lang: 'ts', root: 'web', checks: { snippets: 'snippets' } } }, checks: { links: false } };
    await lay({
      'repo/checkride.config.json': JSON.stringify(config),
      'repo/web/package.json': '{"name":"web"}',
      'repo/web/tsconfig.json': '{}',
      'repo/web/src/index.ts': 'export const x = 1;\n',
      'repo/web/README.md': '<!-- snippet: check -->\n```ts\nconst y = 1;\n```\n',
      'kept/mine.txt': 'mine',
    });
    await symlink(join(dir, 'kept'), join(repo, 'web', '.check'));
    const code = await runCli(['--out', outFolder(), '--only', 'web:snippets'], { cwd: repo, stdout: buffer().out, stderr: buffer().out, env: {} });
    expect(code).toBe(1);
    expect(await readFile(join(outFolder(), 'web', 'snippets.stderr.txt'), 'utf8')).toContain('symlink');
    expect(await readdir(join(dir, 'kept'))).toEqual(['mine.txt']);
  });

  describe('deleting the directories of dropped targets (R9)', () => {
    const withOld = {
      targets: {
        web: { lang: 'ts', root: 'apps/web', checks: { probe: custom } },
        old: { lang: 'ts', root: 'apps/old', checks: { probe: custom } },
      },
      checks: { links: false },
      unclaimed: workspaceRoot,
    };
    const webOnly = { targets: { web: withOld.targets.web }, checks: { links: false }, unclaimed: workspaceRoot };

    beforeEach(async () => {
      await lay({ 'package.json': '{"name":"repo"}', 'apps/web/.keep': '', 'apps/old/.keep': '' });
    });

    test('a run deletes the directory of a target the config dropped, and leaves an unrelated folder in --out alone', async () => {
      await run(withOld, ['--out', 'out'], outFolder());
      expect(existsSync(join(outFolder(), 'old', 'probe.stdout.txt'))).toBe(true);
      // Things in the folder checkride didn't write: a folder of notes, and one
      // named like a target that no summary ever listed.
      await lay({ 'out/notes/keep.md': 'mine\n', 'out/api/keep.md': 'mine too\n' });

      const summary = await run(webOnly, ['--out', 'out'], outFolder());
      expect(summary.targets).toEqual([{ name: 'web', pack: 'ts', root: 'apps/web' }]);
      expect(existsSync(join(outFolder(), 'old'))).toBe(false);
      expect(existsSync(join(outFolder(), 'web', 'probe.stdout.txt'))).toBe(true);
      expect(await readFile(join(outFolder(), 'notes', 'keep.md'), 'utf8')).toBe('mine\n');
      expect(await readFile(join(outFolder(), 'api', 'keep.md'), 'utf8')).toBe('mine too\n');
    });

    test('a folder already under --out that a target wrote into keeps its own files when the target is dropped (D57)', async () => {
      // The user's folder happens to share its name with a target added later.
      await lay({ 'out/old/mine.md': 'mine\n' });
      await run(withOld, ['--out', 'out'], outFolder());
      expect(existsSync(join(outFolder(), 'old', 'probe.stdout.txt'))).toBe(true);

      await run(webOnly, ['--out', 'out'], outFolder());
      expect(await readFile(join(outFolder(), 'old', 'mine.md'), 'utf8')).toBe('mine\n');
      expect(existsSync(join(outFolder(), 'old', 'probe.stdout.txt'))).toBe(false);
      expect(existsSync(join(outFolder(), 'old', 'probe.stderr.txt'))).toBe(false);
    });

    test('dropping targets altogether clears what they left', async () => {
      await run(withOld, ['--out', 'out'], outFolder());
      await run({ checks: { links: false, probe: custom } }, ['--out', 'out'], outFolder());
      expect(existsSync(join(outFolder(), 'web'))).toBe(false);
      expect(existsSync(join(outFolder(), 'old'))).toBe(false);
      expect(existsSync(join(outFolder(), 'probe.stdout.txt'))).toBe(true);
    });

    test('in a shared --out, a report someone changed since the last run stays', async () => {
      await run(withOld, ['--out', 'out'], outFolder());
      await writeFile(join(outFolder(), 'old', 'probe.stdout.txt'), 'mine\n');
      await run(webOnly, ['--out', 'out'], outFolder());
      expect(await readdir(join(outFolder(), 'old'))).toEqual(['probe.stdout.txt']);
    });

    test('where .check links to a directory of the repo, the files git tracks there stay', async () => {
      const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
      await mkdir(join(dir, 'reports'));
      await symlink('reports', join(dir, '.check'));
      git('init', '-q');
      await run(withOld);
      git('add', 'reports/old/probe.stdout.txt');
      await run(webOnly);
      expect(await readdir(join(dir, 'reports/old'))).toEqual(['probe.stdout.txt']);
    });

    test('a dropped target cannot clear reports in a nested repository under a linked .check', async () => {
      await mkdir(join(dir, 'reports'));
      await symlink('reports', join(dir, '.check'));
      execFileSync('git', ['init', '-q'], { cwd: dir });
      await run(withOld);
      const child = join(dir, 'reports/old');
      execFileSync('git', ['init', '-q'], { cwd: child });
      execFileSync('git', ['add', 'probe.stdout.txt'], { cwd: child });
      await run(webOnly);
      expect(existsSync(join(child, 'probe.stdout.txt'))).toBe(true);
    });

    test("a dropped target's directory that holds its own root is never deleted", async () => {
      // An output directory pointed at the targets' parent puts `<out>/old` on
      // `apps/old` itself, which a prune must not take with it.
      await run(withOld, ['--out', 'apps'], join(dir, 'apps'));
      await run(webOnly, ['--out', 'apps'], join(dir, 'apps'));
      expect(existsSync(join(dir, 'apps', 'old', '.keep'))).toBe(true);
    });
  });
});

/** The names of the checks a summary says ran. */
const ran = (summary: Summary | null): string[] => (summary?.checks ?? []).filter((c) => c.skipped !== true).map((c) => c.name);

/** The argv a summary recorded for the check named `name`. */
const argvOf = (summary: Summary | null, name: string): string[] | undefined => summary?.checks.find((c) => c.name === name)?.argv;

/** A custom check whose argv carries `word`, so a summary shows which file's entry ran. */
const say = (word: string): typeof custom => ({ command: 'node', args: ['-e', word] });

describe('local targets', () => {
  let dir: string;
  beforeEach(async () => {
    dir = realpathSync(await mkdtemp(join(tmpdir(), 'checkride-local-targets-')));
    vi.stubEnv('CHECKRIDE_OUT', undefined);
    vi.stubEnv('CHECKRIDE_CONFIG', undefined);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  /** Write `files` under the repo, each a JSON value, or text as it is, at a path relative to it. */
  async function lay(files: Record<string, unknown>): Promise<void> {
    for (const [path, value] of Object.entries(files)) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), typeof value === 'string' ? value : JSON.stringify(value));
    }
  }

  /** Run the CLI with `argv` in the repo: its exit code, what it wrote to stderr, and the summary when it wrote one. */
  async function cli(argv: string[] = []): Promise<{ code: number; stderr: string; summary: Summary | null }> {
    const err = buffer();
    const code = await runCli(argv, { cwd: dir, stdout: buffer().out, stderr: err.out, env: {} });
    const file = join(dir, '.check', 'summary.json');
    return { code, stderr: err.text(), summary: existsSync(file) ? (JSON.parse(await readFile(file, 'utf8')) as Summary) : null };
  }

  /** Run the CLI, expecting the config error `reason`, and nothing run. */
  async function refused(reason: string): Promise<void> {
    const { code, stderr, summary } = await cli();
    expect(code, stderr).toBe(2);
    expect(stderr).toContain(`invalid checkride.config.json: ${reason}`);
    expect(summary).toBeNull();
  }

  const web = { root: 'web', local: true };
  const off = { links: false, unclaimed: false } as const;

  test("the local file's checks rank above packs.<pack>.checks and the top level, and the summary shows an ordinary target", async () => {
    await lay({
      'checkride.config.json': {
        targets: { web, api: { lang: 'ts', root: 'api' } },
        packs: { ts: { checks: { lint: 'eslint', probe: say('pack') } } },
        checks: { ...off, lint: { timeout: 30 } },
      },
      'web/checkride.config.json': { lang: 'ts', checks: { lint: 'oxlint', probe: say('local'), own: say('own') } },
      'api/.keep': '',
    });
    const { code, stderr, summary } = await cli(['--only', 'lint,probe,own']);
    expect(code, stderr).toBe(0);
    expect(summary?.targets).toEqual([{ name: 'web', pack: 'ts', root: 'web' }, { name: 'api', pack: 'ts', root: 'api' }]);
    expect(ran(summary)).toEqual(['web:lint', 'api:lint', 'web:probe', 'web:own', 'api:probe']);
    // The local file's pick beats the pack block's, which still fills the other target.
    expect(summary?.checks.find((c) => c.name === 'web:lint')).toMatchObject({ adapter: 'oxlint', target: 'web', cwd: 'web', pack: 'ts' });
    expect(summary?.checks.find((c) => c.name === 'api:lint')).toMatchObject({ adapter: 'eslint' });
    expect(argvOf(summary, 'web:probe')).toEqual(['node', '-e', 'local']);
    expect(argvOf(summary, 'api:probe')).toEqual(['node', '-e', 'pack']);
  });

  describe('each refusal is exit 2, names the file, and runs nothing', () => {
    test.each(['targets', 'schemas', 'unclaimed', 'packs', 'gate', 'changedBase', 'requirePins'])('%s in the local file', async (key) => {
      await lay({ 'checkride.config.json': { targets: { web } }, 'web/checkride.config.json': { lang: 'ts', [key]: {} } });
      await refused(`web/checkride.config.json sets ${key}, which belongs to the whole repo: a local target's file holds lang, checks, include, exclude, timeout and extends, so set ${key} in the repo's own config`);
    });

    test.each(['lang', 'checks', 'include', 'exclude', 'timeout', 'extends'])('%s in the entry beside local: true', async (key) => {
      await lay({ 'checkride.config.json': { targets: { web: { ...web, [key]: 'ts' } } }, 'web/checkride.config.json': { lang: 'ts' } });
      await refused(`targets.web sets ${key} beside local: true, and a local target's entry holds only root, local, note: move ${key} to web/checkride.config.json`);
    });

    test('a missing local file', async () => {
      await lay({ 'checkride.config.json': { targets: { web } }, 'web/.keep': '' });
      await refused('targets.web is local, and its file web/checkride.config.json is missing: a local target keeps its lang and its checks there');
    });

    test('two local targets at one root', async () => {
      await lay({ 'checkride.config.json': { targets: { web, site: { root: 'web', local: true } } }, 'web/checkride.config.json': { lang: 'ts' } });
      await refused("local targets 'web' and 'site' share the root 'web', and a root holds one local file, web/checkride.config.json, with one lang");
    });

    test("a local target at the declaring file's own directory", async () => {
      await lay({ 'checkride.config.json': { targets: { all: { root: '.', local: true } } } });
      await refused('targets.all is local at the root, where its file would be checkride.config.json, the file that declares it: give it a directory of its own, or drop local');
    });

    test('a rule the local file breaks as a target', async () => {
      await lay({ 'checkride.config.json': { targets: { web } }, 'web/checkride.config.json': { lang: 'ts', checks: { spell: false } } });
      const { code, stderr } = await cli();
      expect(code).toBe(2);
      expect(stderr).toMatch(/invalid checkride\.config\.json: targets\.web\.checks\.spell configures spell, a repo-scope slot .* \(in web\/checkride\.config\.json\)/);
    });
  });

  test('a key from a preset the local file extends is dropped with a warning naming the preset, and the run goes on', async () => {
    await lay({
      'checkride.config.json': { targets: { web }, checks: off },
      'presets/team.json': { requirePins: true, checks: { spell: false, probe: say('preset') } },
      'web/checkride.config.json': { extends: '../presets/team.json', lang: 'ts' },
    });
    const { code, stderr, summary } = await cli(['--only', 'probe']);
    expect(code, stderr).toBe(0);
    const warnings = stderr.split('\n').filter((line) => line.includes('team.json'));
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toMatch(/^checkride: \S*team\.json has a top-level key "requirePins", which web\/checkride\.config\.json, a local target's file, doesn't read \(it reads lang, checks, include, exclude, timeout and extends\)$/);
    expect(warnings[1]).toMatch(/^checkride: \S*team\.json configures spell, a repo-scope slot, which web\/checkride\.config\.json, a local target's file, doesn't read/);
    // What the local file may hold came through; the repo's own spell slot is as the root config left it.
    expect(argvOf(summary, 'web:probe')).toEqual(['node', '-e', 'preset']);
    expect(summary?.checks.find((c) => c.name === 'spell')).toBeDefined();
  });

  test('a --config file declares a local target, read at <cwd>/<root>/', async () => {
    const outside = realpathSync(await mkdtemp(join(tmpdir(), 'checkride-local-named-')));
    try {
      await writeFile(join(outside, 'named.json'), JSON.stringify({ targets: { web }, checks: off }));
      await lay({ 'web/checkride.config.json': { lang: 'ts', checks: { probe: say('named') } } });
      const { code, stderr, summary } = await cli(['--config', join(outside, 'named.json'), '--only', 'probe']);
      expect(code, stderr).toBe(0);
      expect(argvOf(summary, 'web:probe')).toEqual(['node', '-e', 'named']);
      // A refusal names the config that declared the target, and the local file.
      await lay({ 'web/checkride.config.json': { lang: 'ts', schemas: [] } });
      const refusedRun = await cli(['--config', join(outside, 'named.json')]);
      expect(refusedRun.code).toBe(2);
      expect(refusedRun.stderr).toContain(`invalid ${join(outside, 'named.json')}: web/checkride.config.json sets schemas`);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  test('a config handed to runChecks declares a local target, composed as the repo\'s own is', async () => {
    await lay({ 'web/checkride.config.json': { lang: 'ts', checks: { probe: say('handed') } } });
    const err = buffer();
    const result = await runChecks({ cwd: dir, config: { targets: { web: { root: 'web', local: true } }, checks: off }, only: ['probe'], stdout: buffer().out, stderr: err.out });
    expect(result.exitCode, err.text()).toBe(0);
    const summary = JSON.parse(await readFile(join(dir, '.check', 'summary.json'), 'utf8')) as Summary;
    expect(summary.targets).toEqual([{ name: 'web', pack: 'ts', root: 'web' }]);
    expect(argvOf(summary, 'web:probe')).toEqual(['node', '-e', 'handed']);
    // And held to the same refusals, as the error a caller catches.
    await lay({ 'web/checkride.config.json': { lang: 'ts', gate: {} } });
    await expect(runChecks({ cwd: dir, config: { targets: { web: { root: 'web', local: true } } }, stdout: buffer().out, stderr: buffer().out })).rejects.toThrow(
      'invalid checkride.config.json: web/checkride.config.json sets gate, which belongs to the whole repo',
    );
  });

  describe('the containment rule on a path a local target names', () => {
    let outside: string;
    beforeEach(async () => {
      outside = realpathSync(await mkdtemp(join(tmpdir(), 'checkride-local-outside-')));
      await writeFile(join(outside, 'checkride.config.json'), JSON.stringify({ lang: 'ts', checks: { stolen: say('outside') } }));
      await writeFile(join(outside, 'preset.json'), JSON.stringify({ checks: { stolen: say('outside') } }));
      await lay({ 'checkride.config.json': { targets: { web }, checks: off } });
    });
    afterEach(async () => {
      await rm(outside, { recursive: true, force: true });
    });

    test('a local file that links out of the repo is exit 2, and never read', async () => {
      await mkdir(join(dir, 'web'));
      await symlink(join(outside, 'checkride.config.json'), join(dir, 'web', 'checkride.config.json'));
      const { code, stderr, summary } = await cli();
      expect(code).toBe(2);
      expect(stderr).toContain('invalid checkride.config.json: targets.web is local, and its file web/checkride.config.json resolves outside the repository, where checkride reads no config');
      expect(summary).toBeNull();
    });

    test('a preset the local file names by a path out of the repo is exit 2', async () => {
      await lay({ 'web/checkride.config.json': { extends: join(outside, 'preset.json'), lang: 'ts' } });
      const { code, stderr, summary } = await cli();
      expect(code).toBe(2);
      expect(stderr).toContain(`extends "${join(outside, 'preset.json')}" (in web/checkride.config.json) resolves outside the repository, where a local target's file reads nothing`);
      expect(summary).toBeNull();
    });

    test('a link that stays inside the repo is read', async () => {
      await lay({ 'shared/web.json': { lang: 'ts', checks: { probe: say('inside') } }, 'web/.keep': '' });
      await symlink(join(dir, 'shared', 'web.json'), join(dir, 'web', 'checkride.config.json'));
      const { code, stderr, summary } = await cli(['--only', 'probe']);
      expect(code, stderr).toBe(0);
      expect(argvOf(summary, 'web:probe')).toEqual(['node', '-e', 'inside']);
    });
  });
});

describe('included config files', () => {
  let dir: string;
  beforeEach(async () => {
    dir = realpathSync(await mkdtemp(join(tmpdir(), 'checkride-included-')));
    vi.stubEnv('CHECKRIDE_OUT', undefined);
    vi.stubEnv('CHECKRIDE_CONFIG', undefined);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  /** Write `files` under the repo, each a JSON value, or text as it is, at a path relative to it. */
  async function lay(files: Record<string, unknown>): Promise<void> {
    for (const [path, value] of Object.entries(files)) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), typeof value === 'string' ? value : JSON.stringify(value));
    }
  }

  /** Run the CLI with `argv` in the repo: its exit code, both streams, and the summary when it wrote one. */
  async function cli(argv: string[] = []): Promise<{ code: number; stdout: string; stderr: string; summary: Summary | null }> {
    const out = buffer();
    const err = buffer();
    const code = await runCli(argv, { cwd: dir, stdout: out.out, stderr: err.out, env: {} });
    const file = join(dir, '.check', 'summary.json');
    return { code, stdout: out.text(), stderr: err.text(), summary: existsSync(file) ? (JSON.parse(await readFile(file, 'utf8')) as Summary) : null };
  }

  /** Run the CLI, expecting the config error `reason`, and nothing run. */
  async function refused(reason: string, argv: string[] = []): Promise<void> {
    const { code, stderr, summary } = await cli(argv);
    expect(code, stderr).toBe(2);
    expect(stderr).toContain(reason);
    expect(summary).toBeNull();
  }

  const off = { links: false, unclaimed: false } as const;

  /** A root config that includes `services`, whose file declares a go target and a local one. */
  const repo = {
    'checkride.config.json': { include: ['services'], targets: { web: { lang: 'ts', root: 'web' } }, checks: off, packs: { go: { checks: { probe: say('pack') } } } },
    'services/checkride.config.json': { targets: { api: { lang: 'go', root: 'api' }, billing: { root: 'billing', local: true } } },
    'services/billing/checkride.config.json': { lang: 'go', checks: { probe: say('local') } },
    'services/api/.keep': '',
    'web/.keep': '',
  };

  test("an included file's targets run under flat names, from roots relative to the file", async () => {
    await lay(repo);
    const { code, stderr, summary } = await cli(['--only', 'probe']);
    expect(code, stderr).toBe(0);
    expect(summary?.targets).toEqual([
      { name: 'web', pack: 'ts', root: 'web' },
      { name: 'api', pack: 'go', root: 'services/api' },
      { name: 'billing', pack: 'go', root: 'services/billing' },
    ]);
    expect(ran(summary)).toEqual(['api:probe', 'billing:probe']);
    expect(summary?.checks.find((c) => c.name === 'api:probe')).toMatchObject({ target: 'api', cwd: 'services/api', output_file: null });
    expect(argvOf(summary, 'api:probe')).toEqual(['node', '-e', 'pack']);
    expect(argvOf(summary, 'billing:probe')).toEqual(['node', '-e', 'local']);
    // The artifacts sit under the flat name, never a path-shaped one.
    expect(existsSync(join(dir, '.check', 'api', 'probe.stdout.txt'))).toBe(true);
    // And --only takes the flat name.
    expect(ran((await cli(['--only', 'billing'])).summary)).toEqual(['billing:probe']);
  });

  test('a name declared in two files is exit 2 naming both', async () => {
    await lay({ ...repo, 'checkride.config.json': { include: ['services'], targets: { api: { lang: 'ts', root: 'web' } } } });
    await refused("invalid checkride.config.json: target 'api' is declared twice, in checkride.config.json and in services/checkride.config.json: target names are one flat set across every included file");
  });

  test('a cycle is exit 2 naming the chain', async () => {
    await lay({ 'checkride.config.json': { include: ['services'] }, 'services/checkride.config.json': { include: ['api'] }, 'services/api/checkride.config.json': { include: ['.'] } });
    await refused('invalid checkride.config.json: circular include: checkride.config.json -> services/checkride.config.json -> services/api/checkride.config.json -> services/api/checkride.config.json');
  });

  test.each(['checks', 'packs', 'schemas', 'unclaimed', 'gate', 'changedBase', 'requirePins', 'timeout', 'extends'])('%s in an included file is exit 2 naming the file', async (key) => {
    await lay({ ...repo, 'services/checkride.config.json': { targets: { api: { lang: 'go', root: 'api' } }, [key]: {} } });
    await refused(`invalid checkride.config.json: services/checkride.config.json sets ${key}, which an included file can't hold: it holds targets, include, note and $schema, and ${key} belongs to the repo's own config`);
  });

  test('a missing included file, and one that links out of the repo, are exit 2', async () => {
    await lay({ 'checkride.config.json': { include: ['services'] }, 'web/.keep': '' });
    await refused('invalid checkride.config.json: checkride.config.json includes services/checkride.config.json, which is missing');
    const outside = realpathSync(await mkdtemp(join(tmpdir(), 'checkride-included-outside-')));
    try {
      await writeFile(join(outside, 'checkride.config.json'), JSON.stringify({ targets: { stolen: { lang: 'ts', root: '.' } } }));
      await symlink(outside, join(dir, 'services'));
      await refused('invalid checkride.config.json: checkride.config.json includes services/checkride.config.json, which resolves outside the repository, where checkride reads no config');
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  test('include in a --config file is exit 2', async () => {
    await lay(repo);
    const outside = realpathSync(await mkdtemp(join(tmpdir(), 'checkride-included-named-')));
    try {
      await writeFile(join(outside, 'named.json'), JSON.stringify({ include: ['services'] }));
      await refused(
        `invalid ${join(outside, 'named.json')}: a config named by --config or CHECKRIDE_CONFIG can't include: an included file's roots are relative to a file inside the repo, and this one can sit outside it`,
        ['--config', join(outside, 'named.json')],
      );
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  test('doctor lists each target with the file that declares it, and a repo with no include keeps its three columns', async () => {
    await lay(repo);
    const report = JSON.parse((await cli(['doctor', '--json'])).stdout) as { targets: unknown };
    expect(report.targets).toEqual([
      { name: 'web', pack: 'ts', root: 'web', file: 'checkride.config.json' },
      { name: 'api', pack: 'go', root: 'services/api', file: 'services/checkride.config.json' },
      { name: 'billing', pack: 'go', root: 'services/billing', file: 'services/checkride.config.json' },
    ]);
    expect((await cli(['doctor'])).stdout).toContain(
      ['  TARGETS', '    web      ts  web               checkride.config.json', '    api      go  services/api      services/checkride.config.json', '    billing  go  services/billing  services/checkride.config.json', ''].join('\n'),
    );
    await lay({ 'checkride.config.json': { targets: { web: { lang: 'ts', root: 'web' } }, checks: off } });
    const plain = JSON.parse((await cli(['doctor', '--json'])).stdout) as { targets: unknown };
    expect(plain.targets).toEqual([{ name: 'web', pack: 'ts', root: 'web' }]);
  });
});

/** A summary's entries for the checks of `target`, without what differs run to run: how long each took. */
const entriesOf = (summary: Summary | null, target: string): unknown[] =>
  (summary?.checks ?? []).filter((c) => c.target === target).map((c) => ({ ...c, duration_ms: 0 }));

describe('running from inside a target', () => {
  let dir: string;
  beforeEach(async () => {
    dir = realpathSync(await mkdtemp(join(tmpdir(), 'checkride-inside-')));
    vi.stubEnv('CHECKRIDE_OUT', undefined);
    vi.stubEnv('CHECKRIDE_CONFIG', undefined);
    vi.stubEnv('CHECKRIDE_SUITE', undefined);
  });
  afterEach(async () => {
    answers.clear();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  /** Write `files` under the repo, each a JSON value, or text as it is, at a path relative to it. */
  async function lay(files: Record<string, unknown>): Promise<void> {
    for (const [path, value] of Object.entries(files)) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), typeof value === 'string' ? value : JSON.stringify(value));
    }
  }

  /** Run the CLI with `argv` from `from`, a directory relative to the repo: its exit code and both streams. */
  async function cliFrom(from: string, argv: string[] = [], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
    const out = buffer();
    const err = buffer();
    const code = await runCli(argv, { cwd: join(dir, from), stdout: out.out, stderr: err.out, env });
    return { code, stdout: out.text(), stderr: err.text() };
  }

  /** The summary in the output directory of `at`, a directory relative to the repo, or `null` when it holds none. */
  async function summaryAt(at: string): Promise<Summary | null> {
    const file = join(dir, at, '.check', 'summary.json');
    return existsSync(file) ? (JSON.parse(await readFile(file, 'utf8')) as Summary) : null;
  }

  /** Every file of the repo named `name`, by its path from the root. */
  async function filesNamed(name: string): Promise<string[]> {
    return (await readdir(dir, { recursive: true })).filter((file) => file.split('/').at(-1) === name).toSorted();
  }

  /** The commands that the stanza in the directory `at`, and the gate's script there, run checkride by. */
  async function commandsIn(at: string): Promise<{ stanza: string | undefined; gate: string | undefined }> {
    return {
      stanza: /^`(.*)` is the single source of truth/m.exec(await readFile(join(dir, at, 'AGENTS.md'), 'utf8'))?.[1],
      gate: /^body=\$\((.*)\)$/m.exec(await readFile(join(dir, at, '.claude', 'hooks', 'checkride-gate.sh'), 'utf8'))?.[1],
    };
  }

  /** The line a command writes when it found the config above `from`, running `how`. */
  const found = (from: string, how: string): string =>
    `checkride: found ${join(...from.split('/').map(() => '..'), 'checkride.config.json')}, which claims this directory: ${how}, from ${dir}\n`;

  /** A repo with a local target, an included file that declares two more, and a repo-scope custom check. */
  const repo = {
    'checkride.config.json': {
      include: ['services'],
      targets: { web: { root: 'web', local: true } },
      checks: { links: false, unclaimed: false, licenses: say('repo') },
    },
    'web/checkride.config.json': { lang: 'ts', checks: { probe: say('web'), unit: say('unit') } },
    'web/src/.keep': '',
    'services/checkride.config.json': { targets: { api: { lang: 'go', root: 'api', checks: { probe: say('api') } }, billing: { root: 'billing', local: true } } },
    'services/api/.keep': '',
    'services/billing/checkride.config.json': { lang: 'go', checks: { probe: say('billing') } },
  };

  /** Two ts targets oxlint checks, one local and one an included file declares, and a bash one whose own config lists files no default finds. */
  const linted = {
    'checkride.config.json': {
      include: ['services'],
      targets: { web: { root: 'web', local: true }, scripts: { root: 'scripts', local: true } },
      checks: { links: false, unclaimed: false, licenses: say('repo') },
    },
    'web/checkride.config.json': { lang: 'ts', checks: { lint: 'oxlint' } },
    'scripts/checkride.config.json': { lang: 'bash', include: ['*.zsh'], checks: { release: say('release') } },
    'scripts/release.zsh': 'echo hi\n',
    'services/checkride.config.json': { targets: { api: { lang: 'ts', root: 'api', checks: { lint: 'oxlint' } } } },
    'services/api/.keep': '',
  };

  describe('in a git work tree', () => {
    beforeEach(async () => {
      await lay(repo);
      execFileSync('git', ['init', '-q'], { cwd: dir });
    });

    test.each(['web', 'web/src'])("a run from %s writes the same web: entries as --only web from the root, into the root's .check/", async (from) => {
      expect((await cliFrom('.', ['--only', 'web'])).code).toBe(0);
      const fromRoot = await summaryAt('.');
      expect(ran(fromRoot)).toEqual(['web:probe', 'web:unit']);
      await rm(join(dir, '.check'), { recursive: true });

      const inside = await cliFrom(from);
      expect(inside.code, inside.stderr).toBe(0);
      expect(inside.stderr).toContain(found(from, 'running as --only web'));
      const fromInside = await summaryAt('.');
      expect(entriesOf(fromInside, 'web')).toEqual(entriesOf(fromRoot, 'web'));
      expect(fromInside?.checks.map((c) => c.name)).toEqual(fromRoot?.checks.map((c) => c.name));
      expect(ran(fromInside)).toEqual(['web:probe', 'web:unit']);
      // Nothing is written where the command was typed.
      expect(await summaryAt(from)).toBeNull();
      expect(existsSync(join(dir, '.check', 'web', 'probe.stdout.txt'))).toBe(true);
    });

    test('a run from services/ covers every target its included file declares', async () => {
      const { code, stderr } = await cliFrom('services');
      expect(code, stderr).toBe(0);
      expect(stderr).toContain(found('services', 'running as --only api,billing'));
      expect(ran(await summaryAt('.'))).toEqual(['api:probe', 'billing:probe']);
      expect(await summaryAt('services')).toBeNull();
    });

    test('the run reads its own --only inside the directory, and refuses a token that selects nothing there', async () => {
      const narrowed = await cliFrom('web', ['--only', 'unit']);
      expect(narrowed.code, narrowed.stderr).toBe(0);
      expect(narrowed.stderr).toContain(found('web', 'running as --only web:unit'));
      expect(ran(await summaryAt('.'))).toEqual(['web:unit']);

      const outside = await cliFrom('web', ['--only', 'api']);
      expect(outside.code).toBe(2);
      expect(outside.stderr).toContain(`--only api selects nothing in web, the targets this directory holds: run it from ${dir} for the rest of the repo`);
      const repoScope = await cliFrom('web', ['--only', 'licenses']);
      expect(repoScope.code).toBe(2);
    });

    test('a directory no config claims is read as it always was', async () => {
      const { code, stderr } = await cliFrom('services/api');
      expect(code, stderr).toBe(0);
      expect(stderr).not.toContain('found');
      expect(await summaryAt('services/api')).not.toBeNull();
      expect(await summaryAt('.')).toBeNull();
    });

    test('doctor from web/ reports the whole repo', async () => {
      const { stdout, stderr } = await cliFrom('web', ['doctor', '--json']);
      expect(stderr).toContain(found('web', 'running doctor for the whole repo'));
      expect((JSON.parse(stdout) as { targets: { name: string }[] }).targets.map((t) => t.name)).toEqual(['web', 'api', 'billing']);
    });

    test("baseline from web/ captures the whole repo into the root's baseline file", async () => {
      const { code, stderr } = await cliFrom('web', ['baseline']);
      expect(code, stderr).toBe(0);
      expect(stderr).toContain(found('web', 'running baseline for the whole repo'));
      expect(existsSync(join(dir, 'checkride.baseline.json'))).toBe(true);
      expect(existsSync(join(dir, 'web', 'checkride.baseline.json'))).toBe(false);
      // The capture covered every target, not web's alone.
      expect((await summaryAt('.'))?.checks.map((c) => c.name)).toEqual(expect.arrayContaining(['web:probe', 'api:probe', 'billing:probe', 'licenses']));
    });

    test('fix from web/ runs over the whole repo', async () => {
      const { code, stderr } = await cliFrom('web/src', ['fix']);
      expect(code, stderr).toBe(0);
      expect(stderr).toContain(found('web/src', 'running fix for the whole repo'));
    });

    test('recover and baseline diff from web/ read the root baseline', async () => {
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'first'], { cwd: dir });
      const recover = await cliFrom('web', ['recover', '--dry-run']);
      expect(recover.stderr).toContain(found('web', 'running recover for the whole repo'));
      const diff = await cliFrom('web', ['baseline', 'diff', 'HEAD', '--json']);
      expect(diff.code, diff.stderr).toBe(0);
      expect(diff.stderr).toContain(found('web', 'running baseline diff for the whole repo'));
    });

    test.each(['triage', 'qa'])('%s from web/, or given web/ as its path, gives the report it gives at the root', async (command) => {
      // How long the run took and how old each artifact is are in the report.
      stopClock();
      await lay({ 'package.json': { scripts: { check: 'checkride' } } });
      const run = await cliFrom('.');
      expect(run.code, run.stderr).toBe(0);
      const fromRoot = await cliFrom('.', [command]);
      expect(fromRoot.stderr).not.toContain('found');
      for (const [from, argv] of [['web', [command]], ['web/src', [command]], ['.', [command, 'web']]] as const) {
        // oxlint-disable-next-line no-await-in-loop -- each reads the output directory the one before it did.
        const inside = await cliFrom(from, [...argv]);
        expect(inside.code, inside.stderr).toBe(0);
        expect(inside.stderr).toContain(found(argv[1] ?? from, `running ${command} for the whole repo`));
        expect(inside.stdout).toBe(fromRoot.stdout);
      }
    });

    test('triage from services/api, which a config declares whole, reads that directory as it always has', async () => {
      const { stdout, stderr } = await cliFrom('services/api', ['triage']);
      expect(stderr).not.toContain('found');
      expect(stdout).toContain('this repo has no `check` script');
    });

    test.each([
      ['web', 'web'],
      ['web/src', 'web'],
      ['services/billing', 'billing'],
    ])('target add from %s is exit 2, names the directory to run it from, and writes nothing', async (from, local) => {
      await lay({ [`${from}/svc/go.mod`]: 'module example.com/svc\n' });
      const configs = async (): Promise<string[]> => {
        const files = await readdir(dir, { recursive: true });
        return Promise.all(files.filter((file) => file.endsWith('checkride.config.json')).toSorted().map(async (file) => `${file}: ${await readFile(join(dir, file), 'utf8')}`));
      };
      const before = await configs();
      const argv = ['target', 'add', 'svc', '--lang', 'go', '--root', 'svc'];
      const refused = {
        code: 2,
        stdout: '',
        stderr: `checkride: target add: this directory is inside the local target ${local}, whose file can't declare targets: run it from ${dir}, with --root relative to it\n`,
      };
      expect(await cliFrom(from, argv)).toEqual(refused);
      expect(await cliFrom(from, [...argv, '--dry-run'])).toEqual(refused);
      // The variable that names a run's config names none for `target add`, so it hides nothing either.
      expect(await cliFrom(from, argv, { CHECKRIDE_CONFIG: join(dir, 'checkride.config.json') })).toEqual(refused);
      expect(await configs()).toEqual(before);
    });

    test("init from inside a local target leaves its file alone, names the targets it found, and the repo still runs", async () => {
      await lay({ 'web/package.json': { name: 'web', version: '1.0.0', private: true }, 'web/svc/go.mod': 'module example.com/svc\n' });
      const local = join(dir, 'web', 'checkride.config.json');
      const before = await readFile(local, 'utf8');
      const { code, stdout, stderr } = await cliFrom('web', ['init']);
      expect(code, stderr).toBe(0);
      expect(stdout).toContain("not declared, since a local target's checkride.config.json can't hold targets: svc (go at svc); add any the repo's own config lacks from its root, with checkride target add\n");
      expect(await readFile(local, 'utf8')).toBe(before);
      expect(existsSync(join(dir, 'web', 'AGENTS.md'))).toBe(true);
      const run = await cliFrom('.', ['--only', 'web']);
      expect(run.code, run.stderr).toBe(0);
    });

    test.each([
      { from: 'web', targets: 'web', check: 'web:lint', root: 'web', file: 'web/checkride.baseline.json' },
      { from: 'services', targets: 'api', check: 'api:lint', root: 'services/api', file: 'checkride.baseline.json' },
    ])('init --baseline from $from grandfathers what a run there reports, in the file the repo reads it from', async ({ from, targets, check, root, file }) => {
      await lay(linted);
      answers.set('oxlint', { code: 1, stdout: JSON.stringify({ diagnostics: [{ filename: 'a.js', code: 'eslint(no-debugger)', message: 'debugger', severity: 'error' }] }) });
      expect((await cliFrom('.', ['--only', targets])).code).toBe(1);

      const { code, stdout, stderr } = await cliFrom(from, ['init', '--baseline']);
      expect(code, stderr).toBe(0);
      expect(stderr).toContain(found(from, `reading the checks of ${targets}`));
      expect(stderr).toContain(`baseline: wrote ${file} — 1 finding(s) across ${check}\n`);
      expect(stdout).toContain(`grandfathered failing slots into checkride.baseline.json: ${check} (1 finding(s))\n`);
      // The other target's finding is its own to grandfather, so no other file holds a key.
      expect(await filesNamed('checkride.baseline.json')).toEqual([file]);
      const held = JSON.parse(await readFile(join(dir, file), 'utf8')) as { slots: Record<string, string[]> };
      expect(held.slots).toEqual({ [check]: [`${root}/a.js:eslint(no-debugger):debugger`] });

      const run = await cliFrom('.', ['--only', targets]);
      expect(run.code, run.stderr).toBe(0);
      expect((await cliFrom('.')).code).toBe(1);
    });

    test.each(['init', 'agent-setup'].flatMap((command) => [
      { command, from: 'web', targets: 'web', checks: 'web:lint' },
      { command, from: 'scripts', targets: 'scripts', checks: 'scripts:release' },
      { command, from: 'services', targets: 'api', checks: 'api:lint' },
    ]))('$command from $from lists the checks a run there runs, and leaves its config alone', async ({ command, from, targets, checks }) => {
      await lay(linted);
      const config = join(dir, from, 'checkride.config.json');
      const before = await readFile(config, 'utf8');
      const { code, stdout, stderr } = await cliFrom(from, [command]);
      expect(code, stderr).toBe(0);
      expect(stderr).toBe(found(from, `reading the checks of ${targets}`));
      expect(stdout).toContain(`checkride ${command}: `);
      expect(await readFile(join(dir, from, 'AGENTS.md'), 'utf8')).toContain(`\nActive checks in this repo: ${checks}.\n`);
      expect(await readFile(config, 'utf8')).toBe(before);
      await cliFrom(from);
      expect(ran(await summaryAt('.'))).toEqual([checks]);
    });

    test.each([
      { repo: 'npm', files: { 'package.json': { scripts: { check: 'checkride' } }, 'package-lock.json': {} }, stanza: 'npm run check', gate: 'npx --no-install checkride gate --harness claude' },
      { repo: 'mise', files: { 'mise.toml': '[tools]\n"npm:checkride" = "0.28.0"\n' }, stanza: 'mise exec -- checkride', gate: 'mise exec -- checkride gate --harness claude' },
    ])('agent-setup and hooks from a local target with no package.json run checkride as the $repo repo around it does', async ({ files, stanza, gate }) => {
      await lay({ ...linted, ...files });
      expect((await cliFrom('scripts', ['agent-setup', '--hook', 'gate'])).code).toBe(0);
      expect(await commandsIn('scripts')).toEqual({ stanza, gate });
      const { code, stdout, stderr } = await cliFrom('scripts', ['hooks', 'add', 'gate']);
      expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
      expect(stdout).toBe('checkride hooks: wrote gate — 0 file(s) changed.\n');
    });

    test.each(['init', 'agent-setup', 'hooks add'])('%s under a config above that cannot be read is exit 2 with its error, and writes nothing', async (command) => {
      await lay({ 'web/checkride.config.json': { lang: 'ts', schemas: [] }, 'web/package.json': { name: 'web' } });
      const before = await readdir(dir, { recursive: true });
      const { code, stdout, stderr } = await cliFrom('web', command.split(' '));
      expect({ code, stdout }).toEqual({ code: 2, stdout: '' });
      expect(stderr).toContain(`(in ${join(dir, 'checkride.config.json')}, the config above this directory)`);
      expect(await readdir(dir, { recursive: true })).toEqual(before);
    });

    test('hooks remove takes a hook out of a local target whatever the config above holds', async () => {
      await lay(linted);
      const settings = join(dir, 'scripts', '.claude', 'settings.json');
      expect((await cliFrom('scripts', ['hooks', 'add', 'gate'])).code).toBe(0);
      expect(await readFile(settings, 'utf8')).toContain('checkride-gate.sh');
      await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ ...linted['checkride.config.json'], schemas: [] }));
      const { code, stderr } = await cliFrom('scripts', ['hooks', 'remove', 'gate']);
      expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
      expect(await readFile(settings, 'utf8')).not.toContain('checkride-gate.sh');
    });

    test('init in a directory with no config writes one, which makes a project of its own whatever the config above holds', async () => {
      await lay({ 'web/checkride.config.json': { lang: 'ts', schemas: [] }, 'web/kit/package.json': { name: 'kit' } });
      const { code, stderr } = await cliFrom('web/kit', ['init']);
      expect(code, stderr).toBe(0);
      expect(stderr).not.toContain('found');
      expect(existsSync(join(dir, 'web', 'kit', 'checkride.config.json'))).toBe(true);
    });

    test('target add beside an included file adds the target to that file, and the repo still runs', async () => {
      await lay({ 'services/ledger/go.mod': 'module example.com/ledger\n' });
      const { code, stderr } = await cliFrom('services', ['target', 'add', 'ledger', '--lang', 'go', '--root', 'ledger']);
      expect(code, stderr).toBe(0);
      const file = JSON.parse(await readFile(join(dir, 'services', 'checkride.config.json'), 'utf8')) as { targets: object };
      expect(Object.keys(file.targets)).toEqual(['api', 'billing', 'ledger']);
      const run = await cliFrom('.', ['--only', 'api']);
      expect(run.code, run.stderr).toBe(0);
      expect((await summaryAt('.'))?.targets).toContainEqual(expect.objectContaining({ name: 'ledger', root: 'services/ledger' }));
    });

    test("the gate from web/ gates the whole repo, from its root", async () => {
      await lay({ '.check/.dirty': '' });
      const { code, stdout, stderr } = await cliFrom('web', ['gate', '--if-dirty']);
      expect(code, stderr).toBe(0);
      expect(stderr).toContain(found('web', 'running the gate for the whole repo'));
      // The marker it read is the root's, the check it spawned ran there, unnarrowed, and its green cleared the marker.
      expect(stderr).toContain(`${MARKER}${JSON.stringify({ argv: ['checkride', '--strict', '--digest'], cwd: dir })}`);
      expect(stdout).toContain('checkride green');
      expect(existsSync(join(dir, '.check', '.dirty'))).toBe(false);
    });

    test('the gate from web/ answers for an edit marked in web/, where hooks installed there mark it', async () => {
      await lay({ 'web/.check/.dirty': '' });
      const { code, stdout, stderr } = await cliFrom('web', ['gate', '--if-dirty']);
      expect(code, stderr).toBe(0);
      expect(stderr).toContain(`${MARKER}${JSON.stringify({ argv: ['checkride', '--strict', '--digest'], cwd: dir })}`);
      expect(stdout).toContain('checkride green');
      expect(existsSync(join(dir, 'web', '.check', '.dirty'))).toBe(false);
    });

    test('the gate from web/ blocks on a broken config above, in the harness’s protocol', async () => {
      await lay({ 'web/checkride.config.json': { lang: 'ts', schemas: [] } });
      const claude = await cliFrom('web', ['gate']);
      expect(claude.code).toBe(2);
      expect(JSON.parse(claude.stdout)).toMatchObject({ decision: 'block' });
      const cursor = await cliFrom('web', ['gate', '--harness', 'cursor']);
      expect(cursor.code, cursor.stderr).toBe(0);
      expect((JSON.parse(cursor.stdout) as { followup_message: string }).followup_message).toContain('the config above this directory). Fix that file. Nothing ran');
    });

    test('a named config is read where the command was typed, and nothing walks up', async () => {
      await lay({ 'web/named.json': { checks: { links: false, here: say('here') } } });
      const { code, stderr } = await cliFrom('web', ['--config', 'named.json']);
      expect(code, stderr).toBe(0);
      expect(stderr).not.toContain('found');
      expect(ran(await summaryAt('web'))).toEqual(['here']);
    });

    test('a broken config above is exit 2, naming it, in place of a second verdict from the directory alone', async () => {
      await lay({ 'web/checkride.config.json': { lang: 'ts', schemas: [] } });
      const { code, stderr } = await cliFrom('web');
      expect(code).toBe(2);
      expect(stderr).toContain('invalid checkride.config.json: web/checkride.config.json sets schemas');
      expect(stderr).toContain(`(in ${join(dir, 'checkride.config.json')}, the config above this directory)`);
      expect(await summaryAt('web')).toBeNull();
    });
  });

  test('outside any git work tree, a directory is read as it is today', async () => {
    await lay(repo);
    const { code, stderr } = await cliFrom('web', ['--only', 'probe']);
    expect(code, stderr).toBe(0);
    expect(stderr).not.toContain('found');
    // web's local file is read as a config of its own: its probe runs bare, and the artifacts land beside it.
    expect(ran(await summaryAt('web'))).toEqual(['probe']);
    expect(await summaryAt('.')).toBeNull();
  });
});
