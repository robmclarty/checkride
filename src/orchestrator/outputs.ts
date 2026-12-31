/**
 * Reserve a run's outputs before any check starts. Checkride owns its suite
 * directory. A directory a caller points it at can also hold source files,
 * so a name in an adapter alone is never evidence that a file there is ours.
 * So can the directory a linked `.check` leads to, where no file git tracks is
 * ours.
 */

import { lstatSync } from 'node:fs';
import { join, relative } from 'node:path';

import type { Adapter } from '../adapters.js';
import type { SummaryRead } from '../artifacts/index.js';
import { assertOutputDirectory, isArtifactName, readSummary, SNIPPETS_DIR, SUITES_DIR, SUMMARY_FILE } from '../artifacts/index.js';
import type { ResolvedCheck } from '../config.js';
import { assertUnlinked, hasMarker, realPath, workTree, writablePath } from '../contain.js';
import { DIGEST_FILE, writeDigest } from '../digest/index.js';
import { realGit, trackedBelow } from '../git.js';
import { isRecord } from '../json.js';
import { isAvailableUnder } from '../launch/index.js';
import { suiteOutDir } from '../suite.js';
import type { RunContext } from './context.js';
import type { Place } from './place.js';
import { placeOf } from './place.js';
import type { ArtifactStamp, Summary } from './types.js';

/** An inventory is needed only when the directory can hold files from other sources, and git doesn't say which those are. */
type Outputs = { read: SummaryRead; owned: Map<string, ArtifactStamp> | null; tracked: ReadonlyMap<string, string> | null };

/** Files that belong to the run as a whole or to the Stop hook. */
const RESERVED = new Set([SUMMARY_FILE, DIGEST_FILE, '.dirty', SNIPPETS_DIR, SUITES_DIR]);

/** A nested report cannot claim a directory that belongs to a suite or the gate. */
function assertSlotFile(name: string, prefix: string, slot: string): void {
  const [top = ''] = (prefix + name).split('/');
  if (!isArtifactName(name) || RESERVED.has(top.toLowerCase())) {
    throw new Error(`refusing to use ${name} as output for ${slot}: expected a file inside the output directory separate from the run's own files`);
  }
}

/**
 * What a slot might write, relative to its own directory. Include the
 * conventional JSON that vitest and jest write directly through `{out}`.
 * A slot named `summary` never gets to clear the run's index.
 */
function slotFiles(adapter: Adapter, place: Place): string[] {
  const slot = adapter.slot;
  const names = new Set([`${slot}.stdout.txt`, `${slot}.stderr.txt`, `${slot}.json`]);
  if (place.prefix === '' && slot.toLowerCase() === 'summary' && !writesReport(adapter)) names.delete(`${slot}.json`);
  if (adapter.outputFile) names.add(adapter.outputFile);
  for (const name of names) assertSlotFile(name, place.prefix, slot);
  return [...names];
}

/** Test runners using --outputFile write the conventional JSON themselves. */
function writesReport(adapter: Adapter): boolean {
  return adapter.args.some((arg) => arg.endsWith(`{out}/${adapter.slot}.json`));
}

/** Check the directory entries checkride hands to built-in tools, including their caches. */
function toolDirectories(out: string, place: Place, adapter: Adapter): void {
  if (adapter.name === 'trivy-config') assertUnlinked(out, join(place.dir, 'trivy-cache'), 'directory');
  if (adapter.name === 'cargo-mutants') assertUnlinked(out, join(place.dir, 'mutants.out'), 'directory');
}

/** Recheck the whole path immediately before clearing the slot. */
export function checkDestinations(ctx: RunContext, place: Place, adapter: Adapter): string[] {
  assertOutputDirectory(ctx.cwd, ctx.out);
  toolDirectories(ctx.out, place, adapter);
  return slotFiles(adapter, place).map((file) => destination(ctx, place.prefix + file));
}

/** Record only files still at their original, unlinked paths. Never follow a name from a summary. */
function stamp(out: string, file: string): ArtifactStamp | null {
  if (!isArtifactName(file)) return null;
  try {
    assertUnlinked(out, file);
    const entry = lstatSync(join(out, file), { throwIfNoEntry: false });
    return entry?.isFile() ? { file, size: entry.size, mtime_ms: entry.mtimeMs } : null;
  } catch {
    return null;
  }
}

/** Older summaries list potential names, including outputs that a check never produced. Trust only observed files. */
function previousFile(out: string, item: unknown): ArtifactStamp | null {
  if (!isRecord(item) || typeof item['file'] !== 'string' || item['file'] === SUMMARY_FILE) return null;
  const now = stamp(out, item['file']);
  return now && now.size === item['size'] && now.mtime_ms === item['mtime_ms'] ? now : null;
}

/** The index must itself be a readable checkride summary of the same age. */
function unchanged(out: string, read: SummaryRead): Map<string, ArtifactStamp> {
  const owned = new Map<string, ArtifactStamp>();
  if (read.state !== 'ok') return owned;
  const index = stamp(out, SUMMARY_FILE);
  if (!index || index.mtime_ms !== read.mtimeMs) return owned;
  owned.set(index.file, index);
  const prior: unknown = read.summary.artifacts;
  if (!Array.isArray(prior)) return owned;
  for (const item of prior) {
    const now = previousFile(out, item);
    if (now) owned.set(now.file, now);
  }
  return owned;
}

/**
 * The files git tracks where a symlink leads to the suite's own directory:
 * each one's name there, in lower case as a filesystem that ignores case finds
 * it, and its real path from `cwd`. `.check` may link to `src`, and those
 * files are the repo's. The rest there stays checkride's: a run that was
 * killed records no inventory, and mustn't stop the next one. `null` when git
 * can't say, and for a directory of another repository, such as a submodule's.
 */
async function trackedThere({ cwd, suite, out }: RunContext): Promise<ReadonlyMap<string, string> | null> {
  const real = realPath(cwd);
  const at = writablePath(cwd, out, 'directory');
  const top = workTree(cwd).real;
  if (at === suiteOutDir(real, suite) || !hasMarker(join(top, '.git'))) return new Map();
  const files = workTree(at).real === top ? await trackedBelow(realGit(top), relative(top, at)) : null;
  return files && new Map(files.map((file) => [file.toLowerCase(), relative(real, join(at, file))]));
}

/** Does an output still match what checkride saw when it last wrote it? */
function matches(now: { size: number; mtimeMs: number }, previous?: ArtifactStamp): boolean {
  return previous !== undefined && now.size === previous.size && now.mtimeMs === previous.mtime_ms;
}

/** Recheck at the point of use. A check can change a file between preflight and the next wave. */
export function destination(ctx: RunContext, file: string): string {
  assertUnlinked(ctx.out, file);
  const path = join(ctx.out, file);
  if (ctx.owned) {
    const now = lstatSync(path, { throwIfNoEntry: false });
    if (now && !matches(now, ctx.owned.get(file))) {
      throw new Error(`refusing to replace ${path}: this file does not match a previous checkride output. Choose a dedicated --out directory, or remove the file if it is an old report.`);
    }
  }
  return path;
}

/** Only the writer acquires ownership, just after the write. */
export function recordOutput(ctx: RunContext, file: string): void {
  if (!ctx.owned) return;
  const now = stamp(ctx.out, file);
  if (now) ctx.owned.set(file, now);
}

/** Include a test runner's direct report when it produced one. */
export function recordReport(ctx: RunContext, place: Place, adapter: Adapter): void {
  assertOutputDirectory(ctx.cwd, ctx.out);
  if (writesReport(adapter)) recordOutput(ctx, `${place.prefix}${adapter.slot}.json`);
}

/** The path of every file the run can write or clear, each one checked. */
function destinations(ctx: RunContext, selected: readonly ResolvedCheck[], digest: boolean): string[] {
  const paths = [destination(ctx, SUMMARY_FILE)];
  if (digest) paths.push(destination(ctx, DIGEST_FILE));
  for (const check of selected) {
    if (check.skip || !check.adapter) continue;
    const place = placeOf(check, ctx);
    if (isAvailableUnder(check.adapter.command, check.adapter.args, place.pm)) paths.push(...checkDestinations(ctx, place, check.adapter));
  }
  return paths;
}

/** Check every destination before clearing even the first file, including for a concurrent run. */
export async function prepareOutputs(base: RunContext, selected: readonly ResolvedCheck[], digest: boolean): Promise<Outputs> {
  assertOutputDirectory(base.cwd, base.out);
  const read = await readSummary(base.out);
  const own = base.out === suiteOutDir(base.cwd, base.suite);
  const tracked = own ? await trackedThere(base) : null;
  const owned = tracked ? null : unchanged(base.out, read);
  for (const path of destinations({ ...base, owned }, selected, digest)) {
    const file = tracked?.get(relative(base.out, path).toLowerCase());
    if (file !== undefined) {
      throw new Error(`refusing to replace ${path}: a symlink leads there, and git tracks ${file}. Point the symlink at a directory of its own, or run git rm --cached on that file if it is an old report.`);
    }
  }
  return { read, owned, tracked };
}

/** Carry only unchanged files across partial runs, ordered independently of the checks' completion order. */
function inventory({ out, owned }: RunContext): Pick<Summary, 'artifacts'> {
  if (!owned) return {};
  const artifacts = [...owned.keys()].toSorted().flatMap((file) => previousFile(out, owned.get(file)) ?? []);
  return artifacts.length === 0 ? {} : { artifacts };
}

/** Finish the digest before recording what survived, then publish the summary last. */
export async function finishOutputs(ctx: RunContext, requested: boolean, digest: string | null): Promise<{ index: string; files: Pick<Summary, 'artifacts'> }> {
  assertOutputDirectory(ctx.cwd, ctx.out);
  const index = destination(ctx, SUMMARY_FILE);
  if (requested) {
    destination(ctx, DIGEST_FILE);
    await writeDigest(ctx.out, digest);
    if (digest !== null) recordOutput(ctx, DIGEST_FILE);
  }
  return { index, files: inventory(ctx) };
}
