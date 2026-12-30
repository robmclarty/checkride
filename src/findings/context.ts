/**
 * What a parser reads a check's output in, built the one way for a run, a
 * capture, the digest and `checkride/findings`, so they agree on which
 * findings can fail the check.
 */

import { join } from 'node:path';

import { locatedSync, repoRoot } from '../contain.js';
import { keysOf, parseRecord } from '../json.js';
import { readText } from '../read.js';
import type { PathBase } from './paths.js';
import { upward } from './read.js';
import type { Argv, ParseContext } from './types.js';

/** The package managers whose `run <name>` runs a tool the package installed where no script has that name. */
const RUNS_TOOLS: ReadonlySet<string> = new Set(['yarn', 'bun']);

/**
 * `argv` without yarn's or bun's `run` where it runs a tool rather than a
 * script, so the flags after it read as the tool's own. A `package.json` that
 * can't be read might hold the script, so there `run` stays.
 */
function direct(argv: readonly string[], root: string | undefined, read: NonNullable<ParseContext['read']>): Argv {
  const at = RUNS_TOOLS.has(argv[0] ?? '') ? argv.indexOf('run') : -1;
  const name = at === -1 ? undefined : argv.slice(at + 1).find((arg) => !arg.startsWith('-'));
  if (name === undefined) return argv;
  const manifest = parseRecord(upward(root, ['package.json']).map(read).find((text) => text !== null) ?? null);
  return manifest === null || keysOf(manifest['scripts']).includes(name) ? argv : argv.toSpliced(at, 1);
}

/**
 * The context of a check that ran `argv`, its paths named from `base`. Where
 * that names the repo root, `read` reads a file by its path from the check's
 * root, and only one that is really inside the repo: a config names the files
 * it extends, and no config is trusted to name one elsewhere.
 */
export function contextOf(argv: Argv, { root, repoRoot: repo }: PathBase): ParseContext {
  if (repo === undefined) return { argv, root };
  const read = (path: string): string | null => {
    const found = locatedSync(repoRoot(repo), join(repo, root ?? '', path));
    return typeof found === 'string' ? null : readText(found.inside);
  };
  return { argv: argv && direct(argv, root, read), root, repoRoot: repo, read };
}
