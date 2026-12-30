/**
 * Which targets a `--changed` run checks (R10.3). A target is affected when a
 * changed path lies under its root, and the checks of a target that isn't are
 * skipped with `no changes under <root>`. Paths and roots are both relative to
 * the repo root and `/`-separated, with `.` for the root itself.
 *
 * Git names a submodule that changed, or a repository nested in this one, by
 * its own path alone, whatever changed inside it, so a path that holds a root
 * counts as a change there too.
 */

import { depthOf, isWithin } from './markers.js';

/** True when some changed path lies under `root`, or holds it, as a submodule's does, so the target there is affected. */
export function changedUnder(paths: readonly string[], root: string): boolean {
  return paths.some((path) => isWithin(path, root) || isWithin(root, path));
}

/** Why the checks of a target with nothing changed under `root` sit out. */
export function noChangesReason(root: string): string {
  return `no changes under ${root}`;
}

/** The files whose change can move a Go workspace's module graph, so a run checks every module (R10.4). */
const GO_GRAPH_FILES: ReadonlySet<string> = new Set(['go.work', 'go.work.sum', 'go.mod']);

/**
 * The workspace modules a `--changed` run's paths touch (R10.4): each path's
 * module is the deepest `use` directory it lies under, and a path under none
 * is ignored. `null` means check every module, because a path changes the
 * module graph itself, `go.work`, `go.work.sum` or any `go.mod`, or may, as a
 * submodule that holds a module does. `moduleDirs` and `paths` are relative
 * to the workspace root and `/`-separated, with `.` for the root.
 */
export function changedGoModules(moduleDirs: readonly string[], paths: readonly string[]): Set<number> | null {
  const movesGraph = (path: string): boolean => GO_GRAPH_FILES.has(path.split('/').at(-1) ?? '') || moduleDirs.some((dir) => isWithin(dir, path));
  if (paths.some(movesGraph)) return null;
  const changed = new Set<number>();
  for (const path of paths) {
    const owner = moduleDirs
      .map((dir, i) => ({ dir, i }))
      .filter(({ dir }) => isWithin(path, dir))
      .toSorted((a, b) => depthOf(b.dir) - depthOf(a.dir))[0];
    if (owner !== undefined) changed.add(owner.i);
  }
  return changed;
}

/**
 * The changed paths under `root`, made relative to it, from paths relative to
 * the repo root. One that holds `root` reads as `.`, the whole of it.
 */
export function pathsUnder(paths: readonly string[], root: string): string[] {
  if (root === '.') return [...paths];
  return paths.flatMap((path) => {
    if (isWithin(root, path)) return ['.'];
    return isWithin(path, root) ? [path.slice(root.length + 1)] : [];
  });
}

/** Why a Go check sits out a `--changed` run that touched no module under `root`. */
export function noGoModuleChangedReason(root: string): string {
  return `no Go module changed under ${root}`;
}
