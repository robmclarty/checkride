/**
 * Filesystem helpers shared by the per-harness hook writers.
 *
 * Every write `agent-setup` makes is idempotent — a second run must report
 * `changed: false` for every file — so the writers never write blind: they read
 * first, compare, and only then touch the disk. `dryRun` computes the same
 * result without writing anything. A file is read and written where it really
 * is, so a link to one the repo keeps elsewhere stays a link.
 */

import { mkdir, readFile, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { writeFileAtomic } from '../atomic.js';
import { writablePath } from '../contain.js';
import { errorMessage } from '../errors.js';
import { inStyleOf, isRecord } from '../json.js';

/**
 * One file a hook writer produced, and whether this run actually changed it.
 * `removed` marks a deletion, so a caller reporting the run can tell a file that
 * was written from one that was taken away — both are changes.
 */
export type HookFile = { path: string; changed: boolean; removed?: boolean };

/** Read a file setup may replace. An unreadable file must never look absent to a writer. */
export async function readSetupFile(cwd: string, rel: string): Promise<string | null> {
  const path = writablePath(cwd, rel);
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (isRecord(error) && error['code'] === 'ENOENT') return null;
    throw error;
  }
}

/** Write `content` to `cwd/rel`, creating its directories. */
async function writeSetupFile(cwd: string, rel: string, content: string, mode?: number): Promise<void> {
  const path = writablePath(cwd, rel);
  await mkdir(dirname(path), { recursive: true });
  await writeFileAtomic(path, content, mode);
}

/** Write `content` to `cwd/rel` (creating directories) unless it already matches. */
export async function putFile(
  cwd: string,
  rel: string,
  content: string,
  opts: { dryRun: boolean; executable?: boolean },
): Promise<HookFile> {
  const changed = (await readSetupFile(cwd, rel)) !== content;
  if (changed && !opts.dryRun) await writeSetupFile(cwd, rel, content, opts.executable ? 0o755 : undefined);
  return { path: rel, changed };
}

/**
 * Delete `cwd/rel` if it is there. Reports `changed: true` only when a file was
 * actually removed, so a second removal is the no-op every other write here is.
 * Where `cwd/rel` is a link itself, the link goes and what it names stays.
 */
export async function dropFile(
  cwd: string,
  rel: string,
  opts: { dryRun: boolean },
): Promise<HookFile> {
  const changed = (await readSetupFile(cwd, rel)) !== null;
  if (changed && !opts.dryRun) await rm(join(cwd, rel), { force: true });
  return { path: rel, changed, removed: true };
}

type Settings<T> = { current: T | undefined; raw: string | null };

/**
 * The JSON config at `cwd/rel` and its original text. A
 * file that is not JSON is named in the error, so a consumer sees `invalid
 * .claude/settings.json: <reason>` instead of a bare `SyntaxError` stack
 * (mirrors `invalidConfig` in `config.ts`).
 */
export async function readJson<T>(cwd: string, rel: string): Promise<Settings<T>> {
  const raw = await readSetupFile(cwd, rel);
  if (raw === null) return { current: undefined, raw };
  try {
    return { current: JSON.parse(raw), raw };
  } catch (err) {
    throw new Error(`invalid ${rel}: ${errorMessage(err)}`, { cause: err });
  }
}

/**
 * Merge `next` into the JSON config at `cwd/rel` and write it back when what it
 * says changed. The file keeps the layout its formatter gave it ({@link inStyleOf}),
 * and one laid out another way is no change. `merge` receives the parsed file —
 * or `undefined` when there is none — and returns the merged value; it must be
 * idempotent.
 *
 * `skipIfMissing` suppresses creating the file at all: a run that only *removes*
 * hooks has nothing to say to a repo that never had that harness configured, and
 * writing `{}` into a `.claude/settings.json` that did not exist would be a
 * confusing way to say "nothing to remove".
 *
 * A malformed file is named in the error (see {@link readJson}).
 */
export async function putJson<T>(
  cwd: string,
  rel: string,
  merge: (current?: T) => T,
  opts: { dryRun: boolean; skipIfMissing?: boolean },
): Promise<HookFile> {
  const { current, raw } = await readJson<T>(cwd, rel);
  if (raw === null && opts.skipIfMissing === true) return { path: rel, changed: false };
  // Taken first, since a merge may write into the value it's handed.
  const before = JSON.stringify(current);
  const next = merge(current);
  const changed = JSON.stringify(next) !== before;
  if (changed && !opts.dryRun) await writeSetupFile(cwd, rel, inStyleOf(raw ?? '\n', next));
  return { path: rel, changed };
}
