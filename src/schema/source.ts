/**
 * Which libraries a run of this process validates with: the standalone
 * binary's bundled copies, or the install of the repo it runs in, as this
 * checkride's runtime names it. The run and `doctor` each take the source
 * from here and hand it on.
 */

import { runtime } from '../channel.js';
import type { LibrarySource } from './libraries.js';
import { bundledSource, repoSource } from './libraries.js';

/** Each place libraries are loaded from, as the source that loads them for a run in `repo`. */
const SOURCES: Record<LibrarySource['label'], (repo: string) => LibrarySource> = {
  repo: repoSource,
  bundled: () => bundledSource(),
};

/**
 * Why a `--static-only` run skips the slot when its libraries are the repo's
 * own, or `null` when they are the binary's bundled copies. Validating loads
 * the library into this process, and a library under the repo's
 * `node_modules` is the repo's code: a checkout that committed one, or
 * aliased the name to another package, would run it in the reader's process,
 * which is what `--static-only` promises not to do.
 */
export function staticLibrariesSkip(source: LibrarySource): string | null {
  return source.label === 'repo' ? "static-only: validates with libraries loaded from the repo's node_modules" : null;
}

/** The source a run in `repo` reads its libraries from. */
export function schemaLibrarySource(repo: string): LibrarySource {
  return SOURCES[runtime().libraries](repo);
}
