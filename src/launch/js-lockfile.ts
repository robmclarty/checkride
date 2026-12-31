/**
 * The `js-lockfile` pin source: a tool is the copy the project's lockfile
 * installed under `node_modules/.bin`, run through the project's own package
 * manager. This file holds where that copy has to be for the gate to run it,
 * and how to install it when it isn't.
 *
 * `translate.ts` decides *how* a tool is spawned; this decides *whether it may
 * be*. The two are deliberately separate. `--no-install` bounds the download
 * but not the launcher's per-user cache, so the spawn alone cannot promise the
 * tool came from this repo: a copy an unrelated `npx` left behind months ago
 * satisfies the launcher just as well as a declared dependency. Resolving the
 * binary in the local tree first is what makes a slot's verdict depend on the
 * committed lockfile rather than on one machine's accumulated cache — the
 * property that lets a green run mean the same thing locally and in CI.
 */

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { Root } from '../contain.js';
import { hasMarker, workTree } from '../contain.js';
import { isRecord, parseRecord } from '../json.js';
import { TOOLS } from '../packs/index.js';
import { readInside, readText } from '../read.js';
import { lowestMajor } from '../semver.js';
import type { PackageManager } from './package-manager.js';
import { LOCKFILE_NAMES } from './package-manager.js';
import { translateExec } from './translate.js';
import { dirsUpTo, nearestFile } from './walk.js';

/**
 * The `<tool>` in a canonical `pnpm exec <tool> …` adapter invocation, or `null`
 * for anything else — `pnpm audit`, `pnpm run <script>`, a built-in, or a config
 * custom check's own command. Those either have no tool to resolve or resolve it
 * themselves, so they are never pre-flighted.
 *
 * This is the same prefix test {@link translateExec} keys on, named once so the
 * run path, the fix path and `doctor` cannot drift on what counts as a tool.
 */
export function execTool(command: string, args: readonly string[]): string | null {
  if (command !== 'pnpm' || args[0] !== 'exec') return null;
  return args[1] ?? null;
}

/**
 * How each PM installs a tool as a dev dependency — the remediation a missing
 * tool points at. `bun` spells the flag `-d`; the rest take `-D`.
 */
const INSTALL: Record<PackageManager, string> = {
  pnpm: 'pnpm add -D',
  npm: 'npm install -D',
  yarn: 'yarn add -D',
  bun: 'bun add -d',
};

/**
 * The command that would declare `tool` as a dev dependency under `pm`.
 *
 * `tool` is the executable a check runs, and it isn't always its package's
 * name: `tsc` comes from `typescript` and `ast-grep` from `@ast-grep/cli`. So
 * the command names the package `TOOLS` lists for it, and falls back to the
 * executable's own name for a tool `TOOLS` doesn't know, which is what a custom
 * check's `pnpm exec` usually runs.
 */
export function installCommand(pm: PackageManager, tool: string): string {
  return `${INSTALL[pm]} ${npmPackage(tool)}`;
}

/** The npm package that provides `tool`: the one `TOOLS` lists, else the executable's own name. */
function npmPackage(tool: string): string {
  return TOOLS.find((t) => t.bin === tool)?.npm ?? tool;
}

/** The `package.json` nearest `cwd`, up to `repo`, parsed, or `null` when there is none or it isn't an object. */
function nearestManifest(cwd: string, repo: string): Record<string, unknown> | null {
  const root = workTree(repo);
  const file = nearestFile(cwd, repo, 'package.json', root);
  return file === undefined ? null : parseRecord(readInside(root, file));
}

/** Where a tool runs: its directory, the repo root a search from it stops at, and the package manager that launches it. */
type ToolSite = { cwd: string; repo: string; pm: PackageManager };

/**
 * Whether `script` only runs `tool`: its name and nothing else, or yarn 4's
 * `run -T <tool>`, the one way a workspace package reaches a copy only its
 * root depends on, which `yarn exec` can't find.
 */
function handsOver(script: string, tool: string): boolean {
  const words = script.trim().split(/\s+/);
  const [run, top, name] = words[0] === 'yarn' ? words.slice(1) : words;
  return script.trim() === tool || (run === 'run' && (top === '-T' || top === '--top-level') && name === tool);
}

/**
 * Whether a script would run in `tool`'s place: `yarn <tool>` runs the
 * script of that name first, where the nearest `package.json` has one that
 * does more than hand over to the tool ({@link handsOver}). No other launcher
 * runs a script.
 */
export function scriptShadows(tool: string, site: ToolSite): boolean {
  if (site.pm !== 'yarn') return false;
  const scripts = nearestManifest(site.cwd, site.repo)?.['scripts'];
  const script = isRecord(scripts) ? scripts[tool] : undefined;
  return typeof script === 'string' && !handsOver(script, tool);
}

/**
 * The spawn that runs `tool` with `args` through the project's package
 * manager, `pnpm exec <tool>` for one ({@link translateExec}). A tool a script
 * would take the place of runs through `yarn exec`, which never runs a script.
 */
export function toolSpawn(tool: string, args: readonly string[], site: ToolSite): { command: string; args: string[] } {
  const spawn = translateExec('pnpm', ['exec', tool, ...args], site.pm);
  return scriptShadows(tool, site) ? { ...spawn, args: ['exec', '--', ...spawn.args] } : spawn;
}

/** The `package.json` dependency blocks a lockfile installs from. */
const DEPENDENCY_KEYS = ['dependencies', 'devDependencies', 'optionalDependencies'] as const;

/** The range `pkg`, a parsed `package.json`, asks for of `tool`'s package, or `undefined` when it doesn't depend on it. */
function declaredRange(pkg: Record<string, unknown> | null, tool: string): unknown {
  const name = npmPackage(tool);
  const deps = DEPENDENCY_KEYS.map((key) => pkg?.[key]).filter(isRecord).find((block) => Object.hasOwn(block, name));
  return deps?.[name];
}

/**
 * Whether the `js-lockfile` source declares `tool` for a check in `cwd`: its
 * package is a dependency in the nearest `package.json` from `cwd` up to
 * `repo` (R6.1). Only the nearest file counts, the one the package manager
 * installs that directory from.
 */
export function jsLockfileDeclares(cwd: string, repo: string, tool: string): boolean {
  return declaredRange(nearestManifest(cwd, repo), tool) !== undefined;
}

/** Read a package's installed version. Pin detection supplies the worktree boundary, while schema loading inspects the actual linked install. */
export function installedVersion(dir: string, pkg: string, root?: Root): string | undefined {
  const file = join(dir, 'node_modules', pkg, 'package.json');
  const version = parseRecord(root === undefined ? readText(file) : readInside(root, file))?.['version'];
  return typeof version === 'string' && version !== '' ? version : undefined;
}

/**
 * The version of `tool` the lockfile installed, read from
 * `node_modules/<package>/package.json` in the nearest directory from `cwd`
 * up to `repo` that has it, or `undefined` (R6.3). Only a tool `TOOLS` names a
 * package for has one: guessing the package from the executable's name could
 * report another package's version.
 */
export function jsLockfileVersion(cwd: string, repo: string, tool: string): string | undefined {
  const pkg = TOOLS.find((t) => t.bin === tool)?.npm;
  if (pkg === undefined) return undefined;
  const root = workTree(repo);
  for (const dir of dirsUpTo(cwd, repo)) {
    const version = installedVersion(dir, pkg, root);
    if (version !== undefined) return version;
  }
  return undefined;
}

/**
 * The major of the `tool` a check in `cwd` runs: the installed copy's, or,
 * with nothing installed to ask, as under Plug'n'Play, the lowest that the
 * nearest `package.json` to name it admits. `undefined` where neither says,
 * as a `catalog:` range doesn't.
 */
export function jsLockfileMajor(cwd: string, repo: string, tool: string): number | undefined {
  const root = workTree(repo);
  const declared = (): unknown => dirsUpTo(cwd, repo).map((dir) => declaredRange(parseRecord(readInside(root, join(dir, 'package.json'))), tool)).find((range) => range !== undefined);
  const release = jsLockfileVersion(cwd, repo, tool) ?? declared();
  return typeof release === 'string' ? lowestMajor(release, '*') : undefined;
}

/**
 * Why a check whose tool this repo never installed may not spawn under `pm`, or
 * `null` when it may.
 *
 * `--no-install` stops `npx`/`bunx` fetching a missing tool, but both still run
 * a copy cached from some earlier, unrelated invocation — so the same commit
 * passes on a machine that happens to hold one and fails on a clean checkout,
 * which is the CI runner. A gate whose result depends on that is not reporting
 * on the code. Resolving the binary in the local tree first moves the failure
 * to every machine equally, and to the one place it is cheap to fix.
 *
 * Scoped to the launchers that *have* such a cache ({@link
 * execUsesGlobalCache}): `pnpm exec` and `yarn` resolve from the project tree
 * already, and pre-flighting an install that writes no `node_modules/.bin`
 * ({@link writesNoBins}) would report every tool missing. `everyManager` widens
 * it to every manager but such an install, for a `--static-only` run, where a
 * tool missing from the tree means the repo isn't installed, so its check skips
 * rather than spawn a launcher that fails (R13.4), and for `yarn exec`, which
 * also runs a copy from `PATH`.
 */
export function missingToolRefusal(
  slot: string,
  tool: string,
  ctx: { cwd: string; pm: PackageManager; everyManager: boolean },
): string | null {
  const preflights = execUsesGlobalCache(ctx.pm) || (ctx.everyManager && !writesNoBins(ctx.cwd));
  if (!preflights || tool === '' || resolveSlotTool(ctx.cwd, tool)) return null;
  return [
    `checkride: the \`${slot}\` slot needs \`${tool}\`, which is not installed in this project.`,
    '',
    `  looked for: node_modules/.bin/${tool} (from ${ctx.cwd} up to the repo root)`,
    '',
    'checkride never fetches a tool mid-run, and a launcher cache can still supply',
    "one this repo never declared — so a tool that isn't a dependency here would",
    'pass on your machine and fail on a clean checkout. Declare it instead:',
    '',
    `  ${installCommand(ctx.pm, tool)}`,
    '',
  ].join('\n');
}

/**
 * What marks the top of a repository: its VCS entry or a lockfile. Even a
 * dangling link stops the search. It must never probe what the link names.
 */
const ROOT_MARKERS: readonly string[] = ['.git', ...LOCKFILE_NAMES];

/** Is `dir` the top of a repository — the last directory a tool search may look in? */
function isRepoRoot(dir: string, exists: (p: string) => boolean = hasMarker): boolean {
  return ROOT_MARKERS.some((m) => exists(join(dir, m)));
}

/**
 * Find `tool`'s binary in the local tree, walking `cwd` upward the way the
 * package managers themselves do — and stopping at the repo root.
 *
 * The walk is what makes this correct in a workspace: pnpm and npm both hoist a
 * shared tool's bin to the workspace root, so a check running in
 * `packages/web` finds it two directories up and a root-only check finds it
 * immediately. Checking `cwd` alone would report every hoisted tool missing in
 * every monorepo — which is most of the repos with a workspace preset.
 *
 * The boundary matters as much as the walk. An unbounded search would accept a
 * `node_modules/.bin/<tool>` sitting in some parent of the checkout — a stray
 * install in a home or projects directory — and that is the same defect as
 * trusting the launcher cache, reached by a different route: the slot passes for
 * whoever happens to have that directory above their clone and fails on the
 * clean checkout. Stopping at the root keeps the verdict a property of the repo.
 * The root itself is searched before the walk ends; a tree with no marker at all
 * (a synthetic one, or a directory outside any repo) walks to the filesystem
 * root as before.
 *
 * `exists` is injected so the walk is testable against a synthetic tree.
 */
export function resolveSlotTool(cwd: string, tool: string, exists?: (p: string) => boolean): string | null {
  let dir = cwd;
  for (;;) {
    const bin = join(dir, 'node_modules', '.bin', tool);
    if ((exists ?? existsSync)(bin)) return bin;
    if (isRepoRoot(dir, exists)) return null;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * The artifacts a Yarn Plug'n'Play install writes in place of `node_modules/`.
 * `.pnp.cjs` is the current name, `.pnp.js` the Yarn 2 one; `.pnp.data.json`
 * rides alongside the loader when the manifest is split out.
 */
const PNP_FILES = ['.pnp.cjs', '.pnp.js', '.pnp.data.json'] as const;

/** Where Yarn's pnpm linker keeps the packages it links, in an install that has a `node_modules/` but no `.bin` in it. */
const LINKER_STORE = join('node_modules', '.store');

/** Whether `cwd`, or a directory above it up to the top of the repo, holds one of `paths`. */
function holdsAny(cwd: string, paths: readonly string[], exists?: (p: string) => boolean): boolean {
  for (let dir = cwd; ; dir = dirname(dir)) {
    if (paths.some((p) => (exists ?? existsSync)(join(dir, p)))) return true;
    if (isRepoRoot(dir, exists) || dirname(dir) === dir) return false;
  }
}

/**
 * Whether this project is installed under Yarn PnP, where there is no
 * `node_modules/` tree at all.
 *
 * Every path-based test for "is it installed" is wrong here: a healthy PnP repo
 * has no `node_modules/` and no `node_modules/.bin/<tool>`, so asserting either
 * reports a correctly installed project as broken. Callers use this to pick a
 * different question — the install artifact rather than the directory, and the
 * package manager's own resolution rather than a path — instead of guessing.
 */
export function isPnPInstall(cwd: string, exists?: (p: string) => boolean): boolean {
  return holdsAny(cwd, PNP_FILES, exists);
}

/** Whether a yarn install here writes no `node_modules/.bin`, so only yarn can say where a tool is: Plug'n'Play's, or its pnpm linker's. */
export function writesNoBins(cwd: string, exists?: (p: string) => boolean): boolean {
  return holdsAny(cwd, [...PNP_FILES, LINKER_STORE], exists);
}

/**
 * Whether `pm`'s exec launcher can supply a tool this repo never declared.
 *
 * True for exactly the two launchers that keep a per-user package cache: `npx`
 * and `bunx` will run a cached copy even under `--no-install`. `pnpm exec` and
 * `yarn` resolve from the project tree only, so they already give the stronger
 * guarantee and need no pre-flight — and Yarn PnP has no `node_modules/.bin`
 * to resolve against at all, so pre-flighting it would report every tool
 * missing. Kept in lockstep with `translate.ts`'s `EXEC` table by a test: any
 * PM carrying `--no-install` must be listed here.
 */
export function execUsesGlobalCache(pm: PackageManager): boolean {
  return pm === 'npm' || pm === 'bun';
}
