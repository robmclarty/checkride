/**
 * Baseline history for recovery: reconstruct recent committed states of
 * `checkride.baseline.json` so a clobbered file (a botched merge, an agent
 * resolving a conflict by deleting the "problem" lines) can be restored without
 * manual archaeology. Everything here is read-only toward git, through the
 * shared runner in `../git.ts` — recovery writes the file through
 * `writeBaseline`, never `git checkout`, so a restore lands as an ordinary
 * reviewable working-tree edit. `baseline diff` reads one committed state
 * through the same plumbing ({@link treeAt}).
 *
 * `git log --follow` is deliberately not used: the baseline's name and location
 * are fixed ({@link BASELINE_FILE}, or a named suite's file), so history beyond a rename boundary
 * would describe a different file — and a repo that renamed the baseline is not
 * running stock checkride anyway.
 */

import { dirname, relative, resolve } from 'node:path';

import { locatedSync, realPath, workTree } from '../contain.js';
import type { GitRunner } from '../git.js';
import { gitFailureError, realGit } from '../git.js';
import type { Baseline, Captured } from './store.js';
import { BASELINE_FILE, BASELINE_SCHEMA_VERSION, baselinesEqual, parseBaseline, withCaptured, withCounts } from './store.js';

/** At most this many distinct snapshots are presented from each list of commits — a small set to choose from. */
const MAX_SNAPSHOTS = 5;

/** Commits of file history walked when `--depth` is not given. */
export const DEFAULT_DEPTH = 25;

/** One commit that touched the baseline file. */
export type BaselineRevision = { sha: string; shortSha: string; date: string; author: string; subject: string };

export type Candidate =
  | { kind: 'snapshot'; rev: BaselineRevision; baseline: Baseline }
  | { kind: 'union'; baseline: Baseline; folded: number };

export type HistoryScan = {
  /** Union first (when it adds anything), then distinct snapshots newest-first, the current line's ahead of those on a side a merge left out. */
  candidates: Candidate[];
  /** Commits whose snapshot was actually examined (≤ the log's length). */
  walked: number;
  /** Short shas whose blob was unreadable or unparseable — skipped, never fatal. */
  skipped: string[];
  /** A shallow clone's log is truncated; said in the report, never an error. */
  shallow: boolean;
};

/**
 * Field/record separators keep `git log` parsing exact: a subject line may
 * contain anything printable, but never the unit or record separator bytes.
 */
const LOG_FORMAT = '%H%x1f%h%x1f%cI%x1f%an%x1f%s%x1e';

/**
 * The newest `depth` commits that touched any of `files`, each given from the
 * checkride root, where git runs and reads a pathspec from, unlike the path in
 * `git show <sha>:<path>`. Where a merge took one side's file whole, git
 * follows that side alone unless `flags` say otherwise. `--no-show-signature`
 * keeps `log.showSignature` from printing ahead of a record.
 */
async function touching(git: GitRunner, depth: number, files: readonly string[], ...flags: string[]): Promise<BaselineRevision[]> {
  const log = await git(['log', '-n', String(depth), ...flags, '--no-show-signature', `--format=${LOG_FORMAT}`, '--', ...files]);
  if (!log.ok) throw gitFailureError(log);
  return parseLog(log.stdout);
}

/**
 * The commits {@link touching} leaves out of `along`, on the side a merge
 * didn't take, which holds the entries a bad merge lost. The merges go too:
 * `--full-history` lists each one whose file differs from either parent's,
 * and a repo that merges often would spend the whole depth on them.
 */
async function leftOut(git: GitRunner, depth: number, files: readonly string[], along: readonly BaselineRevision[]): Promise<BaselineRevision[]> {
  const everySide = await touching(git, depth, files, '--full-history', '--no-merges');
  return everySide.filter(({ sha }) => !along.some((rev) => rev.sha === sha));
}

function parseLog(stdout: string): BaselineRevision[] {
  return stdout
    .split('\x1e')
    .map((record) => record.replace(/^\n/, ''))
    .filter((record) => record.length > 0)
    .map((record) => {
      const [sha = '', shortSha = '', date = '', author = '', subject = ''] = record.split('\x1f');
      return { sha, shortSha, date, author, subject };
    })
    .filter((rev) => rev.sha.length > 0);
}

/**
 * Where the baseline lives relative to the *git* root — in a monorepo the
 * checkride root is often a subdirectory, and `git show <sha>:<path>` resolves
 * `<path>` from the repository root, not from cwd.
 */
async function locate(git: GitRunner, file: string, command?: string): Promise<{ path: string; shallow: boolean }> {
  const result = await git(['rev-parse', '--show-toplevel', '--show-prefix', '--is-shallow-repository']);
  if (!result.ok) throw gitFailureError(result, command);
  const [, prefix = '', shallowWord = ''] = result.stdout.split('\n');
  return { path: `${prefix}${file}`, shallow: shallowWord.trim() === 'true' };
}

const DIFF_COMMAND = 'baseline diff';

/** The tree committed at a ref: the commit it named, and `read`, the text of a file in it, relative to the checkride root, or `null` when the commit has none. */
export type TreeAtRef = { sha: string; read: (file: string) => Promise<string | null> };

/**
 * The tree committed at `ref`, for `baseline diff`. A ref that names no
 * commit is an error, while a commit without a file is not (it reads as
 * `null`), so the two are told apart by listing the tree rather than by
 * matching `git show`'s wording.
 */
export async function treeAt(git: GitRunner, ref: string): Promise<TreeAtRef> {
  // A leading dash would reach git as an option, never as a ref.
  if (ref.startsWith('-')) throw new Error(`${DIFF_COMMAND}: '${ref}' is not a ref`);
  const located = await locate(git, '', DIFF_COMMAND);
  const resolved = await git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  if (!resolved.ok && resolved.error !== 'failed') throw gitFailureError(resolved, DIFF_COMMAND);
  if (!resolved.ok) throw new Error(`${DIFF_COMMAND}: '${ref}' does not name a commit`);
  const sha = resolved.stdout.trim();
  const read = async (file: string): Promise<string | null> => {
    const path = `${located.path}${file}`;
    const listed = await git(['ls-tree', '--full-tree', '--name-only', sha, '--', path]);
    if (!listed.ok) throw gitFailureError(listed, DIFF_COMMAND);
    if (listed.stdout.trim().length === 0) return null;
    const show = await git(['show', `${sha}:${path}`]);
    if (!show.ok) throw gitFailureError(show, DIFF_COMMAND);
    return show.stdout;
  };
  return { sha, read };
}

/** `text`, a baseline file as `ref` committed it, parsed: `null` for a commit without it, and an error for one that can't be parsed. */
export function parsedAt(text: string | null, file: string, ref: string): Baseline | null {
  if (text === null) return null;
  const baseline = parseBaseline(text);
  // Diffing against it as empty would report every current key as added and pass a mangled file off as a clean history.
  if (baseline === null) throw new Error(`${DIFF_COMMAND}: ${file} at ${ref} can't be parsed, or comes from a newer checkride`);
  return baseline;
}

/** What a walk of a baseline's commits found. */
type Walk = {
  snapshots: Extract<Candidate, { kind: 'snapshot' }>[];
  /** Every parsed state, duplicates included — what the union folds. */
  parsed: Baseline[];
  skipped: string[];
  walked: number;
};

/**
 * Whether two baselines grandfather the same findings, their keys and their
 * counts, whatever each records about how they were captured: a snapshot that
 * differs only there restores nothing, so recovery never offers it.
 */
function sameKeys(a: Baseline, b: Baseline): boolean {
  return baselinesEqual(debtOf(a), debtOf(b));
}

/** What a baseline grandfathers, its keys and their counts, without how they were captured. */
function debtOf(baseline: Baseline): Baseline {
  return { schema_version: baseline.schema_version, slots: baseline.slots, ...withCounts(baseline.counts) };
}

/** Is this state worth presenting — different from current and from everything kept? */
function isNewState(baseline: Baseline, current: Baseline | null, kept: Walk['snapshots']): boolean {
  if (current !== null && sameKeys(baseline, current)) return false;
  return !kept.some((s) => sameKeys(s.baseline, baseline));
}

/** One commit's baseline, or `null` for a commit whose copy is missing or can't be parsed. */
type SnapshotAt = (sha: string) => Promise<Baseline | null>;

/** Walk `revisions` into `walk`, up to {@link MAX_SNAPSHOTS} states no earlier commit there held. */
async function walkSnapshots(walk: Walk, snapshot: SnapshotAt, revisions: readonly BaselineRevision[], current: Baseline | null): Promise<void> {
  const enough = walk.snapshots.length + MAX_SNAPSHOTS;
  for (const rev of revisions) {
    if (walk.snapshots.length >= enough) break;
    walk.walked += 1;
    // oxlint-disable-next-line no-await-in-loop -- sequential on purpose: the early-stop above only saves `git show` calls if they run one at a time.
    const baseline = await snapshot(rev.sha);
    if (baseline === null) {
      walk.skipped.push(rev.shortSha);
      continue;
    }
    walk.parsed.push(baseline);
    if (isNewState(baseline, current, walk.snapshots)) walk.snapshots.push({ kind: 'snapshot', rev, baseline });
  }
}

/**
 * A baseline spread over more than one file, as {@link collectCandidates}
 * walks it: the other `files` whose commits count, each relative to the
 * checkride root, and `snapshot`, which reads every file a commit holds as
 * one baseline. This module reads one file; the caller knows the rest.
 */
export type SpreadHistory = { files: readonly string[]; snapshot: SnapshotAt };

/**
 * Walk the baseline file's recent commits and reconstruct a small candidate
 * set: each *distinct* historical state (a run of identical states keeps its
 * newest sha; states identical to `current` offer nothing and are dropped),
 * plus one synthesized union of everything walked. The current line is walked
 * first, then the commits on a side a merge left out, each stopping early once
 * it adds {@link MAX_SNAPSHOTS} distinct snapshots.
 *
 * The union is generous by construction and safe for the same reason: a
 * resurrected key that is stale gets pruned by the ratchet on the next full
 * green run, while a missing key is exactly the disease being cured. A blob
 * that fails {@link parseBaseline} is skipped and counted, never fatal — a
 * mangled historical copy must not block recovering from a mangled current one.
 */
export async function collectCandidates(git: GitRunner, current: Baseline | null, depth: number, file: string = BASELINE_FILE, spread?: SpreadHistory): Promise<HistoryScan> {
  const located = await locate(git, file);
  const files = [file, ...(spread?.files ?? [])];
  const along = await touching(git, depth, files);
  const beside = await leftOut(git, depth, files, along);
  const one: SnapshotAt = async (sha) => {
    const show = await git(['show', `${sha}:${located.path}`]);
    return show.ok ? parseBaseline(show.stdout) : null;
  };
  const walk: Walk = { snapshots: [], parsed: [], skipped: [], walked: 0 };
  await walkSnapshots(walk, spread?.snapshot ?? one, along, current);
  await walkSnapshots(walk, spread?.snapshot ?? one, beside, current);

  const union = unionBaselines(current === null ? walk.parsed : [current, ...walk.parsed]);
  const unionAddsAnything = current === null ? walk.parsed.length > 0 : !sameKeys(union, current);
  const candidates: Candidate[] = [
    ...(unionAddsAnything ? [{ kind: 'union' as const, baseline: union, folded: walk.parsed.length }] : []),
    ...walk.snapshots,
  ];
  return { candidates, walked: walk.walked, skipped: walk.skipped, shallow: located.shallow };
}

/** Git tracks a symlink's text separately from the contents recovery would replace. */
export async function baselinesDirty(git: GitRunner, cwd: string, files: readonly string[]): Promise<boolean> {
  const root = workTree(cwd);
  const base = realPath(cwd);
  const paths = new Set(files);
  for (const file of files) {
    const at = locatedSync(root, resolve(cwd, file));
    if (typeof at === 'string' || at.inside === resolve(base, file)) continue;
    if (workTree(dirname(at.inside)).real !== root.real) return true;
    paths.add(relative(base, at.inside));
  }
  // Include ignored files too. A local copy that Git will never save is
  // exactly the one an exact recovery must leave alone.
  const specs = [...paths].map((path) => `:(icase,literal)${path}`);
  const result = await git(['status', '--porcelain', '--ignored', '--untracked-files=all', '--', ...specs]);
  if (!result.ok) throw gitFailureError(result);
  return result.stdout.trim().length > 0;
}

/**
 * Per-slot key union of every part, canonical (sorted slots and keys), with
 * each check's capture record from the first part that has one: callers put
 * the current file first, so recovering keys never rewrites how the current
 * ones were captured. Counts follow the same rule ({@link unionCounts}).
 */
export function unionBaselines(parts: readonly Baseline[]): Baseline {
  const slots = unionSlots(parts);
  return { schema_version: BASELINE_SCHEMA_VERSION, slots, ...withCaptured(firstCaptured(parts)), ...withCounts(unionCounts(parts, slots)) };
}

/** Every part's keys, per slot, deduplicated and sorted, slots sorted too. */
function unionSlots(parts: readonly Baseline[]): Record<string, string[]> {
  const merged = new Map<string, Set<string>>();
  for (const part of parts) {
    for (const [slot, keys] of Object.entries(part.slots)) {
      const set = merged.get(slot) ?? new Set<string>();
      for (const key of keys) set.add(key);
      merged.set(slot, set);
    }
  }
  const slots: Record<string, string[]> = {};
  for (const slot of [...merged.keys()].toSorted()) slots[slot] = [...(merged.get(slot) ?? [])].toSorted();
  return slots;
}

/**
 * The union's counts: a check is counted when the first part that holds a key
 * of it counts it, and each of its keys takes its count from the first part
 * that holds the key and counts the check, or one. So a recovered key never
 * raises how many findings a current key grandfathers, and a key restored
 * from a part that didn't count its check grandfathers one, failing closed.
 */
function unionCounts(parts: readonly Baseline[], slots: Readonly<Record<string, string[]>>): Record<string, Record<string, number>> {
  const counts: Record<string, Record<string, number>> = {};
  for (const [check, keys] of Object.entries(slots)) {
    const first = parts.find((part) => (part.slots[check]?.length ?? 0) > 0);
    if (first?.counts?.[check] === undefined) continue;
    counts[check] = {};
    for (const key of keys) {
      const n = firstCount(parts, check, key);
      if (n !== undefined) counts[check][key] = n;
    }
  }
  return counts;
}

/** `key`'s count from the first of `parts` that holds it and counts its check, or `undefined` for one. */
function firstCount(parts: readonly Baseline[], check: string, key: string): number | undefined {
  return parts.find((part) => part.counts?.[check] !== undefined && part.slots[check]?.includes(key) === true)?.counts?.[check]?.[key];
}

/** Each check's capture record from the first of `parts` that has one. */
function firstCaptured(parts: readonly Baseline[]): Record<string, Captured> {
  const captured: Record<string, Captured> = {};
  for (const part of parts) {
    for (const [check, entry] of Object.entries(part.captured_with ?? {})) captured[check] ??= entry;
  }
  return captured;
}

/** What the red-run probe found: `matched` of `total` new keys were grandfathered at `shortSha`. */
export type HistoricalHint = { matched: number; total: number; shortSha: string };

/** The probe's whole budget — a hint must never make a red run noticeably slower. */
const HINT_BUDGET_MS = 750;
const HINT_LOG_DEPTH = 5;
const HINT_SNAPSHOTS = 3;

/** Resolves `null` when the budget expires; unref'd so it never holds the process open. */
function budget(ms: number): Promise<null> {
  return new Promise((resolve) => {
    setTimeout(() => resolve(null), ms).unref();
  });
}

/** Probe the current line first, so a repo whose other sides take too long to list still gets the hint it can. */
async function probeHistory(git: GitRunner, newKeys: readonly string[], file: string): Promise<HistoricalHint | null> {
  const { path } = await locate(git, file);
  const along = await touching(git, HINT_LOG_DEPTH, [file]);
  return (await probeCommits(git, newKeys, path, along)) ?? probeCommits(git, newKeys, path, await leftOut(git, HINT_LOG_DEPTH, [file], along));
}

/** The newest of `revisions`, of the first {@link HINT_SNAPSHOTS}, whose baseline at `path` grandfathered any of `newKeys`. */
async function probeCommits(git: GitRunner, newKeys: readonly string[], path: string, revisions: readonly BaselineRevision[]): Promise<HistoricalHint | null> {
  const keys = new Set(newKeys);
  for (const rev of revisions.slice(0, HINT_SNAPSHOTS)) {
    // oxlint-disable-next-line no-await-in-loop -- at most three probes, and the newest match wins — later shows are only paid for when earlier ones miss.
    const show = await git(['show', `${rev.sha}:${path}`]);
    const baseline = show.ok ? parseBaseline(show.stdout) : null;
    if (baseline === null) continue;
    const grandfathered = new Set(Object.values(baseline.slots).flat());
    const matched = [...keys].filter((k) => grandfathered.has(k)).length;
    if (matched > 0) return { matched, total: newKeys.length, shortSha: rev.shortSha };
  }
  return null;
}

/** What {@link historicalHint} takes beyond the keys: an injected `git`, its time budget, and the baseline file whose history it reads. */
type HintOptions = { git?: GitRunner; budgetMs?: number; file?: string };

/**
 * The red-run detection probe: were these "new" findings grandfathered in a
 * recent committed baseline? The difference between "a wall of new debt" and
 * "a merge dropped baseline entries" is a diagnosis the run output alone
 * cannot make. Strictly best-effort: the whole probe races a
 * {@link HINT_BUDGET_MS} budget, its git children carry the same short
 * timeout, and any failure — git absent, not a repository, shallow miss,
 * mangled blobs — resolves to `null`, never a thrown error or a slow run.
 */
export async function historicalHint(
  cwd: string,
  newKeys: readonly string[],
  { git, budgetMs = HINT_BUDGET_MS, file = BASELINE_FILE }: HintOptions = {},
): Promise<HistoricalHint | null> {
  if (newKeys.length === 0) return null;
  try {
    return await Promise.race([probeHistory(git ?? realGit(cwd, budgetMs), newKeys, file), budget(budgetMs)]);
  } catch {
    return null;
  }
}

/**
 * How many findings a key both copies hold grandfathers in each: its count,
 * or `null` in a check captured before counts, which grandfathers any number.
 */
export type Recount = { from: number | null; to: number | null };

/** What applying `to` over `from` changes, per slot: keys gained, keys lost, and keys kept whose count changed. */
export type BaselineDelta = {
  restored: Record<string, string[]>;
  absent: Record<string, string[]>;
  recounted: Record<string, Record<string, Recount>>;
  restoredCount: number;
  absentCount: number;
  recountedCount: number;
};

/**
 * `restored` is what an apply adds; `absent` is what only an `--exact` apply
 * would drop (the default union write never removes a key, so its `absent` side
 * is empty by construction — the renderer still shows it so `--exact`'s cost is
 * visible before it is paid).
 */
export function diffBaselines(from: Baseline | null, to: Baseline): BaselineDelta {
  const delta: BaselineDelta = { restored: {}, absent: {}, recounted: {}, restoredCount: 0, absentCount: 0, recountedCount: 0 };
  const slots = new Set([...Object.keys(from?.slots ?? {}), ...Object.keys(to.slots)]);
  for (const slot of [...slots].toSorted()) addSlotDelta(delta, from, to, slot);
  return delta;
}

/** Fold one slot's keys gained, lost and recounted between `from` and `to` into `delta`. */
function addSlotDelta(delta: BaselineDelta, from: Baseline | null, to: Baseline, slot: string): void {
  const fromKeys = new Set(from?.slots[slot] ?? []);
  const toKeys = new Set(to.slots[slot] ?? []);
  const gained = [...toKeys].filter((k) => !fromKeys.has(k)).toSorted();
  const lost = [...fromKeys].filter((k) => !toKeys.has(k)).toSorted();
  const recounts = from === null ? {} : recountsOf(from, to, slot, [...toKeys].filter((k) => fromKeys.has(k)).toSorted());
  if (gained.length > 0) delta.restored[slot] = gained;
  if (lost.length > 0) delta.absent[slot] = lost;
  if (Object.keys(recounts).length > 0) delta.recounted[slot] = recounts;
  delta.restoredCount += gained.length;
  delta.absentCount += lost.length;
  delta.recountedCount += Object.keys(recounts).length;
}

/** Each of `kept`, the keys both copies hold for `slot`, whose count differs between them. */
function recountsOf(from: Baseline, to: Baseline, slot: string, kept: readonly string[]): Record<string, Recount> {
  const recounts: Record<string, Recount> = {};
  for (const key of kept) {
    const recount = { from: countOf(from, slot, key), to: countOf(to, slot, key) };
    if (recount.from !== recount.to) recounts[key] = recount;
  }
  return recounts;
}

/** How many findings `baseline` grandfathers under a key it holds: its count, one, or `null` for any number. */
function countOf(baseline: Baseline, slot: string, key: string): number | null {
  const counts = baseline.counts?.[slot];
  return counts === undefined ? null : (counts[key] ?? 1);
}
