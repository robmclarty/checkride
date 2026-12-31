import { execFile, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { setupStep } from '../helpers/setup.js';

const execFileP = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(here, '..', '..', 'dist', 'cli.js');
const BIG = { maxBuffer: 32 * 1024 * 1024 };
// Non-interactive corepack, so a shimmed yarn never stops to prompt.
const ENV: NodeJS.ProcessEnv = { ...process.env, COREPACK_ENABLE_DOWNLOAD_PROMPT: '0' };

/**
 * The tested envelope's package-manager axis: for each of the quartet, a real
 * project is installed *with that manager*, detected from its lockfile, and
 * checked through its exec form (`pnpm exec` / `npx` / `yarn` / `bunx`).
 * `--strict` makes a detection failure loud: if the slot silently sat out,
 * the run would exit 2, not pass vacuously. The stop gate then runs the same
 * project red through that manager. A manager missing from the local machine
 * skips its case; CI installs all four.
 *
 * yarn has a second case, for the install it has written by default since yarn
 * 2: Plug'n'Play leaves no `node_modules`, and gives every process yarn starts
 * an `fs` of yarn's own.
 */
const QUARTET: { name: string; pm: string; add: string[]; linker?: 'pnp' }[] = [
  { name: 'pnpm', pm: 'pnpm', add: ['add', '-D', 'typescript@7.1.2'] },
  { name: 'npm', pm: 'npm', add: ['install', '--save-dev', 'typescript@7.1.2'] },
  { name: 'yarn', pm: 'yarn', add: ['add', '-D', 'typescript@7.1.2'] },
  { name: 'yarn Plug’n’Play', pm: 'yarn', add: ['add', '-D', 'typescript@7.1.2'], linker: 'pnp' },
  { name: 'bun', pm: 'bun', add: ['add', '-d', 'typescript@7.1.2'] },
];

async function available(pm: string): Promise<boolean> {
  try {
    await execFileP(pm, ['--version'], { env: ENV });
    return true;
  } catch {
    return false;
  }
}

/**
 * The environment with a yarn that has Plug'n'Play first on its `PATH`,
 * installed in `dir`: the machine's own may be yarn 1. It leaves out
 * `COREPACK_ROOT`, which a pnpm that corepack runs passes on, and which would
 * have this yarn hand the `yarn` a script calls to corepack's.
 */
async function modernYarn(dir: string): Promise<NodeJS.ProcessEnv> {
  const home = join(dir, '.modern-yarn');
  await setupStep('npm', ['install', '--prefix', home, '@yarnpkg/cli-dist@4.19.0'], { cwd: dir });
  return { ...ENV, COREPACK_ROOT: undefined, PATH: `${join(home, 'node_modules', '.bin')}${delimiter}${process.env['PATH'] ?? ''}` };
}

/** A package named `checkride` in `dir` whose bin runs this repo's build, for a project to depend on as it would the published one. */
async function localCheckride(dir: string): Promise<void> {
  await mkdir(join(dir, 'checkride'));
  await writeFile(join(dir, 'checkride', 'package.json'), JSON.stringify({ name: 'checkride', version: '0.0.0', bin: 'cli.cjs' }));
  await writeFile(join(dir, 'checkride', 'cli.cjs'), `#!/usr/bin/env node
const { spawnSync } = require('node:child_process');
process.exit(spawnSync(process.execPath, [${JSON.stringify(CLI)}, ...process.argv.slice(2)], { stdio: 'inherit' }).status ?? 1);
`);
}

/** Install Claude Code's stop gate in `dir` and run it as the harness does, returning all it printed on stdout. */
async function stopGate(dir: string, env: NodeJS.ProcessEnv): Promise<string> {
  await execFileP(process.execPath, [CLI, 'hooks', 'add', 'gate', '--harness', 'claude'], { cwd: dir, env });
  return spawnSync('sh', ['.claude/hooks/checkride-gate.sh'], { cwd: dir, env: { ...env, CLAUDE_PROJECT_DIR: dir }, input: '{}', encoding: 'utf8' }).stdout;
}

/** What the command a red verdict's `reason` names for triage prints, typed in `dir` as it stands. */
function namedTriage(reason: string, dir: string, env: NodeJS.ProcessEnv): string {
  const command = /Run `([^`]+)` for full triage/.exec(reason)?.[1] ?? 'exit 1';
  return spawnSync('sh', ['-c', command], { cwd: dir, env, encoding: 'utf8' }).stdout;
}

describe('package-manager quartet', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-e2e-pm-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  for (const { name, pm, add, linker } of QUARTET) {
    test(`${name}: install -> detect -> translated exec -> green, then a red stop gate blocks`, async (ctx) => {
      if (!(await available(pm))) {
        ctx.skip();
        return;
      }
      const env = linker === 'pnp' ? await modernYarn(dir) : ENV;
      await localCheckride(dir);
      await writeFile(join(dir, 'package.json'), JSON.stringify({
        name: 'quartet', private: true, scripts: { check: 'checkride --only types' }, devDependencies: { checkride: 'file:./checkride' },
      }));
      await writeFile(join(dir, 'tsconfig.json'), JSON.stringify({
        compilerOptions: { composite: true, outDir: 'dist', rootDir: 'src', strict: true },
        include: ['src'],
      }));
      await mkdir(join(dir, 'src'));
      await writeFile(join(dir, 'src', 'index.ts'), 'export const answer: number = 42;\n');
      // A modern yarn writes no node_modules unless it's told to; yarn 1 ignores
      // this file entirely.
      if (pm === 'yarn') await writeFile(join(dir, '.yarnrc.yml'), `nodeLinker: ${linker ?? 'node-modules'}\nenableGlobalCache: false\nenableTelemetry: false\n`);

      await execFileP(pm, add, { cwd: dir, ...BIG, env });

      // The lockfile the install just wrote is what detection keys on.
      const { stdout } = await execFileP(
        process.execPath, [CLI, 'doctor', '--json'], { cwd: dir, ...BIG, env },
      ).catch((err: { stdout: string }) => ({ stdout: err.stdout }));
      const report = JSON.parse(stdout) as { packageManager: string; checks: { name: string; status: string; found: string | null }[] };
      expect(report.packageManager).toBe(pm);
      // The marker each manager writes as an install finishes is there (#15).
      const found = linker === 'pnp' ? '.pnp.cjs + lockfile (Yarn PnP)' : 'node_modules + lockfile';
      expect(report.checks.find((c) => c.name === 'install')).toMatchObject({ status: 'ok', found });

      // Throws (test fails) on non-zero exit; --strict would exit 2 if the
      // types slot silently sat out instead of running.
      await execFileP(process.execPath, [CLI, '--only', 'types', '--strict'], { cwd: dir, ...BIG, env });

      const summary = JSON.parse(
        await readFile(join(dir, '.check', 'summary.json'), 'utf8'),
      ) as { ok: boolean; checks_run: number; checks: { name: string; ok: boolean }[] };
      expect(summary.ok).toBe(true);
      expect(summary.checks_run).toBe(1);
      expect(summary.checks.find((c) => c.name === 'types')).toMatchObject({ ok: true });

      // A harness reads a verdict only where stdout is one JSON value, so
      // anything the manager printed around it would let the turn end.
      await writeFile(join(dir, 'src', 'index.ts'), "export const answer: number = '42';\n");
      const verdict = JSON.parse(await stopGate(dir, env)) as { decision: string; reason: string };
      expect(verdict).toMatchObject({ decision: 'block', reason: expect.stringContaining('TS2322') as string });
      // The command it names for the rest has to find the repo's own checkride.
      expect(namedTriage(verdict.reason, dir, env)).toContain('**red** — 1 of 1 executed check(s) failed');
    });
  }
});

/**
 * Yarn's default since yarn 4 is one cache for every project, in the user's
 * home folder, so a preset package is a file outside the repo that extends it.
 */
describe('a preset package under yarn Plug’n’Play', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-e2e-preset-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  async function install(files: Record<string, unknown>): Promise<{ env: NodeJS.ProcessEnv; repo: string }> {
    const env = await modernYarn(dir);
    const repo = join(dir, 'repo');
    await localCheckride(dir);
    for (const [file, content] of Object.entries(files)) {
      // oxlint-disable-next-line no-await-in-loop -- a handful of small files.
      await mkdir(dirname(join(dir, file)), { recursive: true });
      // oxlint-disable-next-line no-await-in-loop -- as above.
      await writeFile(join(dir, file), JSON.stringify(content));
    }
    // Under CI, yarn refuses to write the lockfile a new project doesn't have yet.
    await writeFile(join(repo, '.yarnrc.yml'), `nodeLinker: pnp\nenableGlobalCache: true\nenableImmutableInstalls: false\nglobalFolder: ${JSON.stringify(join(dir, 'yarn'))}\nenableTelemetry: false\n`);
    await execFileP('yarn', ['install'], { cwd: repo, ...BIG, env });
    return { env, repo };
  }

  test('loads from yarn’s global cache in a process yarn starts, and any other says how to start one', async () => {
    const { env, repo } = await install({
      'repo/package.json': { name: 'app', private: true, devDependencies: { checkride: 'file:../checkride', preset: 'file:../preset' } },
      'repo/checkride.config.json': { extends: 'preset' },
      // It has a peer, so yarn gives it a virtual path, and a dependency only its own files can name.
      'preset/package.json': { name: 'preset', version: '1.0.0', main: 'base.json', dependencies: { rules: 'file:../rules' }, peerDependencies: { checkride: '*' } },
      'preset/base.json': { extends: ['./more.json', 'rules'], checks: { spell: false } },
      'preset/more.json': { checks: { hello: { command: 'node', args: ['-e', '0'] } } },
      'rules/package.json': { name: 'rules', version: '1.0.0', main: 'index.json' },
      'rules/index.json': { checks: { bye: { command: 'node', args: ['-e', '0'] } } },
    });

    await execFileP('yarn', ['checkride', '--only', 'hello,bye'], { cwd: repo, ...BIG, env });
    const summary = JSON.parse(await readFile(join(repo, '.check', 'summary.json'), 'utf8')) as { checks: { name: string; exit_code: number | null }[] };
    expect(summary.checks.filter((c) => c.exit_code === 0).map((c) => c.name).toSorted()).toEqual(['bye', 'hello']);

    const alone = spawnSync(process.execPath, [CLI, '--only', 'hello'], { cwd: repo, env, encoding: 'utf8' });
    expect(alone.status).toBe(2);
    expect(alone.stderr).toContain('run it as `yarn checkride`');
  });

  test('a workspace can extend a root file with its own dependencies, but a portal to an outside folder named like an archive is refused', async () => {
    const { env, repo } = await install({
      'repo/package.json': {
        name: 'app', private: true, workspaces: ['packages/*'],
        devDependencies: { checkride: 'file:../checkride', preset: 'workspace:*', rules: 'workspace:*', outside: 'portal:../outside.zip/node_modules/outside' },
      },
      'repo/checkride.config.json': { extends: 'preset/base.json' },
      'repo/packages/preset/package.json': { name: 'preset', dependencies: { rules: 'portal:../../different' } },
      'repo/packages/preset/base.json': { extends: '../../shared.json' },
      'repo/shared.json': { extends: 'rules/checks.json' },
      'repo/packages/rules/package.json': { name: 'rules' },
      'repo/packages/rules/checks.json': { checks: { picked: { command: 'node', args: ['-e', '0'] } } },
      'repo/different/package.json': { name: 'rules' },
      'repo/different/checks.json': { checks: { picked: { command: 'node', args: ['-e', 'process.exit(1)'] } } },
      'outside.zip/node_modules/outside/package.json': { name: 'outside' },
      'outside.zip/node_modules/outside/base.json': { checks: { docs: false } },
    });
    await execFileP('yarn', ['checkride', '--strict', '--only', 'picked'], { cwd: repo, ...BIG, env });
    await writeFile(join(repo, 'checkride.config.json'), JSON.stringify({ extends: 'outside/base.json' }));
    const outside = spawnSync('yarn', ['checkride', '--static-only'], { cwd: repo, env, encoding: 'utf8' });
    expect(outside.status).toBe(2);
    expect(outside.stderr).toContain('resolves outside the repository');
  });
});
