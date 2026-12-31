/**
 * A symlink can put the reports, generated code and edit marker in a directory
 * with files of the repo's own. Never replace a file git tracks there.
 */

import { join, relative, sep } from 'node:path';

import { assertUnlinked, hasMarker, realPath, workTree, writablePath } from '../contain.js';
import { realGit, trackedBelow } from '../git.js';

/** Why the run must leave this absolute path alone, or null when it can write. */
export type Conflict = (path: string) => string | null;

/** A nested repository has its own index, invisible to the git answering for `out`. */
function crossesRepository(out: string, file: string): boolean {
  let dir = out;
  for (const part of file.split(sep).slice(0, -1)) {
    dir = join(dir, part);
    if (hasMarker(join(dir, '.git'))) return true;
  }
  return false;
}

/**
 * Look up the files git tracks where a symlink leads to a suite's directory.
 * The rest there stays checkride's: a killed run records no inventory and
 * mustn't stop the next one. A null lookup means the directory itself belongs
 * to another repository or git can't say, so reports need the last inventory.
 * The caller checks for links below `out` before looking up a file.
 */
export async function trackedOutputs(cwd: string, out: string): Promise<Conflict | null> {
  const real = realPath(cwd);
  const at = writablePath(cwd, out, 'directory');
  if (at === join(real, relative(cwd, out))) return () => null;
  const top = workTree(cwd).real;
  const owner = workTree(at).real;
  if (owner !== top && hasMarker(join(owner, '.git'))) return null;
  const files = hasMarker(join(top, '.git')) ? await trackedBelow(realGit(top), relative(top, at)) : [];
  if (!files) return null;
  const tracked = new Map(files.map((file) => [file.normalize().toLowerCase(), relative(real, join(at, file))]));
  return (path) => {
    const file = relative(out, path);
    const name = tracked.get(file.normalize().toLowerCase());
    if (name !== undefined) {
      return `refusing to replace ${path}: a symlink leads there, and git tracks ${name}. Point the symlink at a directory of its own, or run git rm --cached on that file if it is an old report.`;
    }
    if (crossesRepository(at, file)) return `refusing to replace ${path}: it belongs to a nested repository. Point the symlink at a directory of its own.`;
    return null;
  };
}

/**
 * Scratch has no inventory to fall back on when git can't answer. The dirty
 * hook also skips a marker it can't verify, so even its absence is suspect.
 */
export async function scratchFiles(cwd: string, out: string, kind: 'scratch' | 'marker' = 'scratch'): Promise<{ check: (path: string) => void; conflict: Conflict }> {
  const tracked = await trackedOutputs(cwd, out);
  const conflict: Conflict = (path) => {
    assertUnlinked(out, path);
    if (tracked) return tracked(path);
    return kind === 'marker' || hasMarker(path) ? `refusing to use ${path}: git cannot verify who owns it. Point the symlink at a directory of its own.` : null;
  };
  return {
    conflict,
    check(path) {
      const reason = conflict(path);
      if (reason) throw new Error(reason);
    },
  };
}
