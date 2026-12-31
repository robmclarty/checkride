/**
 * Which resolved checks a run touches: the only/skip/include selection by
 * token (R5.2's grammar, in `../targets/`), the usage-error guard that
 * rejects a selection naming nothing a check answers to, the `--changed`
 * skip of targets nothing changed under, the file lists a file-list
 * target's checks run over, the Go packages a Go check names, the
 * `--static-only` filter, and a baseline capture's filter. Shared by
 * `runChecks` and `runFix`.
 */

import { readdirSync } from 'node:fs';
import { join, posix } from 'node:path';

import type { Adapter } from '../adapters.js';
import { isFingerprintable } from '../baseline/index.js';
import type { ResolvedCheck } from '../config.js';
import type { Root } from '../contain.js';
import { locatedSync, repoRoot, workTree } from '../contain.js';
import type { GitRunner } from '../git.js';
import type { ModuleImports } from '../launch/index.js';
import {
  expandGoPackages,
  expandOdinPackage,
  goImports,
  goPackagePatterns,
  noOdinPackageReason,
  noOdinProgramReason,
  odinPackage,
  readGoWorkspace,
  takesGoPackages,
  takesOdinPackage,
  usePattern,
  withDependents,
} from '../launch/index.js';
import { staticCause } from '../packs/index.js';
import { readInside } from '../read.js';
import type { Target } from '../targets/index.js';
import {
  argvBytes,
  changedGoModules,
  changedUnder,
  checkName,
  expandFiles,
  filesOnDisk,
  goSourceFiles,
  isFileListPack,
  MAX_FILES_ARGV_BYTES,
  namedBy,
  NO_FILES_REASON,
  noChangesReason,
  noGoModuleChangedReason,
  pathsUnder,
  selectedBy,
  takesFiles,
  targetFiles,
  tokenProblem,
} from '../targets/index.js';
import type { RunFlags } from './types.js';

/**
 * Only/skip/opt-in selection by token: a slot or custom-check name, a target,
 * or `<target>:<slot>`.
 * An opt-in check runs when `--all` is given, when an `--include` token selects
 * it, when it was explicitly configured in `checks` (`r.explicit`), or when an
 * `--only` token names it — naming a slot is opting in. An inactive slot runs
 * only when an `--only` or `--include` token names it. A target token names no
 * slot, so `--only web` leaves `web`'s opt-in slots out unless one of the others
 * lets them in. `--skip` narrows `--only` too, so `--only web --skip web:test`
 * runs every check of `web` but its tests.
 */
export function selectChecks(resolved: readonly ResolvedCheck[], flags: RunFlags): ResolvedCheck[] {
  const skip = flags.skip ?? [];
  const sel: Selection = { only: flags.only ?? null, include: flags.include ?? [], all: flags.all ?? false };
  return resolved.filter((r) => !selectedBy(skip, r) && inSelection(r, sel));
}

/** The selection flags, with their defaults applied. */
type Selection = { only: readonly string[] | null; include: readonly string[]; all: boolean };

/** True when `r` runs whether or not it's opt-in: it isn't, or `--all`, its config entry or an `--include` token opts it in. */
function optedIn(r: ResolvedCheck, sel: Selection): boolean {
  return !r.optIn || sel.all || r.explicit === true || selectedBy(sel.include, r);
}

/** True when `sel` selects `r`, `--skip` aside. An inactive slot sits out every run, `--all` included, unless named. */
function inSelection(r: ResolvedCheck, sel: Selection): boolean {
  if (r.inactive === true) return namedBy(sel.only ?? [], r) || namedBy(sel.include, r);
  if (sel.only === null) return optedIn(r, sel);
  return selectedBy(sel.only, r) && (optedIn(r, sel) || namedBy(sel.only, r));
}

/**
 * Under `--changed` in multi-target mode, skip each check of a target with no
 * changed path under its root, with `no changes under <root>` (R10.3). The
 * checks keep their places, so each still prints and records its skipped row.
 * `changed` is the run's changed paths, relative to the repo root, or `null`
 * to skip nothing: off `--changed`, in implicit mode, or when git couldn't
 * list them. Repo-scope and top-level checks always run, and a check that
 * resolution already skipped keeps its own reason.
 */
export function skipUnchanged(selected: readonly ResolvedCheck[], changed: readonly string[] | null): ResolvedCheck[] {
  if (changed === null) return [...selected];
  return selected.map((r) => {
    if (r.target === undefined || r.root === undefined || r.skip !== null) return r;
    return changedUnder(changed, r.root) ? r : { ...r, skip: noChangesReason(r.root) };
  });
}

/** The file-list target `r` runs over, or `null` when it isn't an active check of one that takes `{files}`. */
function fileListTarget(r: ResolvedCheck, targets: readonly Target[]): Target | null {
  if (r.skip !== null || r.adapter === null || r.target === undefined) return null;
  if (!takesFiles(r.adapter.args) && !takesFiles(r.adapter.fixArgs)) return null;
  const target = targets.find((t) => t.name === r.target);
  return target !== undefined && isFileListPack(target.pack) ? target : null;
}

/**
 * `adapter` with `files` in place of each `{files}` in its args and fix args.
 * A list that pushes either argv past {@link MAX_FILES_ARGV_BYTES} throws, a
 * usage error raised before anything spawns, since the OS would refuse the
 * spawn and splitting the list would split the verdict.
 */
function withFiles(name: string, adapter: Adapter, files: readonly string[], target: Target): Adapter {
  const args = expandFiles(adapter.args, files);
  const fixArgs = adapter.fixArgs === undefined ? undefined : expandFiles(adapter.fixArgs, files);
  const bytes = Math.max(argvBytes([adapter.command, ...args]), argvBytes([adapter.command, ...(fixArgs ?? [])]));
  if (bytes > MAX_FILES_ARGV_BYTES) {
    throw new Error(
      `${name} would run over ${files.length} files, an argv of ${bytes} bytes, past the limit of ${MAX_FILES_ARGV_BYTES} bytes: narrow targets.${target.name}.include, or leave files out with targets.${target.name}.exclude`,
    );
  }
  return { ...adapter, args, ...(fixArgs !== undefined ? { fixArgs } : {}) };
}

/**
 * Hand each check of a file-list target its files (R11.2): every `{files}`
 * argument becomes the target's file list, one argument per file, so the
 * summary's `argv` names each file the check read. A target whose list is
 * empty skips its checks with `no files matched`, since a lint over no files
 * verifies nothing and fails nothing. A list too long for one argv throws.
 * Each target's list is read once, and only for a check that will run, so a
 * check `--changed` or resolution already skipped reads none. `targets` is
 * `null` in implicit mode, which has no file-list target.
 */
export async function withFileLists(
  selected: readonly ResolvedCheck[],
  repo: string,
  targets: readonly Target[] | null,
  git?: GitRunner,
): Promise<ResolvedCheck[]> {
  if (targets === null) return [...selected];
  const lists = new Map<string, Promise<string[]>>();
  const listOf = (target: Target): Promise<string[]> => {
    const list = lists.get(target.name) ?? targetFiles(repo, target, git);
    lists.set(target.name, list);
    return list;
  };
  return Promise.all(
    selected.map(async (r) => {
      const target = fileListTarget(r, targets);
      if (target === null || r.adapter === null) return r;
      const files = await listOf(target);
      if (files.length === 0) return { ...r, skip: NO_FILES_REASON };
      return { ...r, adapter: withFiles(checkName(r), r.adapter, files, target) };
    }),
  );
}

/** What a Go check runs over: its package patterns, with what it narrowed to under `--changed`, or the reason it sits out. */
type GoPackages = { patterns: string[]; narrowed?: { units: string[]; total: number } } | { skip: string };

/** The import paths the Go source of the module at `moduleDir` declares, or `null` when a file of it can't be read. */
function moduleImports(root: Root, moduleDir: string): string[] | null {
  const at = locatedSync(root, moduleDir);
  if (typeof at !== 'object') return null;
  const paths: string[] = [];
  for (const file of goSourceFiles(at.inside)) {
    const text = readInside(root, join(at.inside, file));
    if (text === null) return null;
    paths.push(...goImports(text));
  }
  return paths;
}

/** The imports of each module of the workspace at `dir`, each module's source read once, when it's first asked for. */
function workspaceImports(repo: string, dir: string): ModuleImports {
  const root = workTree(repo);
  const read = new Map<string, readonly string[] | null>();
  return (module) => {
    if (!read.has(module.dir)) read.set(module.dir, moduleImports(root, join(dir, module.dir)));
    return read.get(module.dir) ?? null;
  };
}

/**
 * The modules a narrowing check runs under `--changed` at the workspace root
 * `root` (R10.4): those the run's `changed` paths touch and every module that
 * depends on one of them, through its `go.mod`, the `go.work`, or an import
 * its Go source declares (`importsOf`), or `null` to run them all, because the
 * root holds no workspace, a file of it can't be read, or a path changed the
 * module graph.
 */
function narrowedPackages(repo: string, root: string, changed: readonly string[], importsOf: ModuleImports): GoPackages | null {
  const workspace = readGoWorkspace(join(repo, root), repo);
  if (workspace === null || workspace === 'unreadable' || workspace.modules.length === 0) return null;
  const touched = changedGoModules(workspace.modules.map((m) => m.dir), pathsUnder(changed, root));
  if (touched === null) return null;
  const units = withDependents(workspace, touched, importsOf).map((i) => usePattern(workspace.modules[i]?.dir ?? '.'));
  if (units.length === 0) return { skip: noGoModuleChangedReason(root) };
  return { patterns: units, narrowed: { units, total: workspace.modules.length } };
}

/**
 * The patterns `{go-packages}` expands to for a check whose root is `root`
 * (R5.5): every package it holds, unless the check narrows under `--changed`
 * and R10.4 narrows it. `changed` is the run's changed paths, relative to the
 * repo root, or `null` off `--changed` or when git couldn't list them, and
 * `importsAt` the import reader for the workspace at a directory.
 */
function goPackagesFor(
  adapter: Adapter,
  repo: string,
  root: string,
  changed: readonly string[] | null,
  importsAt: (dir: string) => ModuleImports,
): GoPackages {
  const dir = join(repo, root);
  const narrows = changed !== null && adapter.narrowsUnderChanged === true;
  const narrowed = narrows ? narrowedPackages(repo, root, changed, importsAt(dir)) : null;
  return narrowed ?? { patterns: goPackagePatterns(dir, repo) };
}

/** `r` once its Go packages are known: skipped with their reason, or its adapter's `{go-packages}` expanded, with what it narrowed to. */
function withPackages(r: ResolvedCheck, adapter: Adapter, packages: GoPackages): ResolvedCheck {
  if ('skip' in packages) return { ...r, skip: packages.skip };
  const fixArgs = adapter.fixArgs === undefined ? {} : { fixArgs: expandGoPackages(adapter.fixArgs, packages.patterns) };
  const expanded = { ...adapter, args: expandGoPackages(adapter.args, packages.patterns), ...fixArgs };
  return { ...r, adapter: expanded, ...(packages.narrowed !== undefined ? { narrowed: packages.narrowed } : {}) };
}

/**
 * Hand each check that takes `{go-packages}` the package patterns its root
 * holds (R5.5): `./...` for a module root, and `./<dir>/...` for each `use`
 * directive of a `go.work` root, in its args and fix args alike, so the
 * summary's `argv` names each pattern. The root is the check's target root, or
 * the repo root for a check of none. Under `--changed`, a check whose adapter
 * narrows runs only the workspace modules a change touched and those that
 * depend on them, records what it narrowed to, and sits out with
 * `no Go module changed under <root>` when the change touched none (R10.4). A
 * check resolution or `--changed` already skipped reads nothing. The checks
 * that narrow at one root (`go build`, `go test`) share one read of its
 * modules' imports.
 */
export function withGoPackages(selected: readonly ResolvedCheck[], repo: string, changed: readonly string[] | null = null): ResolvedCheck[] {
  const readers = new Map<string, ModuleImports>();
  const importsAt = (dir: string): ModuleImports => {
    const reader = readers.get(dir) ?? workspaceImports(repo, dir);
    readers.set(dir, reader);
    return reader;
  };
  return selected.map((r) => {
    const adapter = r.adapter;
    if (r.skip !== null || adapter === null) return r;
    if (!takesGoPackages(adapter.args) && !takesGoPackages(adapter.fixArgs)) return r;
    return withPackages(r, adapter, goPackagesFor(adapter, repo, r.root ?? '.', changed, importsAt));
  });
}

/**
 * Hand each check that takes `{odin-package}` the name of the Odin package at
 * its root, in its args and fix args alike, so `-vet-packages:<name>` vets
 * that package's own procedures and the summary's `argv` names it. The root
 * is the check's target root, or the repo root for a check of none. A root
 * whose files declare no package sits the check out with `no package clause
 * in <root>`, and a package with no `main` procedure with the reason that a
 * vet of unused procedures needs a program, since it would flag every
 * procedure a library exports. A check resolution or `--changed` already
 * skipped reads nothing.
 */
export function withOdinPackage(selected: readonly ResolvedCheck[], repo: string): ResolvedCheck[] {
  return selected.map((r) => {
    const adapter = r.adapter;
    if (r.skip !== null || adapter === null) return r;
    if (!takesOdinPackage(adapter.args) && !takesOdinPackage(adapter.fixArgs)) return r;
    const root = r.root ?? '.';
    const pkg = odinPackage(join(repo, root), repo);
    if (pkg === null) return { ...r, skip: noOdinPackageReason(root) };
    if (!pkg.program) return { ...r, skip: noOdinProgramReason(root) };
    const fixArgs = adapter.fixArgs === undefined ? {} : { fixArgs: expandOdinPackage(adapter.fixArgs, pkg.name) };
    return { ...r, adapter: { ...adapter, args: expandOdinPackage(adapter.args, pkg.name), ...fixArgs } };
  });
}

/** The prefix every reason `--static-only` gives a check it skips. */
const STATIC_ONLY = 'static-only';

/** Each directory above `dir`, a repo-relative directory, nearest first, through the repo root `.`; none above `.` itself. */
function ancestorsOf(dir: string): string[] {
  const out: string[] = [];
  for (let at = dir; at !== '.';) {
    at = posix.dirname(at);
    out.push(at);
  }
  return out;
}

/** The names of the entries directly inside `abs` that aren't directories, or none when it can't be read. */
function namesIn(abs: string): string[] {
  try {
    return readdirSync(abs, { withFileTypes: true }).filter((entry) => !entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

/** The entries directly inside each directory above `dir` that aren't directories, repo-relative: where a tool that searches upward finds a config. */
function filesAbove(repo: string, dir: string): string[] {
  return ancestorsOf(dir).flatMap((at) => namesIn(join(repo, at)).map((name) => (at === '.' ? name : `${at}/${name}`)));
}

/**
 * Under `--static-only`, skip each selected check that may run the repo's
 * code or need its install (R13.4), with `static-only: <cause>`. A check keeps
 * its place, so it still prints and records its skipped row, and one already
 * skipped keeps its own reason. The sniffs read what sits on disk under a
 * check's directory, as its tool does, files git ignores and a submodule's
 * included, `node_modules` aside, and each directory is walked once, when a
 * check run from it is left to classify. For a tool that searches upward for
 * its config, they read the files directly inside each directory above the
 * check's too. Whether a kept check's tool resolves without an install, the
 * last of R13.4's rules, is the runner's to say.
 */
export async function withStaticOnly(selected: readonly ResolvedCheck[], repo: string): Promise<ResolvedCheck[]> {
  const walked = new Map<string, readonly string[]>();
  const filesUnder = (dir: string): readonly string[] => {
    const prefix = dir === '.' ? '' : `${dir}/`;
    const files = walked.get(dir) ?? filesOnDisk(join(repo, dir)).map((path) => `${prefix}${path}`);
    walked.set(dir, files);
    return files;
  };
  const root = repoRoot(repo);
  const read = (path: string): string | null => readInside(root, path);
  return selected.map((r) => {
    if (r.skip !== null || r.adapter === null) return r;
    const dir = r.root ?? '.';
    const above = r.adapter.configSearchesUp === true ? { above: filesAbove(repo, dir) } : {};
    const cause = staticCause(r.adapter, { dir, files: filesUnder(dir), read, ...above });
    return cause === null ? r : { ...r, skip: `${STATIC_ONLY}: ${cause}` };
  });
}

/**
 * For a baseline capture, skip each selected check whose output can add no
 * key (`fingerprintableOnly`), with `baseline: <adapter>'s output adds no
 * key`: its adapter has no parser the baseline keys with, as a test runner,
 * a type checker other than tsc, and a custom check named for no parsed
 * adapter haven't, so running it
 * would cost the capture its time and record nothing. A check keeps its
 * place, and one already skipped keeps its own reason.
 */
export function withFingerprintableOnly(selected: readonly ResolvedCheck[]): ResolvedCheck[] {
  return selected.map((r) => {
    if (r.skip !== null || r.adapter === null || isFingerprintable(r.adapter.name)) return r;
    return { ...r, skip: `baseline: ${r.adapter.name}'s output adds no key` };
  });
}

/**
 * Reject bad selections in `--only`/`--skip`/`--include`. A typo like
 * `--only lints` would otherwise slip through `selectChecks` as a filter that matched
 * nothing, silently disabling the gate — the worst kind of vacuous green in a
 * definition-of-done check. It is a usage error instead (thrown here, surfaced
 * as exit 2 at the CLI). The valid set is every token a resolved check answers
 * to: the catalogue slots, any config custom-check names, and in multi-target
 * mode the target names and each `<target>:<slot>`.
 *
 * A *present but empty* list is rejected for the same reason. `[]` is truthy,
 * so `selectChecks` reads it as "match nothing" rather than "no filter", and an
 * empty `only` selects zero checks. The CLI already rejects `--only ,` when it
 * parses (see `parseList`); this covers the programmatic API, where a caller can
 * hand `runChecks` an array it computed. `selectChecks` itself is left alone —
 * it is exported public surface, and the error belongs before it runs.
 */
export function validateSelection(resolved: readonly ResolvedCheck[], flags: RunFlags): void {
  for (const flag of ['only', 'skip', 'include'] as const) {
    const problem = tokenProblem(resolved, `--${flag}`, flags[flag]);
    if (problem !== null) throw new Error(problem);
  }
}
