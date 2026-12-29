/**
 * `target add` (R7.4) as a change to a config, without reading or writing a
 * file: the target it declares, and, for a repo that declares none yet, the
 * conversion that names the implicit target. `--discover` reuses the
 * conversion in memory.
 *
 * A repo without `targets` is one implicit target at its root. Declaring a
 * target ends that mode, so the implicit target becomes an explicit one named
 * `app` (or `--root-name`), rooted at `.`, which keeps checking what it
 * checked: the top-level entries for target-scope slots move into its own
 * `checks`, where they keep applying to it alone, and its baseline entries
 * move from `lint` to `app:lint`. Their keys already name paths from the repo
 * root, which is its root, so they still match the findings they masked.
 *
 * A root that marks no pack is checked as ts only by default, and when it
 * checks nothing of its own, making it a ts target would only block a later
 * ts target below it, since two can't nest. So an unmarked root becomes a
 * target only when an entry of its picks a tool; otherwise the added target
 * stands alone, and the top-level entries, which can only switch a slot off
 * or tune it, stay where they are.
 */

import { isRecord } from '../json.js';
import { packNamed } from '../packs/index.js';
import { isWithin } from './markers.js';
import { declaresTargets, normalizeRoot } from './resolve.js';

/** A target as the config declares it. */
export type TargetEntry = { lang: string; root: string; checks?: Record<string, unknown> };

/** What a conversion or an addition changes. */
export type TargetChange = {
  /** The config to write. */
  config: Record<string, unknown>;
  /** Baseline entries to rename, by their old name, to their new one. */
  renames: ReadonlyMap<string, string>;
  /** What changed, one line each, as the command prints it. */
  changes: string[];
};

/** The target to add, by name. */
export type TargetToAdd = TargetEntry & { name: string };

/** How a conversion names the implicit target, and which slots it lifts. */
export type ConversionRules = {
  /** The name the implicit target takes, unless the added target takes it over. */
  rootName: string;
  /** The implicit target's pack (R2.1). */
  implicitPack: string;
  /** The target-scope slots, whose top-level entries the implicit target takes. */
  targetSlots: ReadonlySet<string>;
  /**
   * Whether the implicit target is one to keep: its root marks a pack
   * (R2.1), or, as `target add` reads it, it resolves a target-scope check
   * that runs a tool. Unmarked, it becomes a target only when a top-level
   * entry picks a tool.
   */
  marked: boolean;
};

/** The entries of `checks` that `keep` accepts, by name. */
function entriesOf(checks: Record<string, unknown>, keep: (name: string) => boolean): Record<string, unknown> {
  return Object.fromEntries(Object.entries(checks).filter(([name]) => keep(name)));
}

/**
 * `raw`, an implicit-mode config, with its implicit target named `name` and
 * rooted at `.`, of pack `lang`: the top-level entries for target-scope slots
 * move into the target's own `checks`, and its baseline entries take
 * `<name>:<slot>`. `extra` fills the target's checks the lifted entries leave.
 */
function liftImplicit(
  raw: Record<string, unknown>,
  target: { name: string; lang: string; extra?: Record<string, unknown> },
  targetSlots: ReadonlySet<string>,
): TargetChange {
  const { checks: rawChecks, targets: _none, ...rest } = raw;
  const checks = isRecord(rawChecks) ? rawChecks : {};
  const lifted = entriesOf(checks, (name) => targetSlots.has(name));
  const kept = entriesOf(checks, (name) => !targetSlots.has(name));
  const own = { ...target.extra, ...lifted };
  const entry: TargetEntry = { lang: target.lang, root: '.', ...(Object.keys(own).length > 0 ? { checks: own } : {}) };
  const config = { ...rest, targets: { [target.name]: entry }, ...(Object.keys(kept).length > 0 ? { checks: kept } : {}) };
  const renames = new Map([...targetSlots].map((slot) => [slot, `${target.name}:${slot}`]));
  const changes = [
    `targets.${target.name}: the repo's implicit ${target.lang} target, named and rooted at .`,
    ...Object.keys(lifted).map((slot) => `checks.${slot} moved to targets.${target.name}.checks.${slot}`),
  ];
  return { config, renames, changes };
}

/** How `--discover` names the implicit target's successor: the pack the root marks, and the slots its top-level entries fill. */
export type DiscoveryRules = Pick<ConversionRules, 'implicitPack' | 'targetSlots'>;

/**
 * `raw`, an implicit-mode config, with `proposed` declared (R13.2), in their
 * order. The proposed target at `.` of the root's pack takes the implicit
 * target over, as `target add` hands it over: the top-level entries for
 * target-scope slots move into its `checks`, and the baseline's entries take
 * its name. With no such target those entries go nowhere, so they're dropped,
 * each named in `dropped` and in `changes`, and nothing is renamed.
 */
export function liftDiscovered(
  raw: Record<string, unknown>,
  proposed: readonly TargetToAdd[],
  rules: DiscoveryRules,
): TargetChange & { dropped: string[] } {
  const heir = proposed.find((t) => t.root === '.' && t.lang === rules.implicitPack);
  const lifted = liftImplicit(raw, { name: heir?.name ?? '', lang: rules.implicitPack }, rules.targetSlots);
  const own = isRecord(lifted.config['targets']) ? lifted.config['targets'] : {};
  const targets = Object.fromEntries(proposed.map((t) => [t.name, t === heir ? own[t.name] : entryOf(t)]));
  const checks = isRecord(raw['checks']) ? raw['checks'] : {};
  const dropped = heir === undefined ? Object.keys(checks).filter((name) => rules.targetSlots.has(name)) : [];
  const added = proposed.filter((t) => t !== heir).flatMap(addedLines);
  const gone = dropped.map((slot) => `checks.${slot} dropped: no ${rules.implicitPack} target sits at the repo root to take it`);
  return {
    config: { ...lifted.config, targets },
    renames: heir === undefined ? new Map() : lifted.renames,
    changes: heir === undefined ? [...added, ...gone] : [...lifted.changes, ...added],
    dropped,
  };
}

/** The line that announces an added target's entry, and each check it names. */
function addedLines(target: TargetToAdd): string[] {
  const checks = Object.entries(target.checks ?? {}).map(([slot, value]) => `targets.${target.name}.checks.${slot}: ${JSON.stringify(value)}`);
  return [`targets.${target.name}: a ${target.lang} target rooted at ${target.root}`, ...checks];
}

/** `target` as the config entry declares it. */
function entryOf(target: TargetToAdd): TargetEntry {
  const { name: _name, checks, ...rest } = target;
  return { ...rest, ...(checks !== undefined && Object.keys(checks).length > 0 ? { checks } : {}) };
}

/**
 * `targets` with each target of a pack whose targets nest (`Pack.nests`)
 * that sits inside another of its pack switching off the slots `nests.off`
 * names, where its entry names none of them yet: the outer target's tools
 * walk its files, so its own would report them twice. A line says so for
 * each target it switches off.
 */
function nestedOff(targets: Record<string, unknown>): { targets: Record<string, unknown>; changes: string[] } {
  const entries = Object.values(targets).filter(isEntry);
  const changes: string[] = [];
  const next = Object.fromEntries(
    Object.entries(targets).map(([name, entry]) => {
      const off = isEntry(entry) ? offInside(entry, entries) : [];
      if (!isEntry(entry) || off.length === 0) return [name, entry];
      changes.push(`targets.${name}: ${off.join(', ')} off, since a ${entry.lang} target above it already checks its files`);
      return [name, { ...entry, checks: { ...Object.fromEntries(off.map((slot) => [slot, false])), ...entry.checks } }];
    }),
  );
  return { targets: next, changes };
}

/** The slots `entry` switches off for sitting inside another of `entries` of its nesting pack, none when it names one already. */
function offInside(entry: TargetEntry, entries: readonly TargetEntry[]): string[] {
  const off = packNamed(entry.lang)?.nests?.off ?? [];
  const root = normalizeRoot(entry.root);
  const inside = entries.some((o) => o.lang === entry.lang && normalizeRoot(o.root) !== root && isWithin(root, normalizeRoot(o.root)));
  return inside && !off.some((slot) => Object.hasOwn(entry.checks ?? {}, slot)) ? [...off] : [];
}

/** Whether `value` is a target's entry: an object naming its pack and its root. */
function isEntry(value: unknown): value is TargetEntry {
  return isRecord(value) && typeof value['lang'] === 'string' && typeof value['root'] === 'string';
}

/** True when a top-level entry for one of `targetSlots` picks a tool: an adapter's name, `{ use }` or `{ command }`. */
export function picksTool(raw: Record<string, unknown>, targetSlots: ReadonlySet<string>): boolean {
  const checks = isRecord(raw['checks']) ? raw['checks'] : {};
  return Object.entries(checks).some(([slot, entry]) => {
    if (!targetSlots.has(slot)) return false;
    return typeof entry === 'string' || (isRecord(entry) && ('use' in entry || 'command' in entry));
  });
}

/**
 * `raw` with `target` declared (R7.4). A repo with targets, its own or an
 * included file's, gains one more. A repo without them is converted first, and a target of the implicit pack
 * rooted at `.` takes the implicit target over instead of sitting beside it;
 * an unmarked implicit target that no entry gives a tool is left out, and
 * `target` declared alone. Throws when the name is taken; every other rule is
 * the config's own, checked once the result is merged and validated.
 */
export function addTarget(raw: Record<string, unknown>, target: TargetToAdd, rules: ConversionRules): TargetChange {
  if (declaresTargets(raw)) {
    const targets = isRecord(raw['targets']) ? raw['targets'] : {};
    if (Object.hasOwn(targets, target.name)) throw new Error(`target add: targets.${target.name} already exists`);
    const nested = nestedOff({ ...targets, [target.name]: entryOf(target) });
    return { config: { ...raw, targets: nested.targets }, renames: new Map(), changes: [...addedLines(target), ...nested.changes] };
  }
  if (target.lang === rules.implicitPack && target.root === '.') {
    return liftImplicit(raw, { name: target.name, lang: target.lang, ...(target.checks ? { extra: target.checks } : {}) }, rules.targetSlots);
  }
  if (!rules.marked && !picksTool(raw, rules.targetSlots)) {
    return { config: { ...raw, targets: { [target.name]: entryOf(target) } }, renames: new Map(), changes: addedLines(target) };
  }
  if (target.name === rules.rootName) {
    throw new Error(`target add: the repo's implicit target takes the name ${rules.rootName}; pass --root-name <name> to name it something else`);
  }
  const lifted = liftImplicit(raw, { name: rules.rootName, lang: rules.implicitPack }, rules.targetSlots);
  const targets = isRecord(lifted.config['targets']) ? lifted.config['targets'] : {};
  const nested = nestedOff({ ...targets, [target.name]: entryOf(target) });
  return {
    config: { ...lifted.config, targets: nested.targets },
    renames: lifted.renames,
    changes: [...lifted.changes, ...addedLines(target), ...nested.changes],
  };
}
