/**
 * The rules a config's `targets`, `packs` and their companion keys keep
 * (R2.3's V1 to V12), checked as the config loads, so a broken block exits 2
 * before any check runs.
 *
 * Each check returns the first problem it finds, worded as the reason in
 * `invalid checkride.config.json: <reason>`, or `null`; `../config.ts` throws
 * it. The rules read the slot catalogue and the pack registry as data, so a new
 * slot or pack moves them without an edit here. The mode a config selects
 * lives here too: the targets it declares, or, declaring none, the pack the
 * repo's root marks (R2.1).
 */

import { statSync } from 'node:fs';
import { posix, resolve } from 'node:path';

import type { Adapter, Slot } from '../adapters.js';
import { SLOTS } from '../adapters.js';
import { locatedSync, workTree } from '../contain.js';
import { isRecord, isStringArray } from '../json.js';
import { packNamed, PACKS } from '../packs/index.js';
import { SUITES_DIR } from '../suite.js';
import { takesFiles } from './files.js';
import { isLocalEntry, localEntryProblem, localFileOf } from './local.js';
import { isWithin } from './markers.js';

/** Which config a rule reads: the repo's own, presets folded in, or a defaults file (R13.1). */
type ConfigLayer = 'repo' | 'defaults';

/** The part of a pack the rules read: its name and its adapter rows. */
type PackRows = { readonly name: string; readonly adapters: readonly Adapter[] };

/** What the rules check a config against. */
type ValidationContext = {
  /** The repo root, which every target root is relative to. */
  cwd: string;
  layer: ConfigLayer;
  /** The slot catalogue: `SLOTS` unless a test swaps it. */
  slots?: readonly Slot[];
  /** The pack registry's rows: `PACKS` unless a test swaps it. */
  packs?: readonly PackRows[];
  /**
   * What holds the `schemas` key to its rules, the first problem with it or
   * `null`: the `schema` module's, which owns them and which a loader hands
   * in, since that module reads this one. Omitted, the key goes unread.
   */
  schemas?: (schemas: unknown) => string | null;
  /**
   * The name a local target's file goes by, `checkride.config.json` unless a
   * named suite fixes another: a problem with a local target names the file
   * at its root.
   */
  localFile?: string;
  /**
   * The file that declares each target, by the target's name, when the
   * config includes files: a problem with a target another file declared
   * names that file. Omitted, every target is the config's own.
   */
  declaredIn?: ReadonlyMap<string, string>;
};

/** The context with the catalogue read into the sets the rules ask about. */
type Catalogue = {
  cwd: string;
  layer: ConfigLayer;
  /** The name a local target's file goes by. */
  localFile: string;
  /** The file that declares each target another file than the config's own declares. */
  declaredIn: ReadonlyMap<string, string>;
  /** Every name a target can't take: the catalogue's slots and the reserved two. */
  slotNames: ReadonlySet<string>;
  /** Slots that run once per target. */
  targetSlots: ReadonlySet<string>;
  /** Slots that run once for the whole repo, the reserved two included. */
  repoSlots: ReadonlySet<string>;
  /** The language packs, by name. */
  packs: ReadonlyMap<string, PackRows>;
};

/** A target that passed its own rules, with its root normalized and the globs it gave. */
type Declared = { name: string; lang: string; root: string; include?: string[]; exclude?: string[] };

/**
 * A target as a run reads it: its name, the pack that checks it, and its root,
 * relative to the repo root and normalized, with `.` for the root itself. A
 * target of a file-list pack carries the `include` and `exclude` globs it
 * gave, relative to that root.
 */
export type Target = {
  readonly name: string;
  readonly pack: string;
  readonly root: string;
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
};

/** The pack whose slots check the repo as a whole; a target or a `packs` key never names it. */
const REPO_PACK = 'repo';

/** V1: a target name is a short lowercase word, so it reads well as `<target>:<slot>`. */
const TARGET_NAME = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * Names V2 reserves for directories checkride writes under the output
 * directory, each with what it keeps there: the `snippets` built-ins' scratch
 * sits at `.check/doc-snippets/`, which a target named `doc-snippets` would
 * share with its own artifacts, and which the built-in clears on every run,
 * and each named suite writes under `.check/suites/`.
 */
const RESERVED_TARGET_NAMES: Readonly<Record<string, string>> = {
  'doc-snippets': 'the snippets check keeps its scratch files',
  [SUITES_DIR]: 'named suites write their artifacts',
};

/** Every name no target can take in any repo (V2): the catalogue's slots, and the directories checkride writes. */
export const RESERVED_NAMES: readonly string[] = [...SLOTS.map((s) => s.name), ...Object.keys(RESERVED_TARGET_NAMES)];

const TARGET_KEYS: readonly string[] = ['lang', 'root', 'include', 'exclude', 'checks', 'note', 'local'];

/** A local target's keys, composed with its file's: every key a target holds, and the `timeout` only its file sets. */
const LOCAL_TARGET_KEYS: readonly string[] = [...TARGET_KEYS, 'timeout'];

/** The name a local target's file goes by in the default suite. */
const LOCAL_FILE = 'checkride.config.json';
const PACK_KEYS: readonly string[] = ['checks', 'note'];
const UNCLAIMED_KEYS: readonly string[] = ['ignore'];
const FILE_LIST_KEYS: readonly string[] = ['include', 'exclude'];

/** V6: what a top-level entry for a target-scope slot may still set once targets are declared. */
const LIFTABLE_KEYS: readonly string[] = ['optIn', 'timeout', 'order', 'note'];

/** A value as the config spelled it, for a message. */
export function show(value: unknown): string {
  return JSON.stringify(value);
}

/**
 * True for a path that is absolute in any system's spelling: a POSIX root
 * (`/etc`), a Windows drive, with or without a slash after it (`C:\x`,
 * `C:/x`, `C:x`), and a leading backslash, a UNC share (`\\server\share`)
 * or a rooted path. A repo-relative path is none of them, on any machine a
 * config travels to.
 */
export function isAbsoluteForm(path: string): boolean {
  return posix.isAbsolute(path) || /^[A-Za-z]:/.test(path) || path.startsWith('\\');
}

/** True for a path with a `..` segment, under either separator: one that can leave the directory it's relative to. */
export function hasParentSegment(path: string): boolean {
  return path.split(/[/\\]/).includes('..');
}

function catalogue(context: ValidationContext): Catalogue {
  const slots = context.slots ?? SLOTS;
  const packs = (context.packs ?? Object.values(PACKS)).filter((p) => p.name !== REPO_PACK);
  const names = (keep: (s: Slot) => boolean): string[] => slots.filter(keep).map((s) => s.name);
  return {
    cwd: context.cwd,
    layer: context.layer,
    localFile: context.localFile ?? LOCAL_FILE,
    declaredIn: context.declaredIn ?? new Map(),
    slotNames: new Set(names(() => true)),
    targetSlots: new Set(names((s) => s.scope !== 'repo')),
    repoSlots: new Set(names((s) => s.scope === 'repo')),
    packs: new Map(packs.map((p) => [p.name, p])),
  };
}

/** The language packs a config may name, for a message. */
function packList(cat: Catalogue): string {
  return `packs: ${[...cat.packs.keys()].join(', ')}`;
}

function unknownKeyProblem(record: Record<string, unknown>, where: string, allowed: readonly string[]): string | null {
  const extra = Object.keys(record).find((k) => !allowed.includes(k));
  return extra === undefined ? null : `${where} has an unknown key '${extra}' (expected ${allowed.join(', ')})`;
}

function noteProblem(note: unknown, where: string): string | null {
  return note === undefined || typeof note === 'string' ? null : `'${where}' note must be a string (got ${show(note)})`;
}

/** What a key holds, and how a message says it. */
type Shape = { readonly holds: (value: unknown) => boolean; readonly is: string };

const isString = (value: unknown): boolean => typeof value === 'string';

const TEXT: Shape = { holds: isString, is: 'a string' };
const STRINGS: Shape = { holds: isStringArray, is: 'a list of strings' };
const CHECK_NAMES: Shape = { holds: isStringArray, is: 'a list of check names' };
const FLAG: Shape = { holds: (value) => typeof value === 'boolean', is: 'true or false' };

/** A `timeout`: anything else, such as `"30s"`, would run its checks with no limit at all. */
const SECONDS: Shape = { holds: (value) => typeof value === 'number' && value >= 0, is: 'a number of seconds, 0 or more' };

/** The problem with the first key of `record` that `shapes` says holds something else, or `null`. `where` starts the key's name in the message. */
function shapesProblem(record: Record<string, unknown>, shapes: Readonly<Record<string, Shape>>, where: string): string | null {
  const wrong = Object.entries(shapes).find(([key, shape]) => record[key] !== undefined && !shape.holds(record[key]));
  if (wrong === undefined) return null;
  const [key, shape] = wrong;
  return `${where}${key} must be ${shape.is} (got ${show(record[key])})`;
}

/** The top-level keys with no rules but their shape. */
const TOP_SHAPES: Readonly<Record<string, Shape>> = {
  checks: { holds: isRecord, is: 'an object of check entries' },
  timeout: SECONDS,
  requirePins: FLAG,
  note: TEXT,
};

/** What a check entry's keys hold, where a value of another kind would crash the run that reads it. */
const ENTRY_SHAPES: Readonly<Record<string, Shape>> = {
  use: TEXT,
  command: { holds: (value) => typeof value === 'string' && value.trim() !== '', is: 'a program to run' },
  args: STRINGS,
  changedArgs: STRINGS,
  fixArgs: STRINGS,
  detect: STRINGS,
  timeout: SECONDS,
};

/** `gate`'s own keys, beside its `note`. */
const GATE_SHAPES: Readonly<Record<string, Shape>> = { only: CHECK_NAMES, skip: CHECK_NAMES, changed: FLAG, preflight: { holds: isString, is: 'a path' } };

/**
 * `gate`'s shape: an object holding only its own keys, each the kind it
 * takes. A value the gate couldn't use, such as `"only": "lint"`, would
 * otherwise narrow nothing, or fail far from the mistake.
 */
function gateProblem(gate: unknown): string | null {
  if (gate === undefined) return null;
  if (!isRecord(gate)) return `gate must be an object (got ${show(gate)})`;
  return unknownKeyProblem(gate, 'gate', [...Object.keys(GATE_SHAPES), 'note']) ?? shapesProblem(gate, GATE_SHAPES, 'gate.') ?? noteProblem(gate['note'], 'gate');
}

/**
 * V12's first half: a custom check's `skipExitCode`, an integer from 1 to 255
 * on a `{ command }` entry. 0 already means a pass, and no process exits above
 * 255. `context` names the check.
 */
export function skipExitCodeProblem(entry: Record<string, unknown>, context: string): string | null {
  const code = entry['skipExitCode'];
  if (code === undefined) return null;
  if ('use' in entry) {
    return `'${context}' skipExitCode applies only to a custom check ({ command }), not a { use } entry`;
  }
  if (!('command' in entry)) return `'${context}' skipExitCode applies only to a custom check ({ command })`;
  if (typeof code !== 'number' || !Number.isInteger(code) || code < 1 || code > 255) {
    return `'${context}' skipExitCode must be an integer from 1 to 255 (got ${show(code)})`;
  }
  return null;
}

/**
 * A check's `outputFile` names a file inside the check's own artifact
 * directory, which checkride deletes before the check runs and writes after
 * it. A value that led out of that directory, an absolute path or one with a
 * `..` segment, would delete and overwrite whatever it named, in the repo or
 * beyond it, so it is refused before anything runs. `context` names the check.
 */
export function outputFileProblem(entry: Record<string, unknown>, context: string): string | null {
  const file = entry['outputFile'];
  if (file === undefined || file === null) return null;
  if (typeof file !== 'string') return `'${context}' outputFile must be a string or null (got ${show(file)})`;
  const inside = file !== '' && !file.startsWith('/') && !/^[A-Za-z]:/.test(file) && !file.includes('\\') && !file.includes('\0')
    && file.split('/').every((segment) => segment !== '..' && segment !== '.' && segment !== '');
  return inside ? null : `'${context}' outputFile must name a file inside the output directory, as in "report.json" (got ${show(file)})`;
}

/**
 * V12's second half: `static` vouches for a check under `--static-only`, and
 * only a defaults file may say that about its own checks. A repo can't vouch
 * for itself.
 */
function staticProblem(entry: Record<string, unknown>, context: string, layer: ConfigLayer): string | null {
  if (entry['static'] === undefined) return null;
  if (layer === 'repo') return `'${context}' sets static, which only a defaults file may set`;
  return typeof entry['static'] === 'boolean' ? null : `'${context}' static must be true or false (got ${show(entry['static'])})`;
}

/** The V12 keys on one check entry, wherever it sits, and the shape of its others. */
function entryKeysProblem(entry: unknown, context: string, layer: ConfigLayer): string | null {
  if (!isRecord(entry)) return null;
  return (
    staticProblem(entry, context, layer) ??
    skipExitCodeProblem(entry, context) ??
    outputFileProblem(entry, context) ??
    shapesProblem(entry, ENTRY_SHAPES, `'${context}' `)
  );
}

/**
 * A check's name starts the names of its raw files, which checkride deletes
 * and writes as it does an `outputFile`, so a name that led out of the
 * check's artifact directory is refused as well. `block` holds the check.
 */
function checkNameProblem(name: string, block: string): string | null {
  if (!hasParentSegment(name)) return null;
  return `${block} has a check named ${show(name)}, and its files, which are named after it, would land outside the output directory: give it a name with no '..' in it`;
}

/**
 * V10 for one entry: a string or a `{ use }` entry names an adapter of the
 * pack it configures. The name may fill another slot, as at the top level.
 */
function adapterProblem(entry: unknown, where: string, slot: string, pack: PackRows): string | null {
  const name = typeof entry === 'string' ? entry : isRecord(entry) && 'use' in entry ? String(entry['use']) : null;
  if (name === null || pack.adapters.some((a) => a.name === name)) return null;
  const fill = pack.adapters.filter((a) => a.slot === slot).map((a) => a.name);
  const hint = fill.length > 0 ? `${pack.name} fills ${slot} with ${fill.join(', ')}` : `${pack.name} has no adapter for ${slot}`;
  return `${where} names '${name}', which isn't a ${pack.name} adapter (${hint})`;
}

/** One entry under `packs.<pack>.checks` or `targets.<name>.checks`. */
function scopedEntryProblem(key: string, entry: unknown, where: string, pack: PackRows, cat: Catalogue): string | null {
  if (cat.repoSlots.has(key)) {
    return `${where} configures ${key}, a repo-scope slot that runs once for the whole repo: configure it in the top-level checks`;
  }
  return adapterProblem(entry, where, key, pack) ?? entryKeysProblem(entry, where, cat.layer);
}

/** A `checks` block that configures one pack's targets. */
function scopedChecksProblem(checks: unknown, where: string, pack: PackRows, cat: Catalogue): string | null {
  if (checks === undefined) return null;
  if (!isRecord(checks)) return `${where} must be an object of check entries (got ${show(checks)})`;
  for (const [key, entry] of Object.entries(checks)) {
    const problem = checkNameProblem(key, where) ?? scopedEntryProblem(key, entry, `${where}.${key}`, pack, cat);
    if (problem !== null) return problem;
  }
  return null;
}

/** Each target's or pack's `checks` block, under the path a message names it by. */
function scopedBlocks(key: 'targets' | 'packs', blocks: unknown): [string, unknown][] {
  if (!isRecord(blocks)) return [];
  return Object.entries(blocks).map(([name, block]) => [`${key}.${name}.checks`, isRecord(block) ? block['checks'] : undefined]);
}

/** Every `checks` block of the config, under the path a message names it by: the top level's, then each target's, then each pack's. */
function checkBlocks(config: Record<string, unknown>): [string, unknown][] {
  return [['checks', config['checks']], ...scopedBlocks('targets', config['targets']), ...scopedBlocks('packs', config['packs'])];
}

/** Every entry of every `checks` block of the config, by its check's name. */
export function checkEntries(config: unknown): [string, unknown][] {
  if (!isRecord(config)) return [];
  return checkBlocks(config).flatMap(([, checks]) => (isRecord(checks) ? Object.entries(checks) : []));
}

/**
 * Every name a `checks` block of the config gives an entry, a custom check's
 * among them, which no target's name may be (V2), as discovery and
 * `unclaimed` name them.
 */
export function checkKeys(config: unknown): string[] {
  return checkEntries(config).map(([name]) => name);
}

/**
 * Where the config declares a check named `name`, as `<block>.<name>`, or
 * `null` when it declares none. A target's name is never a slot's, so a
 * check it finds is a custom one.
 */
function customHome(name: string, config: Record<string, unknown>): string | null {
  const home = checkBlocks(config).find(([, checks]) => isRecord(checks) && Object.hasOwn(checks, name));
  return home === undefined ? null : `${home[0]}.${name}`;
}

/**
 * V1 and V2: a target's name is well formed and means one thing as a selection
 * token, so it's no slot's name and no custom check's, wherever the config
 * declares that check: `--only web` would otherwise select target `web` and
 * `api:web` both.
 */
function nameProblem(name: string, config: Record<string, unknown>, cat: Catalogue): string | null {
  if (!TARGET_NAME.test(name)) {
    return `target name ${show(name)} must start with a lowercase letter and hold only lowercase letters, digits and hyphens, 32 characters at most`;
  }
  if (cat.slotNames.has(name)) {
    return `target name '${name}' is reserved: it's a slot's name, and a token like --only ${name} has to mean one thing`;
  }
  const keeps = Object.hasOwn(RESERVED_TARGET_NAMES, name) ? RESERVED_TARGET_NAMES[name] : undefined;
  if (keeps !== undefined) {
    return `target name '${name}' is reserved: ${keeps} in .check/${name}/, where this target's artifacts would land`;
  }
  const home = customHome(name, config);
  if (home !== null) {
    return `target name '${name}' is taken by the custom check ${home}, and a token like --only ${name} has to mean one thing`;
  }
  return null;
}

/** A root as one path: no `./`, no doubled or trailing slash, and `.` for the repo root. */
export function normalizeRoot(root: string): string {
  const normal = posix.normalize(root).replace(/\/+$/, '');
  return normal === '' ? '.' : normal;
}

/** V3: a root is a directory inside the repo, given relative to its root, and really there: a link that leads out of the repo names no root. */
function rootProblem(root: unknown, where: string, cwd: string): string | null {
  if (root === undefined) return `${where} has no root: give its directory relative to the repo root`;
  if (typeof root !== 'string' || root === '') {
    return `${where}.root must be a directory relative to the repo root (got ${show(root)})`;
  }
  if (isAbsoluteForm(root)) return `${where}.root ${show(root)} is absolute: give it relative to the repo root`;
  if (hasParentSegment(root)) return `${where}.root ${show(root)} has a '..' segment: give a directory inside the repo`;
  const at = locatedSync(workTree(cwd), resolve(cwd, root));
  if (at === 'missing') return `${where}.root ${show(root)} doesn't exist in the repo`;
  if (at === 'outside') return `${where}.root ${show(root)} resolves outside the repository, where checkride checks nothing: give a directory inside the repo`;
  return statSync(at.inside).isDirectory() ? null : `${where}.root ${show(root)} is a file, not a directory`;
}

/** True when a pack's checks run over a list of files rather than a root. */
function checksFileList(pack: PackRows): boolean {
  return pack.adapters.some((a) => takesFiles(a.args));
}

/** V5: `include` and `exclude` pick a file-list pack's files, and no other pack takes them. */
function fileListProblem(target: Record<string, unknown>, where: string, pack: PackRows): string | null {
  for (const key of FILE_LIST_KEYS) {
    const value = target[key];
    if (value === undefined) continue;
    if (!checksFileList(pack)) {
      return `${where} sets ${key}, but ${pack.name} checks its root rather than a list of files, so it takes neither include nor exclude`;
    }
    if (!isStringArray(value)) return `${where}.${key} must be an array of globs (got ${show(value)})`;
  }
  return null;
}

/** The pack a target names, or why it names none. */
function langOf(target: Record<string, unknown>, where: string, cat: Catalogue): PackRows | string {
  const lang = target['lang'];
  if (lang === undefined) return `${where} has no lang: name its pack (${packList(cat)})`;
  const pack = typeof lang === 'string' ? cat.packs.get(lang) : undefined;
  return pack ?? `${where}.lang ${show(lang)} isn't a pack (${packList(cat)})`;
}

/** The rules a target's own keys keep, once its name is known to be one. */
function targetKeysProblem(raw: Record<string, unknown>, where: string, cat: Catalogue): string | null {
  const local = isLocalEntry(raw);
  const pack = langOf(raw, where, cat);
  if (typeof pack === 'string') return pack;
  return (
    unknownKeyProblem(raw, where, local ? LOCAL_TARGET_KEYS : TARGET_KEYS) ??
    noteProblem(raw['note'], where) ??
    rootProblem(raw['root'], where, cat.cwd) ??
    fileListProblem(raw, where, pack) ??
    shapesProblem(raw, { timeout: SECONDS }, `${where}.`) ??
    scopedChecksProblem(raw['checks'], `${where}.checks`, pack, cat)
  );
}

/**
 * Every rule one target keeps on its own. A local target is read composed
 * with its file, so a problem with what the file gave it names that file.
 */
function targetProblem(name: string, raw: unknown, config: Record<string, unknown>, cat: Catalogue): string | null {
  const where = `targets.${name}`;
  const named = nameProblem(name, config, cat);
  if (named !== null) return named;
  if (!isRecord(raw)) return `${where} must be an object with lang and root (got ${show(raw)})`;
  const local = raw['local'];
  if (local !== undefined && typeof local !== 'boolean') return `${where}.local must be true or false (got ${show(local)})`;
  const problem = targetKeysProblem(raw, where, cat);
  if (problem === null) return null;
  // A local target's keys are its file's; any other target's are the file's that declared it, named when that isn't the config itself.
  const file = local === true && typeof raw['root'] === 'string' ? localFileOf(normalizeRoot(raw['root']), cat.localFile) : cat.declaredIn.get(name);
  return file === undefined ? problem : `${problem} (in ${file})`;
}

/**
 * The rules a config's local targets keep before their files are read, the
 * first one broken or `null`: each entry holds only `root`, `local` and
 * `note`, its root is a directory of the repo other than the one the
 * declaring file sits in, and no two share a root, since a root holds one
 * local file, with one `lang`. `fileName` is the name that file goes by, and
 * `declaredIn` the included file that declares each target one declares.
 */
export function localTargetsProblem(
  targets: Record<string, unknown>,
  cwd: string,
  fileName: string,
  declaredIn: ReadonlyMap<string, string> = new Map(),
): string | null {
  const owners = new Map<string, string>();
  for (const [name, raw] of Object.entries(targets)) {
    if (!isLocalEntry(raw)) continue;
    const declaring = declaredIn.get(name);
    const placed = localRoot(name, raw, { cwd, fileName, declaring: declaring ?? fileName });
    if ('problem' in placed) return declaring === undefined ? placed.problem : `${placed.problem} (in ${declaring})`;
    const other = owners.get(placed.root);
    if (other !== undefined) {
      return `local targets '${other}' and '${name}' share the root '${placed.root}', and a root holds one local file, ${localFileOf(placed.root, fileName)}, with one lang`;
    }
    owners.set(placed.root, name);
  }
  return null;
}

/**
 * The root of local target `name`, normalized, once its entry keeps the
 * rules an entry keeps on its own; or the first one it breaks. `declaring`
 * is the file that declares it, which its own file can't be.
 */
function localRoot(name: string, raw: Record<string, unknown>, at: { cwd: string; fileName: string; declaring: string }): { root: string } | { problem: string } {
  const where = `targets.${name}`;
  const rooted = rootProblem(raw['root'], where, at.cwd);
  if (rooted !== null) return { problem: rooted };
  const root = normalizeRoot(String(raw['root']));
  const file = localFileOf(root, at.fileName);
  if (file === at.declaring) {
    const dir = root === '.' ? 'the root' : `'${root}'`;
    return { problem: `${where} is local at ${dir}, where its file would be ${file}, the file that declares it: give it a directory of its own, or drop local` };
  }
  const problem = localEntryProblem(name, raw, file);
  return problem === null ? { root } : { problem };
}

/** A target's `include` and `exclude`, each when it gave one as globs. */
function globsOf(target: Record<string, unknown>): Pick<Declared, 'include' | 'exclude'> {
  const { include, exclude } = target;
  return { ...(isStringArray(include) ? { include } : {}), ...(isStringArray(exclude) ? { exclude } : {}) };
}

/** The configured targets, once each has passed its own rules. */
function declaredTargets(targets: unknown): Declared[] {
  if (!isRecord(targets)) return [];
  return Object.entries(targets).flatMap(([name, t]) =>
    isRecord(t)
      ? [{ name, lang: String(t['lang']), root: normalizeRoot(String(t['root'])), ...globsOf(t) }]
      : [],
  );
}

/** True when `raw`, a config as its file wrote it, declares targets, its own or those of the files it includes. */
export function declaresTargets(raw: Record<string, unknown>): boolean {
  return raw['targets'] !== undefined || raw['include'] !== undefined;
}

/**
 * The targets a config declares, in config order, or `null` when it declares
 * none: implicit mode, where the repo is one unnamed target at its root
 * (R2.1). Declaring any is multi-target mode, where each target's slots run
 * once from its root.
 */
export function configuredTargets(config: { readonly targets?: unknown } | null): Target[] | null {
  if (config?.targets === undefined) return null;
  return declaredTargets(config.targets).map(({ name, lang, root, ...globs }) => ({ name, pack: lang, root, ...globs }));
}

/**
 * R2.1's order: the packs a repo's root can be checked as without targets,
 * first match first.
 */
const IMPLICIT_ORDER: readonly string[] = ['ts', 'go', 'rust', 'python', 'terraform', 'odin'];

/**
 * The first pack, in R2.1's order among the packs that ship, with a marker
 * `atRoot` says the repo root holds, or `null` when it holds none. A root
 * `package.json` or `tsconfig.json` picks `ts` before any other, as 0.13 did.
 * `atRoot` answers for one marker, a file name relative to the root.
 */
export function markedPack(atRoot: (marker: string) => boolean): string | null {
  const packs = Object.values(PACKS);
  const shipped = IMPLICIT_ORDER.flatMap((name) => packs.filter((p) => p.name === name));
  return shipped.find((p) => p.markers.some(atRoot))?.name ?? null;
}

/**
 * The pack of the one target a repo without `targets` is checked as (R2.1):
 * the one the root marks ({@link markedPack}), and `ts` when it marks none.
 */
export function implicitPack(atRoot: (marker: string) => boolean): string {
  return markedPack(atRoot) ?? PACKS.ts.name;
}

/**
 * V4 for one pair: two targets of one pack never share their roots, and never
 * nest them unless the pack lets its targets nest, as terraform's root modules
 * do ({@link nestingPack}). Different packs may do either.
 */
function overlapProblem(a: Declared, b: Declared): string | null {
  if (a.lang !== b.lang) return null;
  if (a.root === b.root) {
    return `${a.lang} targets '${a.name}' and '${b.name}' share the root '${a.root}', and two targets of one pack can't overlap`;
  }
  if (nestingPack(a.lang)) return null;
  const [outer, inner] = isWithin(a.root, b.root) ? [b, a] : [a, b];
  if (!isWithin(inner.root, outer.root)) return null;
  return `${a.lang} target '${inner.name}' sits inside '${outer.name}' ('${inner.root}' is under '${outer.root}'), and two targets of one pack can't nest`;
}

/** Whether targets of pack `lang` may nest (`Pack.nests`). */
export function nestingPack(lang: string): boolean {
  return packNamed(lang)?.nests !== undefined;
}

/** Whether a config that declares `declared` could take `target` too, as V4 has it ({@link overlapProblem}). */
export function takesTarget(declared: readonly Target[], target: Pick<Declared, 'name' | 'lang' | 'root'>): boolean {
  return declared.every(({ name, pack, root }) => overlapProblem({ name, lang: pack, root }, target) === null);
}

function nestingProblem(declared: readonly Declared[]): string | null {
  for (const [i, a] of declared.entries()) {
    for (const b of declared.slice(i + 1)) {
      const problem = overlapProblem(a, b);
      if (problem !== null) return problem;
    }
  }
  return null;
}

/** V9 and V11, then each target's own rules, then V4 across them. */
function targetsProblem(config: Record<string, unknown>, cat: Catalogue): string | null {
  const targets = config['targets'];
  if (targets === undefined) return null;
  if (cat.layer === 'defaults') {
    return "a defaults file can't declare targets: it fills in for any repo, and only the repo knows its own";
  }
  if (!isRecord(targets)) return `targets must be an object of named targets (got ${show(targets)})`;
  const entries = Object.entries(targets);
  if (entries.length === 0) return 'targets is empty: declare at least one target, or drop the key to check the repo as one';
  for (const [name, raw] of entries) {
    const problem = targetProblem(name, raw, config, cat);
    if (problem !== null) return problem;
  }
  return nestingProblem(declaredTargets(targets));
}

/** Where a top-level entry for `slot` belongs once targets are declared: each pack's block, with its targets. */
function homesOf(slot: string, declared: readonly Declared[], cat: Catalogue): string {
  const fills = declared.filter((t) => cat.packs.get(t.lang)?.adapters.some((a) => a.slot === slot));
  const byPack = Map.groupBy(fills.length > 0 ? fills : declared, (t) => t.lang);
  const homes = [...byPack].map(([pack, ts]) => `packs.${pack}.checks.${slot} (targets ${ts.map((t) => t.name).join(', ')})`);
  return `move it to ${homes.join(' or ')}, or into one target's checks`;
}

/**
 * V6: once targets are declared, a top-level entry for a target-scope slot
 * applies to every target whose pack fills it, so it may switch the slot off
 * or tune its scheduling, but it can't pick a tool: tools differ by pack.
 */
function liftProblem(slot: string, entry: unknown, declared: readonly Declared[], cat: Catalogue): string | null {
  if (declared.length === 0 || !cat.targetSlots.has(slot) || entry === false) return null;
  const extra = isRecord(entry) ? Object.keys(entry).filter((k) => !LIFTABLE_KEYS.includes(k)) : null;
  if (extra?.length === 0) return null;
  const what = extra === null ? `names ${show(entry)}` : `sets ${extra.join(', ')}`;
  return `checks.${slot} ${what}, but once targets are declared a top-level target-scope slot may set only ${LIFTABLE_KEYS.join(', ')}: ${homesOf(slot, declared, cat)}`;
}

function topChecksProblem(checks: unknown, declared: readonly Declared[], cat: Catalogue): string | null {
  if (!isRecord(checks)) return null;
  for (const [key, entry] of Object.entries(checks)) {
    const problem = checkNameProblem(key, 'checks') ?? liftProblem(key, entry, declared, cat) ?? entryKeysProblem(entry, key, cat.layer);
    if (problem !== null) return problem;
  }
  return null;
}

/** V10: `packs` keys are pack names, and each block configures that pack's adapters. */
function packsProblem(packs: unknown, cat: Catalogue): string | null {
  if (packs === undefined) return null;
  if (!isRecord(packs)) return `packs must be an object keyed by pack name (got ${show(packs)})`;
  for (const [name, block] of Object.entries(packs)) {
    const where = `packs.${name}`;
    const pack = cat.packs.get(name);
    if (pack === undefined) return `packs has '${name}', which isn't a pack (${packList(cat)})`;
    if (!isRecord(block)) return `${where} must be an object with checks (got ${show(block)})`;
    const problem =
      unknownKeyProblem(block, where, PACK_KEYS) ??
      noteProblem(block['note'], where) ??
      scopedChecksProblem(block['checks'], `${where}.checks`, pack, cat);
    if (problem !== null) return problem;
  }
  return null;
}

/** The shape of the top-level keys, and `unclaimed`'s own. */
function keysProblem(config: Record<string, unknown>): string | null {
  const wrong = shapesProblem(config, TOP_SHAPES, '');
  if (wrong !== null) return wrong;
  const unclaimed = config['unclaimed'];
  if (unclaimed === undefined) return null;
  if (!isRecord(unclaimed)) return `unclaimed must be an object (got ${show(unclaimed)})`;
  const ignore = unclaimed['ignore'];
  return (
    unknownKeyProblem(unclaimed, 'unclaimed', UNCLAIMED_KEYS) ??
    (ignore === undefined || isStringArray(ignore) ? null : `unclaimed.ignore must be an array of globs (got ${show(ignore)})`)
  );
}

/**
 * The first rule a config breaks, as the reason for its config error, or
 * `null` when it keeps them all. `config` is the merged config, presets
 * folded in; `presetProblem` holds V7 for each preset as it folds.
 */
export function configProblem(config: Record<string, unknown>, context: ValidationContext): string | null {
  const cat = catalogue(context);
  return (
    keysProblem(config) ??
    targetsProblem(config, cat) ??
    topChecksProblem(config['checks'], declaredTargets(config['targets']), cat) ??
    packsProblem(config['packs'], cat) ??
    context.schemas?.(config['schemas']) ??
    gateProblem(config['gate'])
  );
}

/**
 * V7: a preset that `extends` names can't declare targets, because it can't
 * know the repo's. `base` is the preset with its own presets folded in,
 * `spec` what `extends` said, and `label` the file that said it.
 */
export function presetProblem(base: Record<string, unknown>, spec: string, label: string): string | null {
  if (!('targets' in base)) return null;
  return `extends ${show(spec)} declares targets (in ${label}): a preset can't know a repo's targets, so only the repo's own config may declare them`;
}
