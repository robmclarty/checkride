/**
 * Package-manager detection.
 *
 * Resolves which package manager a repo uses so the `js-lockfile` source can
 * translate each adapter's canonical `pnpm exec <tool>` invocation into that
 * PM's form.
 * Resolution order: the declared `packageManager` field wins (it is the
 * author's explicit intent), then a lockfile, then a `pnpm` default. A check
 * in a target takes the nearest declaration from its root up. Every fs touch
 * at a single directory is injectable so the logic is unit-testable without a
 * real repo.
 */

import { join, resolve } from 'node:path';

import type { Root } from '../contain.js';
import { locatedSync, workTree } from '../contain.js';
import { parseRecord } from '../json.js';
import { readInside } from '../read.js';
import { dirsUpTo } from './walk.js';

export type PackageManager = 'pnpm' | 'npm' | 'yarn' | 'bun';

const KNOWN: ReadonlySet<string> = new Set(['pnpm', 'npm', 'yarn', 'bun']);

/** Narrow a raw name to a known package manager. */
function isPackageManager(name: string): name is PackageManager {
  return KNOWN.has(name);
}

/** Lockfile → package manager, in resolution priority when several coexist. */
const LOCKFILES: readonly { file: string; pm: PackageManager }[] = [
  { file: 'pnpm-lock.yaml', pm: 'pnpm' },
  { file: 'bun.lock', pm: 'bun' },
  { file: 'bun.lockb', pm: 'bun' },
  { file: 'yarn.lock', pm: 'yarn' },
  { file: 'package-lock.json', pm: 'npm' },
];

/**
 * The lockfile npm publishes with a package. A workspace package can hold one
 * for the people who install it, whichever manager the workspace runs, so it
 * names the manager only at the repo root and never marks the top of a repo.
 */
const SHRINKWRAP = 'npm-shrinkwrap.json';

/**
 * Every lockfile name, without its package manager — a lockfile is also what
 * marks the top of a repository, which is where a tool search has to stop.
 */
export const LOCKFILE_NAMES: readonly string[] = LOCKFILES.map((l) => l.file);

/** The lockfiles `pm` installs from, in resolution priority. */
export function lockfilesOf(pm: PackageManager): string[] {
  const files = LOCKFILES.filter((l) => l.pm === pm).map((l) => l.file);
  return pm === 'npm' ? [...files, SHRINKWRAP] : files;
}

/** Parse the `packageManager` field value (`"yarn@3.6.1"` → `'yarn'`), if known. */
function parseField(value: string | undefined): PackageManager | null {
  if (!value) return null;
  const name = value.split('@')[0]?.trim() ?? '';
  return isPackageManager(name) ? name : null;
}

/** Read the `packageManager` field from `cwd`'s package.json, or `undefined`. */
function readPackageManagerField(root: Root, cwd: string): string | undefined {
  const field = parseRecord(readInside(root, join(cwd, 'package.json')))?.['packageManager'];
  return typeof field === 'string' ? field : undefined;
}

/**
 * The package manager `cwd` itself declares: the `packageManager` field, else
 * the first matching lockfile, else `null`. `fileExists` and
 * `packageManagerField` are injectable for tests.
 */
function declaredPackageManager(input: {
  cwd: string;
  root: Root;
  fileExists?: (file: string) => boolean;
  packageManagerField?: () => string | undefined;
}): PackageManager | null {
  const fileExists = input.fileExists ?? ((file) => typeof locatedSync(input.root, join(input.cwd, file)) === 'object');
  const readField = input.packageManagerField ?? (() => readPackageManagerField(input.root, input.cwd));

  const declared = parseField(readField());
  if (declared) return declared;

  return LOCKFILES.find(({ file }) => fileExists(file))?.pm ?? null;
}

/**
 * Resolve the package manager for `cwd`, a repo's root: the declared
 * `packageManager` field, else the first matching lockfile, else npm where
 * only its shrinkwrap is there, else `pnpm`. `fileExists` and
 * `packageManagerField` are injectable for tests.
 */
export function detectPackageManager(
  input: {
    cwd?: string;
    fileExists?: (file: string) => boolean;
    packageManagerField?: () => string | undefined;
  } = {},
): PackageManager {
  const cwd = resolve(input.cwd ?? process.cwd());
  const root = workTree(cwd);
  const fileExists = input.fileExists ?? ((file) => typeof locatedSync(root, join(cwd, file)) === 'object');
  return declaredPackageManager({ ...input, cwd, root, fileExists }) ?? (fileExists(SHRINKWRAP) ? 'npm' : 'pnpm');
}

/**
 * The package manager a check in `cwd` runs under: the nearest one declared
 * from `cwd` up to `repo`, so a target whose root carries its own lockfile or
 * `packageManager` field runs under it, else the repo root's own
 * ({@link detectPackageManager}).
 */
export function nearestPackageManager(cwd: string, repo: string): PackageManager {
  const root = workTree(repo);
  for (const dir of dirsUpTo(cwd, repo)) {
    const declared = declaredPackageManager({ cwd: dir, root });
    if (declared !== null) return declared;
  }
  return detectPackageManager({ cwd: repo });
}
