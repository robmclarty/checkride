/**
 * The entry command (R6.6): how humans, the stop-hook gate, the AGENTS.md
 * stanza and the plugin skills run checkride in a repo.
 *
 * A repo whose root `package.json` has a `check` script runs it, as every
 * repo has since 0.1, and so does a root `package.json` without one, whose
 * definition of done `init` wires through that script. A repo with no
 * `package.json`, the binary-only case, runs the checkride its root
 * `mise.toml` pins (`github:robmclarty/checkride`, the release's binary, which
 * a language scaffold writes, or `npm:checkride`, the package, for a repo that
 * keeps Node), and failing that the `checkride` on `PATH`, which nothing pins
 * and `doctor` reports as the harness unpinned (D40, D46).
 */

import { join } from 'node:path';

import { MISE_IDS, runtime } from '../channel.js';
import { workTree } from '../contain.js';
import { isRecord, parseRecord } from '../json.js';
import { readInside } from '../read.js';
import { miseDeclaration } from './mise.js';
import type { PackageManager } from './package-manager.js';
import { execCommand, runScript } from './translate.js';
import { dirsUpTo } from './walk.js';

/** How a repo runs checkride: its package manager's `check` script, mise's pinned copy, or the one on `PATH`. */
export type EntryCommand = { kind: 'script'; pm: PackageManager } | { kind: 'mise' } | { kind: 'path' };

/** An entry command, or a package manager standing for its `<pm> run check`, as callers from before entry commands pass. */
export type EntryLike = EntryCommand | PackageManager;

/** The `[tools]` keys that declare checkride in a `mise.toml` (D46). */
const CHECKRIDE_MISE_IDS: readonly string[] = Object.values(MISE_IDS);

/** The script a repo's `package.json` defines done with. */
const CHECK_SCRIPT = 'check';

/** `entry` as an entry command, a bare package manager read as its `check` script. */
export function asEntry(entry: EntryLike): EntryCommand {
  return typeof entry === 'string' ? { kind: 'script', pm: entry } : entry;
}

/**
 * The entry command for the directory `dir`, whose package manager is `pm`
 * (R6.6): a repo's root, or, with `top` its root, a directory in one, which
 * takes the nearest `package.json` and the nearest pin from there up, as a
 * package manager and mise do. `read` reads a `package.json`'s text, or `null`,
 * so `doctor` can answer from its injected environment. A `mise.toml` is always
 * read from disk.
 */
export function resolveEntry(dir: string, pm: PackageManager, { read, top = dir }: { read?: (path: string) => string | null; top?: string } = {}): EntryCommand {
  const root = workTree(top);
  const manifest = read ?? ((path: string) => readInside(root, path));
  const pkg = dirsUpTo(dir, top).map((at) => parseRecord(manifest(join(at, 'package.json')))).find((found) => found !== null);
  const scripts = pkg?.['scripts'];
  if (isRecord(scripts) && typeof scripts[CHECK_SCRIPT] === 'string') return { kind: 'script', pm };
  if (miseDeclaration(dir, top, CHECKRIDE_MISE_IDS) !== null) return { kind: 'mise' };
  return pkg === undefined ? { kind: 'path' } : { kind: 'script', pm };
}

/** The full check, as a person types it: `pnpm check`, `mise exec -- checkride` or `checkride`. */
export function entryText(entry: EntryLike): string {
  const e = asEntry(entry);
  if (e.kind === 'script') return runScript(e.pm, CHECK_SCRIPT);
  return e.kind === 'mise' ? 'mise exec -- checkride' : 'checkride';
}

/**
 * The full check with `flags` appended, as a person types it: {@link
 * entryText}, with npm's `--` ahead of the flags, as {@link entryArgv} has
 * it, since npm reads a flag after the script's name as its own and runs the
 * check without it.
 */
export function entryTextWith(entry: EntryLike, flags: readonly string[]): string {
  const e = asEntry(entry);
  return [entryText(e), ...(e.kind === 'script' && e.pm === 'npm' ? ['--'] : []), ...flags].join(' ');
}

/**
 * A checkride subcommand, as a person or a hook script types it: `pnpm exec
 * checkride triage`, `mise exec -- checkride triage` or `checkride triage`.
 * `quiet` keeps a package manager's own narration off stdout, for a caller
 * that parses it.
 */
export function entryCheckride(entry: EntryLike, args: readonly string[], opts: { quiet?: boolean } = {}): string {
  const e = asEntry(entry);
  if (e.kind === 'script') return execCommand(e.pm, ['checkride', ...args], opts);
  return [e.kind === 'mise' ? 'mise exec -- checkride' : 'checkride', ...args].join(' ');
}

/**
 * The argv that runs the full check with `flags` appended: the `check` script,
 * with npm's `--` ahead of the flags, mise's pinned checkride, or the one on
 * `PATH`.
 */
export function entryArgv(entry: EntryLike, flags: readonly string[]): [string, ...string[]] {
  const e = asEntry(entry);
  if (e.kind === 'script') return [e.pm, 'run', CHECK_SCRIPT, ...(e.pm === 'npm' && flags.length > 0 ? ['--'] : []), ...flags];
  return e.kind === 'mise' ? ['mise', 'exec', '--', 'checkride', ...flags] : ['checkride', ...flags];
}

/**
 * The argv to spawn for the full check with `flags` appended: {@link
 * entryArgv}, except that the standalone binary, where the entry is the
 * `checkride` on `PATH`, runs itself. It is that `checkride`, whether or not
 * a `PATH` holds it under that name, and a second copy there could be another
 * version. What a person reads, and what the hooks and the stanza hold, stays
 * `checkride` ({@link entryText}).
 */
export function entrySpawn(entry: EntryLike, flags: readonly string[]): [string, ...string[]] {
  const e = asEntry(entry);
  return e.kind === 'path' ? [...runtime().onPath, ...flags] : entryArgv(e, flags);
}
