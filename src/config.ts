/**
 * Configuration: load and validate `checkride.config.json`, detect installed
 * tools, and resolve each slot to an adapter (or a skip reason). The rules its
 * `targets` and `packs` blocks keep live in `./targets/`.
 *
 * Resolution rule per slot:
 *   1. config entry wins  — string picks an adapter; `false` disables the slot;
 *      `{ use, ...overrides }` picks an adapter with overrides; `{ command, args }`
 *      is a custom check needing no adapter.
 *   2. otherwise detection — the first registry adapter for the slot whose
 *      `detect` files exist (or whose `detect` is empty, that is, always available).
 *   3. otherwise the slot is skipped (skipped ≠ failed).
 *
 * With `targets` declared, each target resolves its pack's slots that way from
 * its own root, and its entry comes from the target, then `packs`, then the top
 * level (D10). Without them, a repo whose root marks a pack other than ts
 * (R2.1) resolves the same way, as one target of that pack at its root whose
 * checks keep their bare names, and the top level ranks above `packs`, as the
 * implicit target's own entry.
 *
 * A defaults file (`--defaults`, R13.1) sits below detection: its entries fill
 * only a slot the repo's entries and detection leave empty, and its custom
 * checks join only where the repo declares none of that name.
 */

import { lstatSync, readFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';

import type { Adapter, AdapterOptions, Order, SchemaRule as SchemaRuleFields, Slot, TableSignal } from './adapters.js';
import { SCHEMA_SLOT, SLOTS } from './adapters.js';
import { runtime } from './channel.js';
import type { Root } from './contain.js';
import { locatedSync, realPath, repoRoot, underRoot, workTree } from './contain.js';
import { errorMessage } from './errors.js';
import { isRecord, isStringArray, keysOf, parseRecord, withoutMark } from './json.js';
import { schemaRulesProblem } from './schema/index.js';
import type { Suite } from './suite.js';
import { declaresItsChecks, DEFAULT_SUITE } from './suite.js';
import { chainCanRun, dirsUpTo, execTool, isPnPInstall, jsLockfileMajor, nearestPackageManager, pinChain, pinDeclaration } from './launch/index.js';
import type { Pack } from './packs/index.js';
import { packNamed, PACKS } from './packs/index.js';
import { namesPackage, packagePreset, presetFile, type YarnPackage, yarnPackage } from './preset.js';
import { readInside } from './read.js';
import type { DeclaringFile, Target, TsTarget } from './targets/index.js';
import {
  checkEntries,
  checkKeys,
  checkName,
  composedEntry,
  configProblem,
  configuredTargets,
  declaresLocal,
  declaresTargets,
  hasParentSegment,
  heldByLocal,
  implicitPack,
  includedDir,
  includedFileProblem,
  includeListProblem,
  isAbsoluteForm,
  isLocalEntry,
  joinedTargets,
  localFileOf,
  localFileProblem,
  localTargetsProblem,
  markerAt,
  normalizeRoot,
  presetProblem,
  show,
  outputFileProblem,
  skipExitCodeProblem,
  unreadWarnings,
} from './targets/index.js';

/**
 * A comment for whoever reads the config next — never rendered, never reported.
 *
 * JSON has no comments, so the only place a "why is this check here" note could
 * previously live was `description`, which is the *user-facing* string the run
 * prints beside every check. Overloading it made the status output carry
 * paragraphs meant for maintainers. `note` is the other half of that split: it
 * is validated (a typo surfaces as a config error rather than silence) and then
 * deliberately dropped — it is never copied onto an `Adapter`, so no code path
 * can reach it from the CLI output or `.check/summary.json`.
 */
type Noted = { note?: string };

/** A custom check: a bare command, no adapter required. */
export type CustomCheck = Noted & {
  command: string;
  args?: string[];
  description?: string;
  outputFile?: string | null;
  changedArgs?: string[];
  fixArgs?: string[];
  timeout?: number;
  name?: string;
  /**
   * Marker files that gate a config-only custom check: it runs only when at
   * least one listed file exists, and is skipped (`'no detect file present'`,
   * not failed) otherwise. This keeps a shared preset safe across heterogeneous
   * repos — a check for a tool a given repo doesn't use quietly stands down
   * instead of lighting up red. Ignored on entries that fill a catalogue slot —
   * those always run.
   */
  detect?: string[];
  /**
   * Where this check runs on the schedule — a wave number, or one of the five
   * keywords (`'first'`/`'last'`/`'middle'`/`'single'`/`'any'`; see `Order`). A
   * config-only custom check with no `order` defaults to `'any'` (the main
   * group), not the pre-wave implicit `'last'`; set `order: 'last'` to restore
   * trailing. Honored on catalogue-filling entries too (it overrides the slot's
   * default order).
   */
  order?: Order;
  /**
   * `true` holds this check out of the default run — a slow or full-sweep-only
   * custom check runs only under `--all`/`--include <name>`. Absent → runs by
   * default like any custom check. See {@link UseConfig.optIn}.
   */
  optIn?: boolean;
  /**
   * The exit code that means "could not run here" (an integer from 1 to 255).
   * A check that exits with it records as skipped, not failed, with its last
   * stderr line as the reason; `fix` reports it the same way. Without it, a
   * wrapper that can't run in this environment has to choose between a red
   * that isn't a finding and an exit 0 that claims a pass it never verified.
   */
  skipExitCode?: number;
  /**
   * A defaults file only (V12): this check reads the repo as data, so
   * `--static-only` may keep it (R13.4). A consumer vouches for its own
   * checks this way; a repo's config can't vouch for itself.
   */
  static?: boolean;
};

/** Pick an adapter by name, with optional field overrides. */
export type UseConfig = Noted & {
  use: string;
  command?: string;
  args?: string[];
  description?: string;
  outputFile?: string | null;
  changedArgs?: string[];
  fixArgs?: string[];
  timeout?: number;
  /** Scheduling order override, beating the adapter's and slot's defaults (see `Order`). */
  order?: Order;
  /**
   * Links built-in only: extra directory names to skip while walking for
   * markdown, on top of the built-in exclude set (for example `docs`, `research`,
   * `.ridgeline`). Ignored by every other slot.
   */
  exclude?: string[];
  /**
   * Links built-in only: regex sources for link targets to treat as always
   * valid — deliberately illustrative links that never resolve on disk. Each is
   * compiled at config load; a bad pattern is a friendly config error. Ignored
   * by every other slot.
   */
  allowlist?: string[];
  /**
   * `attw` slot only: append `--profile <name>` (for example `esm-only`) to the attw
   * invocation — a shortcut for retyping the full `args`. Ignored by every other
   * slot. If `args` is also overridden, the flag is appended to those args.
   */
  profile?: string;
  /**
   * `prose` slot only: repo-relative directory of hand-written voice exemplars.
   * Naming it does two things: the check fails when the directory is missing or
   * empty (an anchor text the config points at must exist), and `agent-setup`
   * adds a stanza section telling writing sessions to read and imitate the
   * exemplars — never edit them. Ignored by every other slot.
   */
  exemplars?: string;
  /**
   * Override the slot's opt-in status. `true` configures the slot *without*
   * opting it into the default run — the escape hatch from "naming a slot's
   * tool opts it in": run it only with `--all`/`--include <slot>`. Handy for a slot you
   * want configured (for example `attw` with a profile) but reserved for the full
   * sweep. `false` forces the slot into the default run. Absent → the slot's
   * catalogue default (see {@link ResolvedCheck.explicit}).
   */
  optIn?: boolean;
  /** A defaults file only, as on {@link CustomCheck.static}: `--static-only` may keep the check whatever the registry says. */
  static?: boolean;
};

/**
 * Tune how a slot runs without picking its tool: detection still chooses the
 * adapter. Once targets are declared, this and `false` are the only forms a
 * top-level entry for a target-scope slot takes, since a tool belongs to a pack.
 */
type SlotTuning = Noted & { optIn?: boolean; timeout?: number; order?: Order };

/** Per-slot config: adapter name, `false` to disable, an override, a custom check, or tuning alone. */
export type SlotConfig = string | false | UseConfig | CustomCheck | SlotTuning;

/** A language pack's name: every pack but `repo`, whose slots check the repo as a whole. */
type PackName = Exclude<Pack['name'], 'repo'>;

/** A named (pack, root) pair: target-scope slots run once per target, from its root. */
type DeclaredTarget = Noted & {
  /** The language pack that checks this target. */
  lang: PackName;
  /** The target's directory, relative to the repo root: `.` for the root itself, never absolute or through `..`. */
  root: string;
  /** Globs relative to `root` for the files a file-list pack checks. No other pack takes them. */
  include?: string[];
  /** Globs relative to `root` that a file-list pack leaves out. */
  exclude?: string[];
  /** This target's own slot config and custom checks, over `packs` and the top-level `checks`. */
  checks?: Record<string, SlotConfig>;
  /** Absent or `false` on a target the config declares whole. */
  local?: false;
};

/**
 * A local target: `<root>/checkride.config.json` holds the rest of it, its
 * `lang`, `checks`, `include`, `exclude`, `timeout` and `extends`, ranked
 * where a target's own `checks` rank. As written the entry holds `root`,
 * `local` and `note` alone, and a key beside them is a config error. The
 * other keys here are the file's, present once the two are composed
 * ({@link composedConfig}), which is how a run reads the target.
 */
type LocalTarget = Noted & {
  /** The target's directory, relative to the repo root, and never the root itself. */
  root: string;
  local: true;
  lang?: PackName;
  include?: string[];
  exclude?: string[];
  checks?: Record<string, SlotConfig>;
  /** The default timeout of this target's checks, in seconds, over the config's own `timeout`. */
  timeout?: number;
};

/** A target as a config declares it: whole, or local, with its file holding the rest. */
type TargetConfig = DeclaredTarget | LocalTarget;

/** Slot config for every target of one pack. */
type PackConfig = Noted & { checks?: Record<string, SlotConfig> };

/**
 * One rule for the `schema` slot: the files it validates and the JSON Schema
 * they must satisfy. The slot runs once `schemas` holds a rule, each in
 * order, and a rule that matches no file fails it.
 */
type SchemaRule = Noted & SchemaRuleFields;

/** Shape of `checkride.config.json`. */
export type CheckrideConfig = Noted & {
  /** URL of the JSON Schema for this file, for editor validation. Ignored by the runner. */
  $schema?: string;
  /**
   * Preset(s) to inherit: a file path (`./base.json`) or a package specifier
   * (`@acme/preset`), or an array of them. Bases merge left-to-right and the
   * local config wins over all of them; objects deep-merge, arrays and scalars
   * replace (arrays are not concatenated). Resolved and folded away by
   * `loadConfig` — the runner never sees it.
   */
  extends?: string | string[];
  checks?: Record<string, SlotConfig>;
  /**
   * Default per-check timeout in seconds. When unset, checks fall back to the
   * built-in 600s cap (`DEFAULT_TIMEOUT_SECONDS`); `0` here or on a check
   * disables the cap.
   */
  timeout?: number;
  /**
   * The base `--changed` measures from when neither `--base` nor
   * `CHECKRIDE_BASE` names one. Unset, it's `origin/main` when that resolves,
   * else `HEAD`. A base named here that doesn't resolve is a usage error.
   */
  changedBase?: string;
  /** What the stop gate runs, when the full check is too slow to pay per turn. */
  gate?: GateProfile;
  /**
   * Named targets. Declaring any switches the repo from one implicit target at
   * its root to multi-target mode. A preset or a defaults file can't declare
   * them, because only the repo knows its own.
   */
  targets?: Record<string, TargetConfig>;
  /**
   * Directories, relative to this file, whose `checkride.config.json` each
   * declares more targets, with roots relative to itself. An included file
   * holds `targets`, `include`, `note` and `$schema` alone, and may include
   * others. Target names are one flat set across every file. Only the repo's
   * own config includes: a preset, a defaults file and a `--config` file
   * can't. Folded away by {@link composedConfig}.
   */
  include?: string[];
  /** Slot config for every target of a pack, keyed by the pack's name. */
  packs?: Partial<Record<PackName, PackConfig>>;
  /** When true, a tool that resolves from `PATH` with no pin declaring it fails its check. Default false. */
  requirePins?: boolean;
  /** The `unclaimed` check's settings: marker paths it never reports. */
  unclaimed?: { ignore?: string[] };
  /** Data-file rules for the `schema` slot, which runs once this holds a rule. */
  schemas?: SchemaRule[];
};

/**
 * A narrower run for the stop-gate hook than for `check` itself.
 *
 * The gate fires on every turn that touched a file, and a full pipeline is
 * minutes in a large repo. Paid on every edit, that is enough friction that the
 * rational response is to turn the gate off — which loses the guarantee
 * entirely. A profile is the middle: a fast gate per turn, with the full check
 * still binding wherever it already is (a commit hook, CI).
 *
 * **A narrowed gate must say so, every time.** Its green means less than a full
 * green, and a green that quietly means less is the vacuous pass this whole
 * contract exists to prevent — the same failure as a red that means nothing,
 * inverted. `../gate.ts` puts the profile in the verdict rather than leaving the
 * reader to infer it from a slot count.
 */
export type GateProfile = Noted & {
  /** Run only these checks: each a slot, a custom check, a target or `<target>:<slot>`, as `--only` takes. */
  only?: string[];
  /** Run everything but these, named the same way. */
  skip?: string[];
  /** Affected-only mode, as `--changed`. */
  changed?: boolean;
  /**
   * A repo-owned script the generated stop-hook gate runs *before* checkride,
   * and the one supported seam for wrapping the gate.
   *
   * checkride owns the generated hook scripts and overwrites them on every
   * refresh, so a repo with something to say before the gate had nowhere to say
   * it: editing the script lost the edit, and re-pointing the harness config lost
   * it to the next `hooks add`. Naming the script *here* survives both, because
   * every write re-reads this file — which is the whole reason this is a config
   * key and not a `hooks add` flag.
   *
   * Path is relative to the repo root. Its exit code is read in the gate's own
   * vocabulary, so there is one meaning per code across the whole system: **0**
   * runs the gate, **2** blocks the turn, and anything else stands the gate down.
   * Either non-zero branch uses the script's stdout as the message, and neither
   * runs checkride at all.
   *
   * It does *not* narrow what the gate runs, so it is not part of the profile
   * clause a narrowed verdict carries — see {@link GateProfile} above.
   */
  preflight?: string;
};

/**
 * The version-pinned URL of the published config schema, for the `$schema`
 * pointer `init` writes into generated configs. The `v<version>` git tag must
 * exist at release for the URL to resolve.
 */
export function configSchemaUrl(version: string): string {
  return `https://raw.githubusercontent.com/robmclarty/checkride/v${version}/schema/checkride.config.schema.json`;
}

/**
 * Why a check is in the run: `config` when `checks` names its slot (presets
 * folded in by `extends` included), `detected` when a detection signal chose
 * its adapter, `built-in` when detection chose an adapter that needs no signal,
 * `custom` for a config-only custom check keyed by a non-catalogue name, and
 * `defaults` when the defaults file filled a slot the repo left empty or added
 * a custom check of its own.
 */
export type CheckOrigin = 'config' | 'detected' | 'built-in' | 'custom' | 'defaults';

/** A slot resolved to a concrete adapter, or marked skipped with a reason. */
export type ResolvedCheck = {
  slot: string;
  optIn: boolean;
  adapter: Adapter | null;
  skip: string | null;
  /**
   * Effective scheduling order — config `order` ?? adapter `order` ?? slot
   * `order` ?? `'any'`. `resolveChecks` sorts on this; the scheduler will wave on
   * it. Absent only on hand-built resolved checks, where it reads as `'any'`.
   */
  order?: Order;
  /**
   * True when `checks` names this slot's tool, which opts an otherwise opt-in
   * slot into the default run — so `"format": "prettier"` runs without
   * `--include` (see `selectChecks`). An entry that only tunes the slot doesn't,
   * unless detection finds it no tool, when the run lists it as skipped and says
   * so. A config `optIn: true` clears this (configure-without-opting-in): the
   * slot is marked opt-in and left out of the default run despite being named.
   */
  explicit?: boolean;
  /**
   * Why the check is in the run. Set on every check resolution gave an adapter,
   * and absent on a skipped one (and on hand-built resolved checks).
   */
  origin?: CheckOrigin;
  /**
   * With `origin: 'detected'`, the signal that matched, in the form the summary
   * records as `detected_by`: the `detect` file, a file and the table it
   * opens (`detectTable`), `package.json: scripts.<name>` (`detectScript`),
   * `package.json: <pkg>` (`detectDeps`), or a file and the key that pins
   * the tool (`detectPin`).
   */
  detectedBy?: string;
  /**
   * A custom check's declared {@link CustomCheck.skipExitCode}, validated.
   * Absent on every adapter-backed check and on custom checks that declare none.
   */
  skipExitCode?: number;
  /**
   * In multi-target mode, the target a target-scope check belongs to: it runs
   * as `<target>:<slot>`. Absent on repo-scope and top-level custom checks, and
   * on every check in implicit mode.
   */
  target?: string;
  /**
   * With {@link target}, the directory the check runs from: its target's root,
   * relative to the repo root, with `.` for the root itself.
   */
  root?: string;
  /**
   * In multi-target mode, the pack that fills the check: its target's for a
   * target-scope check, and `repo` for one that checks the repo as a whole,
   * a top-level custom check included. In implicit mode, the same for a repo
   * whose root marks a pack other than ts (R2.1), and absent in a ts one.
   */
  pack?: string;
  /**
   * True for a slot the config hasn't activated (see `Slot.activeWith`): it's
   * skipped with the reason, and a run leaves it out, `--all` included,
   * unless a token names it (D53).
   */
  inactive?: true;
  /**
   * Under `--changed`, the Go package patterns a check narrowed to (R10.4):
   * `units`, the patterns it runs over, and `total`, the workspace's module
   * count. Absent on a check that didn't narrow.
   */
  narrowed?: { units: string[]; total: number };
};

const CONFIG_FILE = DEFAULT_SUITE.configFile;

/**
 * The variable that names a config file in place of `<cwd>/checkride.config.json`,
 * the way `--config` does (the flag wins). The CLI reads it and the gate strips
 * it from the check it spawns; {@link loadConfig} never consults it.
 */
export const CONFIG_ENV = 'CHECKRIDE_CONFIG';

/**
 * The variable that names a defaults file, the way `--defaults` does (the flag
 * wins). The CLI reads it and the gate strips it from the check it spawns;
 * {@link loadDefaultsFile} never consults it.
 */
export const DEFAULTS_ENV = 'CHECKRIDE_DEFAULTS';

/**
 * The top-level keys a defaults file may hold (R13.1), `extends` aside, which
 * folds away as it loads. The rest belong to the repo alone: `targets`, which
 * only the repo knows, and `gate`, `changedBase` and `unclaimed`, which shape
 * the repo's own gate and history.
 */
const DEFAULTS_KEYS: ReadonlySet<string> = new Set(['$schema', 'note', 'checks', 'packs', 'timeout', 'requirePins', 'schemas']);

/**
 * Every top-level key a config file may hold, as the config schema's root
 * declares them. Any other is read by nothing, a typo most often, so a run,
 * `fix` and `doctor` warn about it rather than let it sit unnoticed.
 */
export const CONFIG_KEYS: ReadonlySet<string> = new Set([
  '$schema',
  'note',
  'extends',
  'timeout',
  'changedBase',
  'requirePins',
  'unclaimed',
  'schemas',
  'targets',
  'include',
  'packs',
  'gate',
  'checks',
]);

/** Where a config read reports a warning: one line, its `checkride:` prefix included. */
export type ConfigWarning = (message: string) => void;

/** One warning for each top-level key of `own`, one file's own keys, that no part of checkride reads, naming `file`. */
function unknownKeyWarnings(own: Record<string, unknown>, file: string): string[] {
  const known = [...CONFIG_KEYS].join(', ');
  return Object.keys(own)
    .filter((key) => !CONFIG_KEYS.has(key))
    .map((key) => `checkride: ${file} has an unknown top-level key ${JSON.stringify(key)}, which nothing reads (the keys are ${known})`);
}

/** Every slot of the catalogue, by name: a check under any other name is the repo's own. */
const SLOT_NAMES: ReadonlySet<string> = new Set(SLOTS.map((s) => s.name));

/**
 * One warning for each check of the repo's own that no entry of `config` gives
 * a command: a misspelled `command`, or a slot's name misspelled, leaves the
 * check out of every run, and nothing else would say so. A name's entries
 * count together, over every block, since one block can tune the command
 * another gives, and a name they only switch off means what it says.
 */
function idleCheckWarnings(config: CheckrideConfig, file: string): string[] {
  const named = Map.groupBy(checkEntries(config).filter(([, entry]) => entry !== false && entry !== null), ([name]) => name);
  return [...named]
    .filter(([name, entries]) => !SLOT_NAMES.has(name) && !entries.some(([, entry]) => isCustomCheck(entry)))
    .map(([name]) => `checkride: ${file} has a check ${JSON.stringify(name)} that gives no command, so it never runs (a check whose name isn't a slot's needs a "command"; the slots are ${[...SLOT_NAMES].join(', ')})`);
}

/**
 * Recursive deep-merge with local-wins semantics: plain objects merge key by
 * key; arrays, scalars, and type mismatches from `over` replace `base` (arrays
 * are never concatenated).
 */
function deepMerge(
  base: Record<string, unknown>,
  over: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    const b = out[k];
    out[k] = isRecord(b) && isRecord(v) ? deepMerge(b, v) : v;
  }
  return out;
}

/**
 * Throw the friendly `invalid <file>: <reason>` error, where `file` is the
 * config the reason is about: `checkride.config.json` unless the caller knows
 * the file came from `--config` or `--defaults`. The reason rides on the error
 * too, so {@link relabeled} can name the file for a check that only finds the
 * problem while resolving.
 */
function invalidConfig(reason: string, cause?: unknown, file: string = CONFIG_FILE): never {
  throw Object.assign(new Error(`invalid ${file}: ${reason}`, cause ? { cause } : undefined), { configReason: reason });
}

/**
 * The file each config loaded from a path other than `checkride.config.json`
 * came from, so an error found while resolving it names that file. A config
 * loaded from the repo's own file, or built by hand, has none.
 */
const LABELS = new WeakMap<object, string>();

/** The file a config error about `config` names. */
function labelOf(config: object | null | undefined): string {
  return (config ? LABELS.get(config) : undefined) ?? CONFIG_FILE;
}

/** Run `fn`, so a config error it throws names `file` in place of `checkride.config.json`. */
function relabeled<T>(file: string, fn: () => T): T {
  if (file === CONFIG_FILE) return fn();
  try {
    return fn();
  } catch (err) {
    const reason: unknown = isRecord(err) ? err['configReason'] : undefined;
    if (typeof reason === 'string') invalidConfig(reason, err, file);
    throw err;
  }
}

/**
 * The config's `changedBase`, validated, or `null` when it sets none. A value
 * that isn't a non-empty string is the friendly config error, read on every
 * run so a typo surfaces before the day someone passes `--changed`.
 */
export function configChangedBase(config: CheckrideConfig | null): string | null {
  const base: unknown = config?.changedBase;
  if (base === undefined) return null;
  if (typeof base !== 'string' || base.length === 0) {
    invalidConfig(`changedBase must be a non-empty string (got ${JSON.stringify(base)})`, undefined, labelOf(config));
  }
  return base;
}

const ORDER_KEYWORDS: ReadonlySet<string> = new Set(['first', 'last', 'middle', 'single', 'any']);

/** A finite number or one of the five order keywords — everything else is a config error. */
function isOrder(v: unknown): v is Order {
  return (
    (typeof v === 'number' && Number.isFinite(v)) ||
    (typeof v === 'string' && ORDER_KEYWORDS.has(v))
  );
}

/**
 * Read (and validate) a config entry's `order`. Returns `undefined` when absent;
 * throws the friendly error on anything that is not a finite number or a keyword
 * (a bogus string, `NaN`, `Infinity`). `context` names the offending check.
 */
function readOrder(entry: { order?: unknown }, context: string): Order | undefined {
  if (entry.order === undefined) return undefined;
  if (!isOrder(entry.order)) {
    invalidConfig(
      `'${context}' order must be a finite number or one of first, last, middle, single, any (got ${JSON.stringify(entry.order)})`,
    );
  }
  return entry.order;
}

/**
 * Read (and validate) a config entry's `optIn` override. Returns `undefined`
 * when absent (defer to the slot's catalogue default); throws the friendly error
 * on a non-boolean. `context` names the offending check.
 */
function readOptIn(entry: { optIn?: unknown }, context: string): boolean | undefined {
  if (entry.optIn === undefined) return undefined;
  if (typeof entry.optIn !== 'boolean') {
    invalidConfig(`'${context}' optIn must be a boolean (got ${JSON.stringify(entry.optIn)})`);
  }
  return entry.optIn;
}

/**
 * Read (and validate) a custom check's `skipExitCode`, and validate its
 * `outputFile` beside it, since both are read as the check resolves. Returns `undefined` when
 * absent; throws the friendly error on anything but an integer from 1 to 255
 * (see `skipExitCodeProblem`). `context` names the offending check.
 */
function readSkipExitCode(entry: CustomCheck, context: string): number | undefined {
  const problem = skipExitCodeProblem(entry, context) ?? outputFileProblem(entry, context);
  if (problem !== null) invalidConfig(problem);
  return entry.skipExitCode;
}

/** Carry a validated `skipExitCode` onto a resolved custom check, when it declared one. */
function withSkipExitCode(check: ResolvedCheck, skipExitCode: number | undefined): ResolvedCheck {
  return skipExitCode === undefined ? check : { ...check, skipExitCode };
}

/**
 * Validate a config entry's `note` and discard it. Nothing consumes the value —
 * that is the whole point of {@link Noted} — but a `note` that is not a string
 * is a mistake worth naming, and validating here is what keeps "it never
 * renders" from also meaning "it is never checked". `context` names the
 * offending check.
 */
function checkNote(entry: { note?: unknown }, context: string): void {
  if (entry.note !== undefined && typeof entry.note !== 'string') {
    invalidConfig(`'${context}' note must be a string (got ${JSON.stringify(entry.note)})`);
  }
}

/** True when `src` compiles as a regular expression. */
function isRegexSource(src: string): boolean {
  try {
    return new RegExp(src) instanceof RegExp;
  } catch {
    return false;
  }
}

/**
 * Validate the links built-in's `exclude`/`allowlist` off a config entry.
 * `exclude` must be a string array; `allowlist` a string array of compilable
 * regexes (a bad pattern is a friendly config error, so the check never crashes
 * on it). Validated wherever they appear so a typo surfaces as a config error,
 * not silence; whether they *attach* is `applyLinksOptions`'s call. Returns
 * `null` when the entry carries neither. `context` names the check in any error.
 */
function readLinksOptions(
  src: { exclude?: unknown; allowlist?: unknown },
  context: string,
): NonNullable<AdapterOptions['links']> | null {
  if (src.exclude === undefined && src.allowlist === undefined) return null;
  const out: NonNullable<AdapterOptions['links']> = {};
  if (src.exclude !== undefined) {
    if (!isStringArray(src.exclude)) invalidConfig(`'${context}' exclude must be an array of strings`);
    out.exclude = src.exclude;
  }
  if (src.allowlist !== undefined) {
    if (!isStringArray(src.allowlist)) invalidConfig(`'${context}' allowlist must be an array of strings`);
    const bad = src.allowlist.find((p) => !isRegexSource(p));
    if (bad !== undefined) {
      invalidConfig(`'${context}' allowlist entry ${JSON.stringify(bad)} is not a valid regular expression`);
    }
    out.allowlist = src.allowlist;
  }
  return out;
}

/** Merge slot-scoped options onto an adapter, keeping any already set. */
function withOptions(adapter: Adapter, patch: AdapterOptions): Adapter {
  return { ...adapter, options: { ...adapter.options, ...patch } };
}

/**
 * Attach a config entry's `exclude`/`allowlist` as `options.links`. A no-op on
 * any other slot (the fields are documented as links-only) — they are still
 * validated there, so a bad pattern on a mis-slotted entry is an error either
 * way. `context` names the check in the error.
 */
function applyLinksOptions(adapter: Adapter, o: UseConfig, context: string): Adapter {
  const links = readLinksOptions(o, context);
  if (links === null || adapter.slot !== 'links') return adapter;
  return withOptions(adapter, { links });
}

/**
 * Apply a config entry's `optIn` override to a resolved check. Config states the
 * effective opt-in status directly, beating the slot's catalogue default:
 * `true` marks the check opt-in *and* clears `explicit`, so naming a slot
 * configures it without opting it into the default run (reach it with
 * `--all`/`--include`); `false` forces it into the default run. Absent, or a
 * non-object entry (a bare adapter name / `false`) that cannot carry the field,
 * leaves resolution's slot-derived `optIn`/`explicit` untouched. `context` names
 * the check in any error.
 */
function applyOptIn(check: ResolvedCheck, entry: SlotConfig | undefined, context: string): ResolvedCheck {
  if (!(entry && typeof entry === 'object')) return check;
  const optIn = readOptIn(entry, context);
  if (optIn === undefined) return check;
  // optIn:true clears explicit (configured, but not auto-opted-in); optIn:false
  // forces the slot in and leaves the resolved `explicit` as it stands.
  return optIn ? { ...check, optIn, explicit: false } : { ...check, optIn };
}

/**
 * Where one file sits as an `extends` chain resolves: `stack`, the absolute
 * paths above it, so a config that (transitively) extends itself is caught as
 * a cycle; `label`, how a message names this file, the root's name for the
 * root itself or a path relative to the working directory for an inherited
 * base; and `root`, the file the chain started from, which every error's
 * `invalid <file>:` prefix names. `warn`, when given, hears about each
 * top-level key a file in the chain holds that nothing reads. `local` marks
 * the chain of a local target's file, whose presets hand over only what such
 * a file may hold. `yarn` is the package this file came from, where Yarn's
 * Plug'n'Play placed it: the `issuer` its own packages are looked up from, and
 * the `archive` its own files are read in, where it's in one.
 */
type Chain = {
  stack: readonly string[];
  label: string;
  root: string;
  contain: Root;
  warn?: ConfigWarning;
  repo?: RepoShape;
  local?: string;
  yarn?: { dir: string; issuer: string; archive: Root | null };
};

/**
 * The repo a config chain configures, as its presets' tool picks need it
 * ({@link placedPicks}): the pack its root marks (R2.1), and whether the
 * chain's root config declares `targets`. A defaults file's chain carries
 * none, since the defaults layer lands each pick on the checks that can run
 * it as it resolves.
 */
type RepoShape = { pack: string; targets: boolean };

/**
 * A config's whole chain stays in its tree. Only a file named by the caller
 * can start a chain elsewhere, as when --config points into a base checkout.
 */
function rootChain(file: string, cwd: string, warn?: ConfigWarning, source: 'repo' | 'named' | 'defaults' = 'repo'): Chain {
  const repo = workTree(cwd);
  return {
    stack: [],
    label: file,
    root: file,
    contain: source === 'repo' || underRoot(repo, file) ? repo : workTree(dirname(file)),
    ...(warn !== undefined ? { warn } : {}),
    ...(source !== 'defaults' ? { repo: { pack: implicitPack(markerAt(cwd)), targets: false } } : {}),
  };
}

/** The target-scope slots, whose tool a check's pack decides. */
const PACK_SLOTS: ReadonlySet<string> = new Set(SLOTS.filter((s) => s.scope === 'target').map((s) => s.name));

/** The repo-scope slots, which run once for the whole repo and no target's checks configure. */
const REPO_SLOTS: ReadonlySet<string> = new Set(SLOTS.filter((s) => s.scope === 'repo').map((s) => s.name));

/** The adapter a raw entry picks, by its name or `{ use }`, or `null` for one that picks none. */
function pickedAdapter(entry: unknown): string | null {
  if (typeof entry === 'string') return entry;
  return isRecord(entry) && typeof entry['use'] === 'string' ? entry['use'] : null;
}

/**
 * The pack whose adapter a raw `entry` for `slot` picks, or `null` for one
 * that picks no target-scope tool, or a tool no pack has. Adapter names are
 * unique per slot, so no two packs have it.
 */
function pickedPack(slot: string, entry: unknown): string | null {
  const adapter = pickedAdapter(entry);
  if (adapter === null || !PACK_SLOTS.has(slot)) return null;
  return Object.values(PACKS).find((p) => p.adapters.some((a) => a.name === adapter && a.slot === slot))?.name ?? null;
}

/** A slot's place in a pack's block, `packs.<pack>.checks.<slot>`. */
type PackSlot = { slot: string; pack: string };

/**
 * What an `extends` chain's files give, merged so far: their `keys`, and
 * where each top-level tool pick among them `moved` ({@link placedPicks}), so
 * that a later file's top level still says what becomes of one
 * ({@link laidOver}).
 */
type Merged = { keys: Record<string, unknown>; moved: readonly PackSlot[] };

/** `keys` with none of their picks moved. */
function unmoved(keys: Record<string, unknown>): Merged {
  return { keys, moved: [] };
}

/** What `packs.<pack>.checks` holds in `keys`, empty when there is no such block. */
function packChecks(keys: Record<string, unknown>, pack: string): Record<string, unknown> {
  const block = isRecord(keys['packs']) ? keys['packs'][pack] : undefined;
  return isRecord(block) && isRecord(block['checks']) ? block['checks'] : {};
}

/** `keys` with each of `entries` merged into its place. */
function intoPacks(keys: Record<string, unknown>, entries: readonly (PackSlot & { entry: unknown })[]): Record<string, unknown> {
  return entries.reduce((merged, { slot, pack, entry }) => deepMerge(merged, { packs: { [pack]: { checks: { [slot]: entry } } } }), keys);
}

/**
 * `own`, the keys of a preset's file, with each top-level tool pick for a
 * target-scope slot that can't apply at the top level moved into the
 * `packs.<pack>.checks` block of the pack whose adapter it names, so it
 * reaches only the checks that can run it, as a defaults file's does. A pick
 * can't apply at the top level when the repo declares targets, where a
 * top-level entry only switches a slot off or tunes it (V6), or when the
 * pack the repo's root marks has no such adapter, where it would switch the
 * root's own tool off. So a fleet preset's `"lint": "oxlint"` lands on a ts
 * root or target and leaves a go one to golangci-lint. A pick the root's
 * pack can run stays where it is, and deep-merges with the repo's own entry
 * as it always has; so does one that names no pack's adapter, a custom
 * command, and an entry that only switches a slot off or tunes it. The
 * file's own pack block wins over a pick moved into it.
 */
function placedPicks(own: Record<string, unknown>, repo: RepoShape): Merged {
  const checks = own['checks'];
  if (!isRecord(checks)) return unmoved(own);
  const moves = Object.entries(checks).flatMap(([slot, entry]) => {
    const pack = pickedPack(slot, entry);
    return pack === null || (pack === repo.pack && !repo.targets) ? [] : [{ slot, pack, entry }];
  });
  const landed = moves.filter(({ slot, pack }) => !Object.hasOwn(packChecks(own, pack), slot));
  const top = Object.fromEntries(Object.entries(checks).filter(([slot]) => !moves.some((m) => m.slot === slot)));
  return { keys: intoPacks({ ...own, checks: top }, landed), moved: landed.map(({ slot, pack }) => ({ slot, pack })) };
}

/**
 * `above`, a later file of a chain, merged over `below`, the ones before it.
 * What `above` says at its top level of a slot whose pick moved reaches the
 * pick too, so a `false` there drops the check and tuning tunes it, wherever
 * the pick went.
 */
function laidOver(below: Merged, above: Merged): Merged {
  const said = isRecord(above.keys['checks']) ? above.keys['checks'] : {};
  const settled = below.moved.flatMap(({ slot, pack }) => {
    const entry = settledPick(packChecks(below.keys, pack)[slot], said[slot]);
    return entry === undefined ? [] : [{ slot, pack, entry }];
  });
  // A pick `above` writes over in the pack's own block is that block's from here on.
  const still = below.moved.filter(({ slot, pack }) => !Object.hasOwn(packChecks(above.keys, pack), slot));
  return { keys: deepMerge(intoPacks(below.keys, settled), above.keys), moved: [...still, ...above.moved] };
}

/**
 * What `said`, a later file's top-level entry for a slot, makes of the moved
 * `pick`, or `undefined` when it leaves the pick alone: it says nothing, or
 * picks a tool or a command of its own, which can only be for another pack.
 */
function settledPick(pick: unknown, said: unknown): unknown {
  if (said === false) return false;
  if (!isRecord(said) || 'use' in said || 'command' in said) return undefined;
  const use = pickedAdapter(pick);
  return use === null ? said : { use, ...said };
}

/**
 * `own`, the keys of a preset's file, over `presets`, the ones it extends,
 * with its tool picks placed ({@link placedPicks}). As any later entry does, a
 * pick replaces what they say of its slot at their top level, or merges with
 * it where both are objects, and it takes that along when it moves. So a base
 * preset's `"test": false` doesn't outlive the `"test": "vitest"` of the
 * preset that extends it, for a go target any more than for a ts one.
 */
function extending(presets: Merged, own: Record<string, unknown>, repo: RepoShape): Merged {
  const picks = isRecord(own['checks']) ? own['checks'] : {};
  const said = Object.entries(isRecord(presets.keys['checks']) ? presets.keys['checks'] : {});
  const replaced = said.filter(([slot]) => pickedPack(slot, picks[slot]) !== null);
  if (replaced.length === 0) return laidOver(presets, placedPicks(own, repo));
  const rest = said.filter((entry) => !replaced.includes(entry));
  const below = { ...presets, keys: { ...presets.keys, checks: Object.fromEntries(rest) } };
  return laidOver(below, placedPicks(deepMerge({ checks: Object.fromEntries(replaced) }, own), repo));
}

/** Read and parse a config file into an object, or throw a friendly error. */
function parseConfigJson(absPath: string, chain: Pick<Chain, 'root' | 'label'>): Record<string, unknown> {
  let raw: unknown;
  try {
    if (!lstatSync(absPath).isFile()) throw new Error(`${chain.label} must be a regular file`);
    raw = JSON.parse(withoutMark(readFileSync(absPath, 'utf8')));
  } catch (err) {
    const reason = errorMessage(err);
    invalidConfig(chain.label === chain.root ? reason : `${reason} (in ${chain.label})`, err, chain.root);
  }
  if (!isRecord(raw)) invalidConfig(`${chain.label} is not a JSON object`, undefined, chain.root);
  return raw;
}

/** Normalize an `extends` field (absent / single / array) into a list. */
function normalizeExtends(ext: unknown): unknown[] {
  return ext === undefined ? [] : Array.isArray(ext) ? ext : [ext];
}

/** True when an `extends` entry is a file path, relative or absolute, and not a package's name. */
function isFilePath(spec: string): boolean {
  return spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../') || isAbsolute(spec);
}

/**
 * Refuse what an `extends` entry can't be: anything but a string, and in the
 * standalone binary a package's name (R14.1). The binary carries no
 * `node_modules` resolution of its own and a repo it checks may have no Node
 * at all, so a preset there is a file the repo holds. The error names the
 * entry and the file that holds it, which may sit files down a chain.
 */
function assertExtendsEntry(spec: unknown, chain: Chain): asserts spec is string {
  if (typeof spec !== 'string') invalidConfig(`extends entries must be strings (in ${chain.label})`, undefined, chain.root);
  if (!runtime().packagePresets && !isFilePath(spec)) {
    invalidConfig(`package presets need the npm distribution; use a file path: extends "${spec}" (in ${chain.label})`, undefined, chain.root);
  }
}

/**
 * Resolve and left-to-right merge every base config named in `specs`, which
 * the file at `absPath` extends, each looked for `from` that file's path. A
 * local target's file takes from each only what such a file may hold
 * ({@link heldByLocal}).
 */
function resolveExtends(specs: readonly unknown[], absPath: string, chain: Chain, from: string = absPath): Merged {
  const { label, root } = chain;
  let merged = unmoved({});
  for (const spec of specs) {
    assertExtendsEntry(spec, chain);
    const { path: baseAbs, chain: within } = presetPath(from, spec, chain);
    const base = resolveConfigFile(baseAbs, { ...within, stack: [...chain.stack, absPath], label: relative(process.cwd(), baseAbs) });
    const problem = presetProblem(base.keys, spec, label) ?? presetIncludeProblem(base.keys, spec, chain);
    if (problem !== null) invalidConfig(problem, undefined, root);
    merged = laidOver(merged, chain.local === undefined ? base : unmoved(heldByLocal(base.keys, REPO_SLOTS)));
  }
  return merged;
}

/**
 * Why preset `base`, which `spec` names, can't set `include`, or `null`: like
 * `targets`, the files a repo includes are the repo's own to say. A local
 * target's file is the exception, since its `include` is a list of globs.
 */
function presetIncludeProblem(base: Record<string, unknown>, spec: string, chain: Chain): string | null {
  if (chain.local !== undefined || !('include' in base)) return null;
  return `extends ${show(spec)} sets include (in ${chain.label}): a preset can't know a repo's files, so only the repo's own config may include them`;
}

/**
 * Refuse a preset outside the tree before asking whether it exists. A
 * missing file inside can still be a shorthand for a .json file. A package's
 * archive in Yarn's cache is outside, and a preset from it may name its other files.
 */
function containedPreset(abs: string, spec: string, chain: Chain): string | null {
  const archive = chain.yarn?.archive ?? null;
  const inTree = locatedSync(chain.contain, abs);
  const where = inTree === 'outside' && archive !== null ? locatedSync(archive, abs) : inTree;
  if (where === 'outside') {
    const who = chain.local === undefined ? 'checkride reads no config' : "a local target's file reads nothing";
    invalidConfig(`extends "${spec}" (in ${chain.label}) resolves outside the repository, where ${who}`, undefined, chain.root);
  }
  return where === 'missing' ? null : where.inside;
}

/** `chain` for the files of `pkg`, which Yarn placed. */
function inYarnPackage(chain: Chain, { dir, issuer, archive }: YarnPackage): Chain {
  return { ...chain, yarn: { dir: resolve(dir), issuer, archive: archive === null ? null : repoRoot(archive) } };
}

/**
 * Keep a virtual package's identity for its own files, so its peers still
 * resolve. A relative path can cross into a different workspace. There, as
 * for any ordinary folder, Yarn should look up the file's own dependencies.
 * The right to read an archive stays with the files in its package too.
 */
function chainForPreset(chain: Chain, path: string): Chain {
  const { yarn, ...plain } = chain;
  if (yarn === undefined) return chain;
  // A cache can be reached by two names, such as /var and /private/var on macOS.
  if (yarn.archive !== null) return underRoot(yarn.archive, path) ? chain : plain;
  return dirname(yarn.issuer) !== yarn.dir && path.startsWith(yarn.dir + sep) ? chain : plain;
}

/** Why a package can't be found in a repo whose install is Yarn's Plug'n'Play, from a process with no map of it. */
const NOT_THROUGH_YARN = "Yarn's Plug'n'Play keeps this repo's packages, and only a process Yarn starts can look one up: run it as `yarn checkride`";

/** The package `spec` names for the file at `from`, where a map Yarn loaded places it. */
function placedByYarn(from: string, spec: string, chain: Chain): YarnPackage | null {
  if (isFilePath(spec)) return null;
  return yarnPackage(chain.yarn?.issuer ?? join(realPath(dirname(from)), basename(from)), spec);
}

/** A missing package warrants Yarn's hint only where the repo itself shows a Plug'n'Play install. */
function needsYarn(from: string, root: Root): boolean {
  const cwd = realPath(dirname(from));
  const present = (file: string): boolean => typeof locatedSync(root, file) === 'object';
  return isPnPInstall(cwd, present) && nearestPackageManager(cwd, root.real) === 'yarn';
}

/**
 * Find a file or an installed preset without probing outside the chain's
 * tree: its path, and the chain its own presets resolve by. The one path
 * outside is a package in an archive of Yarn's, which only Yarn's own map
 * leads to: a config can name the package, and never the archive.
 */
function findPreset(from: string, spec: string, chain: Chain): { path: string; chain: Chain } {
  const pkg = placedByYarn(from, spec, chain);
  const within = pkg === null ? chain : inYarnPackage(chain, pkg);
  const locate = (abs: string): string | null => containedPreset(abs, spec, within);
  const path = pkg === null ? presetFile(from, spec, isFilePath(spec), chain.contain.real, locate) : packagePreset(pkg.dir, pkg.key, locate);
  if (path !== null) return { path, chain: chainForPreset(within, path) };
  const unmapped = pkg === null && namesPackage(spec) && needsYarn(from, chain.contain);
  throw new Error(unmapped ? NOT_THROUGH_YARN : 'file not found');
}

/** The preset `spec` names, as {@link findPreset} finds it, or a config error saying why there is none. */
function presetPath(from: string, spec: string, chain: Chain): { path: string; chain: Chain } {
  try {
    return findPreset(from, spec, chain);
  } catch (err) {
    if (isRecord(err) && 'configReason' in err) throw err;
    return invalidConfig(`cannot resolve extends "${spec}" (in ${chain.label}): ${errorMessage(err)}`, err, chain.root);
  }
}

/**
 * Read, parse, and fully resolve a config file's `extends` chain into a single
 * merged object, with `extends` folded away. Each file's own unknown keys are
 * reported as it's read, before presets merge in, so a warning names the file
 * that holds the key, the repo's own or a preset. Each preset of a repo's
 * config has its tool picks placed where they can run ({@link placedPicks});
 * the repo's own stay where it wrote them. `from` is the path a command knows
 * the root config by, where `absPath` is the file a link there leads to: its
 * presets are found beside the link.
 */
function resolveConfigFile(absPath: string, chain: Chain, from: string = absPath): Merged {
  if (chain.stack.includes(absPath)) {
    invalidConfig(`circular extends: ${[...chain.stack, absPath].map((p) => relative(process.cwd(), p)).join(' -> ')}`, undefined, chain.root);
  }
  const parsed = parseConfigJson(absPath, chain);
  if (chain.warn !== undefined) for (const warning of keyWarnings(parsed, chain)) chain.warn(warning);
  const { extends: ext, ...own } = parsed;
  const presets = resolveExtends(normalizeExtends(ext), absPath, rootedChain(chain, own), from);
  return chain.repo === undefined || chain.stack.length === 0 ? laidOver(presets, unmoved(own)) : extending(presets, own, chain.repo);
}

/** The warnings for what the file `parsed`, which `chain` names, holds that nothing reads: a local chain's by what a local file holds. */
function keyWarnings(parsed: Record<string, unknown>, chain: Chain): string[] {
  return chain.local === undefined ? unknownKeyWarnings(parsed, chain.label) : unreadWarnings(parsed, chain.label, chain.local, REPO_SLOTS);
}

/**
 * `chain`, with its repo's `targets` read from `own` when `own` is the root
 * config's, the one file whose `targets` count; a preset's chain keeps the
 * root's.
 */
function rootedChain(chain: Chain, own: Record<string, unknown>): Chain {
  if (chain.repo === undefined || chain.stack.length > 0) return chain;
  return { ...chain, repo: { ...chain.repo, targets: declaresTargets(own) } };
}

/**
 * Hold a merged config to the rules its `targets`, `packs` and companion keys
 * keep (see `configProblem`), with `cwd` as the repo root its target roots
 * must exist under, and throw the friendly error, naming `file`, on the first
 * one it breaks. A config from a file other than the repo's own remembers its
 * name, for the errors resolution finds later. A config with local targets
 * is held to them composed with their files, named `localFile` at each root,
 * so a broken local file stops the load; the config comes back as written.
 * `local.warn` hears about each check that gives nothing to run.
 */
function validated(config: Record<string, unknown>, cwd: string, file: string, local: { file: string; warn?: ConfigWarning; named?: boolean }): CheckrideConfig {
  if (file !== CONFIG_FILE) LABELS.set(config, file);
  if (local.named === true) NAMED.add(config);
  // Composing holds the composed config to every rule, so only a config with no local target is left to check here.
  const whole = composed(config, cwd, local.file, local.warn);
  if (whole === config) assertShape(config, cwd, local.file);
  else COMPOSED.set(config, { at: resolve(cwd, local.file), whole });
  if (local.warn !== undefined) for (const warning of idleCheckWarnings(whole, file)) local.warn(warning);
  return config;
}

/** Throw the friendly error for the first rule `config` breaks, read as the repo's own with local files named `localFile`, and `declaredIn` naming the included file each target came from. */
function assertShape(config: Record<string, unknown>, cwd: string, localFile: string, declaredIn?: ReadonlyMap<string, string>): void {
  const problem = shapeProblem(config, cwd, 'repo', { localFile, ...(declaredIn === undefined ? {} : { declaredIn }) }) ?? schemaClashProblem({ config, defaults: null });
  if (problem !== null) invalidConfig(problem, undefined, labelOf(config));
}

/**
 * The first rule a config of `layer` breaks, or `null`: the targets module's
 * rules, with the `schema` module's for the `schemas` key handed in, since
 * that module owns them and reads the targets module itself. The one place
 * the two are joined, for the repo's config and a defaults file alike.
 */
function shapeProblem(
  config: Record<string, unknown>,
  cwd: string,
  layer: 'repo' | 'defaults',
  files: { localFile?: string; declaredIn?: ReadonlyMap<string, string> } = {},
): string | null {
  return configProblem(config, { cwd, layer, schemas: schemaRulesProblem, ...files });
}

/**
 * Each loaded config composed with the files it includes and its local
 * targets' files, and the config file `at` whose repo they were read in. A
 * config a caller built is never here, since the same object may be handed in
 * for two repos, or again once a file has changed.
 */
const COMPOSED = new WeakMap<object, { at: string; whole: CheckrideConfig }>();

/** The composed configs, each of which composes to itself. */
const WHOLE = new WeakSet<object>();

/** The configs a path outside the repo's own named (`--config`, `CHECKRIDE_CONFIG`), which can't include: an included file's roots are relative to a file inside the repo. */
const NAMED = new WeakSet<object>();

/** For each composed config that includes files, the file that declares each of its targets. */
const DECLARED_IN = new WeakMap<object, ReadonlyMap<string, string>>();

/** For each composed config that includes files, each included file with the file that includes it. */
const INCLUDED_BY = new WeakMap<object, ReadonlyMap<string, string>>();

/**
 * `config` as a run reads it. First the files it includes join it: each
 * directory `include` lists holds a config file named `fileName`, whose
 * targets, roots relative to itself, join the config's own as one flat set,
 * and which may include others. Then each local target is composed with its
 * file: the entry's `root` and `local`, and the `lang`, `checks`, `include`,
 * `exclude` and `timeout` that `<root>/<fileName>` holds, presets folded in.
 *
 * A config with neither comes back as it is, and so does one already
 * composed. The composed config is held to every rule a config keeps, so a
 * broken included or local file is the friendly config error, naming that
 * file. A loaded config's files are read once, as it loads: a later call
 * returns that answer, and warns about nothing again.
 */
function composed(config: CheckrideConfig, cwd: string, fileName: string, warn?: ConfigWarning): CheckrideConfig {
  if (WHOLE.has(config) || (config.include === undefined && !declaresLocal(config.targets))) return config;
  const known = COMPOSED.get(config);
  if (known?.at === resolve(cwd, fileName)) return known.whole;
  const label = labelOf(config);
  const read: LocalRead = { cwd, contain: repoRoot(cwd), label, ...(warn === undefined ? {} : { warn }) };
  const joined = withIncluded(config, fileName, read);
  const whole = withLocalFiles(joined.config, fileName, read, joined.declaredIn);
  if (label !== CONFIG_FILE) LABELS.set(whole, label);
  assertShape(whole, cwd, fileName, joined.declaredIn);
  remember(whole, joined);
  return whole;
}

/** Record `whole` as composed, with what its included files declare and which file includes each, where it includes any. */
function remember(whole: object, files: { declaredIn: ReadonlyMap<string, string>; includedBy: ReadonlyMap<string, string> }): void {
  WHOLE.add(whole);
  if (files.declaredIn.size > 0) DECLARED_IN.set(whole, files.declaredIn);
  if (files.includedBy.size > 0) INCLUDED_BY.set(whole, files.includedBy);
}

/**
 * `config`, its included files already joined, with each local target
 * composed with the file at its root, named `fileName`. The local entries
 * are held to their own rules first, so no file is read for an entry that
 * breaks one. A config whose `targets` is no object comes back as it is,
 * for the config's rules to name.
 */
function withLocalFiles(config: Record<string, unknown>, fileName: string, read: LocalRead, declaredIn: ReadonlyMap<string, string>): Record<string, unknown> {
  const targets = config['targets'];
  if (!isRecord(targets)) return config;
  const problem = localTargetsProblem(targets, read.cwd, fileName, declaredIn);
  if (problem !== null) invalidConfig(problem, undefined, read.label);
  const entries = Object.entries(targets).map(([name, entry]) => {
    if (!isLocalEntry(entry)) return [name, entry];
    return [name, composedEntry(entry, readLocalFile(name, localFileOf(String(entry['root']), fileName), read))];
  });
  return { ...config, targets: Object.fromEntries(entries) };
}

/**
 * `config` with the targets of every file it includes joined to its own, and
 * `include` folded away, with the included file that declares each target
 * one declares. A config that includes nothing comes back as it is.
 */
function withIncluded(
  config: CheckrideConfig,
  fileName: string,
  read: LocalRead,
): { config: Record<string, unknown>; declaredIn: ReadonlyMap<string, string>; includedBy: ReadonlyMap<string, string> } {
  const { include, ...rest } = config;
  if (include === undefined) return { config, declaredIn: new Map(), includedBy: new Map() };
  if (NAMED.has(config)) {
    invalidConfig(
      "a config named by --config or CHECKRIDE_CONFIG can't include: an included file's roots are relative to a file inside the repo, and this one can sit outside it. Declare the targets here, or make them local",
      undefined,
      read.label,
    );
  }
  const own: unknown = config.targets;
  // A `targets` that is no object is the config's own problem to report, before any file is read.
  if (own !== undefined && !isRecord(own)) {
    LABELS.set(rest, read.label);
    assertShape(rest, read.cwd, fileName);
  }
  const top: DeclaringFile = { file: fileName, dir: '.', targets: isRecord(own) ? own : {} };
  const files = [top, ...includedFiles(include, top, fileName, read, [fileName])];
  const joined = joinedTargets(files);
  if (typeof joined === 'string') invalidConfig(joined, undefined, read.label);
  if (Object.keys(joined.targets).length === 0) {
    const included = files.slice(1).map((f) => f.file).join(', ') || 'no directory';
    invalidConfig(`include names ${included}, and no file declares a target: declare one, or drop include`, undefined, read.label);
  }
  // Only the included files' targets are recorded: a target of the config's own needs no file named.
  const declaredIn = new Map([...joined.declaredIn].filter(([, file]) => file !== fileName));
  const includedBy = new Map(files.flatMap((f) => (f.by === undefined ? [] : [[f.file, f.by] as const])));
  return { config: { ...rest, targets: joined.targets }, declaredIn, includedBy };
}

/**
 * Every file the `include` list of `from` reaches, depth first in list
 * order, each read where it really is in the repository. `trail` is the
 * chain of files that led here, which a file that includes one of them
 * closes into a cycle. A file reached twice by any other road would declare
 * its targets twice, and {@link joinedTargets} names it.
 */
function includedFiles(include: unknown, from: DeclaringFile, fileName: string, read: LocalRead, trail: readonly string[]): DeclaringFile[] {
  const problem = includeListProblem(include, from.file);
  if (problem !== null) invalidConfig(problem, undefined, read.label);
  const entries: string[] = Array.isArray(include) ? include.filter((entry) => typeof entry === 'string') : [];
  return entries.flatMap((entry) => {
    const dir = includedDir(from.dir, entry);
    const file = localFileOf(dir, fileName);
    if (trail.includes(file)) invalidConfig(`circular include: ${[...trail, file].join(' -> ')}`, undefined, read.label);
    const parsed = readIncludedFile(file, from.file, read);
    const declaring: DeclaringFile = { file, dir, targets: isRecord(parsed['targets']) ? parsed['targets'] : {}, by: from.file };
    const deeper = parsed['include'] === undefined ? [] : includedFiles(parsed['include'], declaring, fileName, read, [...trail, file]);
    return [declaring, ...deeper];
  });
}

/**
 * The included file at `file`, relative to the repo root, which `by`
 * includes: parsed, and held to the keys an included file may hold. Like a
 * local target's, it's read only where it really is in the repository, and a
 * missing one is a config error naming its path.
 */
function readIncludedFile(file: string, by: string, read: LocalRead): Record<string, unknown> {
  const where = locatedSync(read.contain, join(read.cwd, file));
  if (where === 'missing') invalidConfig(`${by} includes ${file}, which is missing`, undefined, read.label);
  if (where === 'outside') invalidConfig(`${by} includes ${file}, which resolves outside the repository, where checkride reads no config`, undefined, read.label);
  const parsed = parseConfigJson(where.inside, { label: file, root: read.label });
  const problem = includedFileProblem(parsed, file);
  if (problem !== null) invalidConfig(problem, undefined, read.label);
  return parsed;
}

/**
 * The file that declares each target of `config`, a composed config, by the
 * target's name, for the targets an included file declares; `null` for a
 * config that includes no file, whose targets are all its own.
 */
export function declaringFiles(config: CheckrideConfig | null): ReadonlyMap<string, string> | null {
  return (config === null ? undefined : DECLARED_IN.get(config)) ?? null;
}

/** What reading a local target's file needs: the repo, as given and as the containment rule reads it, the file every error names, and where warnings go. */
type LocalRead = { cwd: string; contain: Root; label: string; warn?: ConfigWarning };

/**
 * The file of local target `name` at `file`, relative to the repo root, with
 * its presets folded in. The file is read only where it really is in the
 * repository, and a missing one is a config error, as is a key it writes
 * that belongs to the whole repo. A preset it extends is written for a root
 * config, so the local file takes from it only what a local file may hold,
 * each other key dropped with a warning naming the preset, and leaves a tool
 * pick that only another pack can run to the targets that can.
 */
function readLocalFile(name: string, file: string, read: LocalRead): Record<string, unknown> {
  const where = locatedSync(read.contain, join(read.cwd, file));
  if (where === 'missing') {
    invalidConfig(`targets.${name} is local, and its file ${file} is missing: a local target keeps its lang and its checks there`, undefined, read.label);
  }
  if (where === 'outside') {
    invalidConfig(`targets.${name} is local, and its file ${file} resolves outside the repository, where checkride reads no config`, undefined, read.label);
  }
  const chain: Chain = { stack: [], label: file, root: read.label, local: file, contain: read.contain, ...(read.warn === undefined ? {} : { warn: read.warn }) };
  const parsed = parseConfigJson(where.inside, chain);
  const problem = localFileProblem(parsed, file, CONFIG_KEYS);
  if (problem !== null) invalidConfig(problem, undefined, read.label);
  if (read.warn !== undefined) for (const warning of keyWarnings(parsed, chain)) read.warn(warning);
  const { extends: ext, ...own } = parsed;
  const inherited = resolveExtends(normalizeExtends(ext), where.inside, chain).keys;
  return deepMerge(runnableBy(inherited, own['lang'] ?? inherited['lang']), own);
}

/**
 * `inherited`, what a local file's presets hand it, without each tool pick
 * for a target-scope slot that names another pack's adapter and none of pack
 * `lang`'s: a root config moves such a pick to the pack that can run it
 * ({@link placedPicks}), and a local target is one pack's, so the pick is
 * for some other target. A pick no pack has stays, for the target's rules to
 * name.
 */
function runnableBy(inherited: Record<string, unknown>, lang: unknown): Record<string, unknown> {
  const checks = inherited['checks'];
  if (!isRecord(checks) || typeof lang !== 'string') return inherited;
  const runs = ([slot, entry]: [string, unknown]): boolean => {
    const pack = pickedPack(slot, entry);
    return pack === null || pack === lang;
  };
  return { ...inherited, checks: Object.fromEntries(Object.entries(checks).filter(runs)) };
}

/**
 * The config a directory belongs to: the repo root it sits at, its path, the
 * directory's own path below that root, the targets a run from that directory
 * covers, and the local target the directory is inside, `null` beside an
 * included file.
 */
export type Claim = { root: string; file: string; at: string; targets: string[]; local: string | null };

/**
 * The config that claims `cwd`, a directory inside the git work tree whose
 * top level is `top`, or `null` when none does and a command reads `cwd` as
 * it is. A config claims a directory inside one of its local targets, and
 * the directory of a file it includes. The search runs over the directories
 * above `cwd`, up to `top` and no further, and the highest config that
 * claims it wins, since a local or an included file is itself a config
 * further down. `fileName` is the name the config goes by, a named suite's
 * for one.
 *
 * It never crosses a config that doesn't claim the directory: a config file
 * between the two that is neither a local target's file nor an included one
 * is a project of its own, and `cwd` belongs to it.
 *
 * `targets` is what a run from `cwd` covers: beside an included file, every
 * target that file and the files it includes declare; otherwise every target
 * rooted at `cwd` or below, or the local target `cwd` sits inside.
 */
export function claimingConfig(cwd: string, top: string, fileName: string = CONFIG_FILE): Claim | null {
  const from = realPath(cwd);
  const above = dirsUpTo(from, realPath(top)).slice(1);
  for (const root of above.toReversed()) {
    const whole = candidateConfig(root, fileName);
    if (whole === null) continue;
    const below = relative(root, from).split(sep).join('/');
    const claimed = claimedTargets(whole, below);
    if (claimed !== null && !crossesAnother(whole, root, below, fileName)) return { root, file: join(root, fileName), at: below, ...claimed };
  }
  return null;
}

/**
 * The config at `root`, composed, as a candidate for claiming a directory
 * below it; `null` for one that can't be read and shows no sign of claiming
 * anything, which is some other project's to report. A config that declares
 * a local target or includes a file, and can't be read, is the error: the
 * directory may be its own, and reading the directory alone would give a
 * second, wrong verdict.
 */
function candidateConfig(root: string, fileName: string): CheckrideConfig | null {
  try {
    const config = loadConfig(root, undefined, fileName);
    return config === null ? null : composed(config, root, fileName);
  } catch (error) {
    if (!mayClaim(root, fileName)) return null;
    const reason = errorMessage(error);
    throw new Error(`${reason} (in ${join(root, fileName)}, the config above this directory)`, { cause: error });
  }
}

/** True when the config file at `path`, read as plain JSON, declares a local target or includes a file: the two ways a config claims a directory below it. */
function mayClaim(root: string, file: string): boolean {
  const raw = parseRecord(readInside(workTree(root), join(root, file)));
  if (raw === null) return false;
  // A local target's own file has an `include` too, a list of globs, beside its `lang`.
  return declaresLocal(raw['targets']) || (raw['include'] !== undefined && raw['lang'] === undefined);
}

/** True when `path`, relative to the repo root, is `dir` or sits below it. */
function isAtOrBelow(path: string, dir: string): boolean {
  return dir === '.' || dir === '' || path === dir || path.startsWith(`${dir}/`);
}

/**
 * The targets a run from `below`, a directory relative to the root of the
 * composed config `whole`, covers, and the innermost local target around it,
 * or `null` when `whole` doesn't claim it.
 */
function claimedTargets(whole: CheckrideConfig, below: string): Pick<Claim, 'targets' | 'local'> | null {
  const included = includedAt(whole, below);
  if (included !== null) return { targets: included, local: null };
  const targets = Object.entries(whole.targets ?? {}).map(([name, target]) => ({ name, root: normalizeRoot(target.root), local: target.local === true }));
  const [around] = targets.filter((t) => t.local && isAtOrBelow(below, t.root)).toSorted((a, b) => b.root.length - a.root.length);
  if (around === undefined) return null;
  const under = targets.filter((t) => isAtOrBelow(t.root, below)).map((t) => t.name);
  // Above no target's root, a run covers the local target that holds the directory.
  return { targets: under.length > 0 ? under : [around.name], local: around.name };
}

/**
 * The targets the included file in `below` declares, with those of every
 * file it includes in turn, or `null` when `whole` includes no file there,
 * or that file's tree declares none.
 */
function includedAt(whole: CheckrideConfig, below: string): string[] | null {
  const includedBy = INCLUDED_BY.get(whole) ?? new Map<string, string>();
  const file = [...includedBy.keys()].find((included) => posix.dirname(included) === below);
  if (file === undefined) return null;
  const reaches = (from: string | undefined): boolean => from !== undefined && (from === file || reaches(includedBy.get(from)));
  const names = [...(DECLARED_IN.get(whole) ?? [])].filter(([, declaring]) => reaches(declaring)).map(([name]) => name);
  return names.length > 0 ? names : null;
}

/**
 * True when a config file sits between the root of `whole` and `below`,
 * `below` included, that isn't part of `whole`: neither a local target's
 * file nor an included one. Such a file is a project of its own.
 */
function crossesAnother(whole: CheckrideConfig, root: string, below: string, fileName: string): boolean {
  const contain = repoRoot(root);
  const locals = Object.values(whole.targets ?? {}).flatMap((target) => (target.local === true ? [localFileOf(target.root, fileName)] : []));
  const parts = new Set([...locals, ...(INCLUDED_BY.get(whole) ?? new Map<string, string>()).keys()]);
  const segments = below.split('/');
  return segments.some((_, i) => {
    const file = localFileOf(segments.slice(0, i + 1).join('/'), fileName);
    return !parts.has(file) && locatedSync(contain, file) !== 'missing';
  });
}

/**
 * `config` as a run reads it: the targets of each file it includes joined to
 * its own, and each local target composed with the file at its root,
 * `<root>/checkride.config.json`, or the file name `suite` fixes for a named
 * suite. {@link loadConfig} returns a config as written, and so
 * does a caller that builds one by hand; this is where the two, and a
 * `--config` file, become the config resolution reads, so all three compose
 * the same way. `null`, and a config with no included file and no local
 * target, come back as they are. A broken local file is the friendly config error, and `warn` hears
 * about each key a local file or its preset holds that nothing reads.
 */
export function composedConfig(config: CheckrideConfig | null, cwd: string, suite: Suite = DEFAULT_SUITE, warn?: ConfigWarning): CheckrideConfig | null {
  if (config === null) return null;
  const whole = composed(config, cwd, suite.configFile, warn);
  // A programmatic caller can supply targets without ever loading a config
  // file. Check their roots before any per-target dependency or pin lookup.
  if (whole.targets !== undefined) {
    const tree = workTree(cwd);
    for (const { name, root } of configuredTargets(whole) ?? []) {
      if (isAbsoluteForm(root) || hasParentSegment(root) || locatedSync(tree, resolve(cwd, root)) === 'outside') {
        invalidConfig(`targets.${name}.root ${show(root)} must be a relative directory inside the repository`, undefined, labelOf(config));
      }
    }
  }
  return whole;
}

/**
 * Read, resolve and validate `checkride.config.json` from `cwd`, or `null`
 * when absent. Any `extends` presets (file paths or package specifiers) are
 * resolved and merged in — local keys win, arrays replace — with `extends`
 * folded away. `warn`, when given, hears about each top-level key a file
 * holds that nothing reads, and each check that gives nothing to run. `file`
 * names another config at the root of `cwd` to read in its place, a named
 * suite's `checkride.<name>.config.json`, and every error then names that
 * file, by its short name.
 *
 * The config comes back as the file wrote it: a local target's entry holds
 * its `root` and `local` alone. Its file, `<root>/<file>`, is read as the
 * config loads, so a broken one is an error here, and {@link composedConfig}
 * is what folds it in.
 */
export function loadConfig(cwd: string, warn?: ConfigWarning, file: string = CONFIG_FILE): CheckrideConfig | null {
  const chain = rootChain(file, cwd, warn);
  const path = resolve(cwd, file);
  const at = configSource(path, chain);
  if (at === null) return null;
  return validated(resolveConfigFile(at, chain, path).keys, cwd, file, { file, ...(warn === undefined ? {} : { warn }) });
}

/** The root config itself gets the same check as a file it includes. */
function configSource(path: string, chain: Chain): string | null {
  const at = locatedSync(chain.contain, path);
  if (at === 'outside') invalidConfig(`${chain.label} resolves outside the repository, where checkride reads no config`, undefined, chain.root);
  if (at === 'missing') {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) invalidConfig(`${chain.label} is a broken symlink`, undefined, chain.root);
    return null;
  }
  return at.inside;
}

/** A file the caller explicitly named can't stand down as an absent default config does. */
function namedSource(path: string, chain: Chain): Record<string, unknown> {
  const at = configSource(path, chain);
  if (at === null) invalidConfig('file not found', undefined, chain.root);
  return resolveConfigFile(at, chain, path).keys;
}

/**
 * True when the config in `cwd` is a local target's own file, which alone sets
 * a top-level `lang`, itself or in a preset. {@link loadConfig} would read it
 * as a repo's own, and take the files its `include` lists for configs.
 */
export function holdsLocalFile(cwd: string): boolean {
  const chain = rootChain(CONFIG_FILE, cwd);
  const path = resolve(cwd, CONFIG_FILE);
  const at = configSource(path, chain);
  return at !== null && resolveConfigFile(at, chain, path).keys['lang'] !== undefined;
}

/**
 * Resolve and validate `raw` as though it were the config file at `path`: its
 * `extends` resolve against that file, and the merged result keeps every rule
 * {@link loadConfig} holds a file to. For a command that edits a config before
 * writing it (`target add`), so a change that would break the file stops,
 * with the same exit-2 error, before anything lands.
 */
export function validateConfigObject(raw: Record<string, unknown>, path: string, cwd: string): CheckrideConfig {
  const { extends: ext, ...own } = raw;
  const label = relative(cwd, path) === CONFIG_FILE ? CONFIG_FILE : path;
  const presets = resolveExtends(normalizeExtends(ext), path, rootedChain(rootChain(label, cwd), own));
  return validated(laidOver(presets, unmoved(own)).keys, cwd, label, { file: CONFIG_FILE });
}

/**
 * Read and resolve the config file at an explicit absolute `path` (`--config`,
 * `CHECKRIDE_CONFIG`) exactly as {@link loadConfig} reads the repo's own: its
 * relative `extends` resolve against that file, while paths inside its values
 * stay relative to the repo being checked, `cwd`, a local target's file at
 * `<cwd>/<root>/checkride.config.json` among them. Every error it raises, and
 * every one resolving it raises later, names `path`, and so does every
 * warning `warn` hears. The caller has already confirmed the file exists,
 * since a named file that is missing is a usage error, not "no config".
 */
export function loadConfigFile(path: string, cwd: string, warn?: ConfigWarning): CheckrideConfig {
  return validated(namedSource(path, rootChain(path, cwd, warn, 'named')), cwd, path, { file: CONFIG_FILE, named: true, ...(warn === undefined ? {} : { warn }) });
}

/** What says which config a command that reads only the baseline's files runs with: one already loaded, or a file `--config` or `CHECKRIDE_CONFIG` named. */
export type BaselineConfig = { config?: CheckrideConfig | null | undefined; configPath?: string | undefined };

/**
 * The `targets` a command that reads only the baseline's files needs: the
 * ones the config it was pointed at declares, composed as a run composes
 * them. `baseline diff` and `recover` map the baseline's files from these.
 * A config that can't be read gives no targets and `problem`, why, so the
 * command falls back to the root file alone, since `recover` has to work
 * after the merge that mangled it. With neither a loaded config nor a named
 * file, the repo's own is read, a named suite's for one. `oneConfig` says
 * the config stands for every state of the tree the command reads, a ref's
 * too: one handed in or named, and none at all once the repo's own can't
 * be read.
 */
export function targetsForBaseline(cwd: string, suite: Suite, named: BaselineConfig): { targets: unknown; problem: string | null; oneConfig: boolean } {
  const given = named.config !== undefined || named.configPath !== undefined;
  try {
    const loaded = named.config !== undefined ? named.config : named.configPath !== undefined ? loadConfigFile(named.configPath, cwd) : loadConfig(cwd, undefined, suite.configFile);
    return { targets: composedConfig(loaded, cwd, suite)?.targets, problem: null, oneConfig: given };
  } catch (error) {
    return { targets: undefined, problem: errorMessage(error).split('\n')[0] ?? '', oneConfig: true };
  }
}

/** One config file as some other state of the tree holds it, parsed, or `null` when that state has none. */
async function parsedFrom(read: (file: string) => Promise<string | null>, file: string): Promise<Record<string, unknown> | null> {
  const text = await read(file);
  if (text === null) return null;
  const parsed: unknown = JSON.parse(withoutMark(text));
  if (!isRecord(parsed)) throw new Error(`${file} is not a JSON object`);
  return parsed;
}

/** The targets the config file in `dir` declares, as `parsed` holds them, each root made relative to the repo root. */
function targetsUnder(parsed: Record<string, unknown>, dir: string): [string, unknown][] {
  const targets = parsed['targets'];
  if (!isRecord(targets)) return [];
  return Object.entries(targets).map(([name, entry]) => [name, isRecord(entry) && typeof entry['root'] === 'string' ? { ...entry, root: includedDir(dir, entry['root']) } : entry]);
}

/** The directories the config file in `dir` includes, as `parsed` lists them, each relative to the repo root. */
function includedUnder(parsed: Record<string, unknown>, dir: string): string[] {
  const include = parsed['include'];
  if (!Array.isArray(include)) return [];
  return include.filter((entry): entry is string => typeof entry === 'string').map((entry) => includedDir(dir, entry));
}

/**
 * The targets a config declared in another state of the tree, a commit's,
 * say, as one flat set with each root relative to the repo root: the
 * config's own, and those of every file it includes, read through `read`,
 * which gives a file's text or `null`. Presets aren't followed, since a
 * preset can't declare a target. This reads what a baseline's files are
 * mapped from and holds the config to no rule: a file that isn't JSON, or an
 * included file that is missing, throws, and a cycle of includes stops at
 * the file it comes back to.
 */
export async function targetsDeclaredAt(read: (file: string) => Promise<string | null>, fileName: string): Promise<Record<string, unknown>> {
  const targets: Record<string, unknown> = {};
  const seen = new Set<string>();
  const visit = async (dir: string): Promise<void> => {
    const file = posix.join(dir, fileName);
    if (seen.has(file)) return;
    seen.add(file);
    const parsed = await parsedFrom(read, file);
    if (parsed === null && dir !== '.') throw new Error(`${file} is missing`);
    if (parsed === null) return;
    for (const [name, entry] of targetsUnder(parsed, dir)) targets[name] = entry;
    // oxlint-disable-next-line no-await-in-loop -- a handful of files, read in the order the config lists them.
    for (const included of includedUnder(parsed, dir)) await visit(included);
  };
  await visit('.');
  return targets;
}

/** The first top-level key a defaults file can't hold, as a problem, or `null`. */
function defaultsKeyProblem(config: Record<string, unknown>): string | null {
  const key = Object.keys(config).find((k) => !DEFAULTS_KEYS.has(k));
  if (key === undefined) return null;
  return `a defaults file can't set ${key}: it may hold checks, packs, extends, timeout, requirePins and schemas, and the rest belongs to the repo's own config`;
}

/** Every adapter of every pack, which a defaults file's top-level `checks` may name. */
const PACK_ADAPTERS: readonly Adapter[] = Object.values(PACKS).flatMap((p) => p.adapters);

/** The adapter a top-level defaults entry names, when it names one. */
function namedAdapter(entry: SlotConfig): string | null {
  if (typeof entry === 'string') return entry;
  return isEntryObject(entry) && 'use' in entry ? entry.use : null;
}

/**
 * Hold every entry of a defaults file to the rules resolution holds an entry
 * to, by resolving each one dry: an entry that fills a slot in only some repos
 * would otherwise keep its typo until the day it fills one. A top-level entry
 * that names an adapter no pack has is an error here, since a defaults entry
 * that can't run anywhere fills nothing, silently.
 */
function checkDefaultsEntries(config: CheckrideConfig): void {
  const slots = new Map(SLOTS.map((s) => [s.name, s]));
  const blocks = [config.checks ?? {}, ...Object.values(config.packs ?? {}).map((p) => p?.checks ?? {})];
  for (const [name, entry] of blocks.flatMap((block) => Object.entries(block))) {
    if (isEntryObject(entry)) layerTuning([entry], name);
    const slot = slots.get(name);
    if (slot === undefined) {
      customCheckEntry(name, entry, () => true);
      continue;
    }
    const adapter = namedAdapter(entry);
    if (adapter !== null && byName(adapter, PACK_ADAPTERS, name) === null) {
      invalidConfig(`'${name}' names '${adapter}', which isn't an adapter of any pack`);
    }
    resolveOne(slot, entry, PACK_ADAPTERS, NO_DETECTION);
  }
}

/**
 * Read, resolve and validate the defaults file at an absolute `path`
 * (`--defaults`, `CHECKRIDE_DEFAULTS`, R13.1): its relative `extends` resolve
 * against it, it may hold only {@link DEFAULTS_KEYS}, never `targets` (V11),
 * and every entry it declares is held to resolution's rules now, whether or
 * not it fills a slot in this repo. Every error names `path`, and so does
 * the warning `warn` hears about a check that gives nothing to run. The
 * caller has already confirmed the file exists.
 */
export function loadDefaultsFile(path: string, cwd: string, warn?: ConfigWarning): CheckrideConfig {
  const config = namedSource(path, rootChain(path, cwd, undefined, 'defaults'));
  const problem = shapeProblem(config, cwd, 'defaults') ?? defaultsKeyProblem(config);
  if (problem !== null) invalidConfig(problem, undefined, path);
  relabeled(path, () => checkDefaultsEntries(config));
  LABELS.set(config, path);
  if (warn !== undefined) for (const warning of idleCheckWarnings(config, path)) warn(warning);
  return config;
}

/**
 * What the repo *declared* it checks — as opposed to what a given run selected.
 *
 * The summary records the slots a run selected; it says nothing about the ones
 * the repo opted into and did not run. Both bundled-plugin readers need that
 * difference: triage uses it to name the slots a narrow run left uncovered, and
 * the quality extractor uses it to tell "opted in but not run this time" apart
 * from "never opted in at all" — three of its four artifacts come from opt-in
 * slots, so the distinction decides whether a gap is a finding or the repo's
 * normal state.
 *
 * Returns the slots the repo names in `checkride.config.json`, in its own
 * `checks`, a target's or those of a pack one of its targets is of, or its root
 * where it declares none, and has not switched off (`false` disables one),
 * sorted. A shared preset's entry for a language the repo doesn't have is no
 * slot of the repo's. `null` means *unknowable*, never *empty*: a repo whose config
 * names none, or that has no config, runs the default catalogue, and neither
 * reader will guess at it; an unparseable config is the gate's problem to
 * report, not the reader's to crash on.
 *
 * `cwd` is resolved first because `loadConfig` throws outright on a relative
 * one, and both readers take their `cwd` from a command-line argument. Left
 * unresolved, `dist/<reader>/cli.js .` would land in the catch below and report
 * the repo's slots as *unknowable* — a silently degraded answer, which is the
 * failure mode these readers exist to prevent.
 *
 * `file` is a named suite's config, read in place of the repo's own.
 */
export function configuredSlots(cwd: string, file: string = CONFIG_FILE): string[] | null {
  try {
    const root = resolve(cwd);
    const loaded = loadConfig(root, undefined, file);
    const config = loaded === null ? null : composed(loaded, root, file);
    const packs = configuredTargets(config)?.map((target) => target.pack) ?? [implicitPack(markerAt(root))];
    const reached = Object.entries(config?.packs ?? {}).filter(([pack]) => packs.includes(pack));
    const entries = checkEntries({ ...config, packs: Object.fromEntries(reached) });
    if (entries.length === 0) return null;
    return [...new Set(entries.filter(([, value]) => value !== false).map(([slot]) => slot))].toSorted();
  } catch {
    return null;
  }
}

/**
 * Find an adapter by name, preferring one that also fills `slot`. A single tool
 * can fill several slots under one name — `fallow` fills `dead`, `dupes`, and
 * `health` — so `"dupes": "fallow"` must resolve to the dupes adapter, not the
 * first `fallow` in the registry. Falls back to a name-only match, so naming
 * an adapter another slot lists (`"format": "biome"`) still works. Its report
 * then goes to a file of `slot`'s, since the slot it usually fills may run
 * beside it.
 */
function byName(name: string, adapters: readonly Adapter[], slot: string): Adapter | null {
  const named = adapters.filter((a) => a.name === name);
  const own = named.find((a) => a.slot === slot);
  const [other] = named;
  if (own !== undefined || other === undefined) return own ?? null;
  const args = other.args.map((arg) => arg === `--outputFile={out}/${other.slot}.json` ? `--outputFile={out}/${slot}.json` : arg);
  return { ...other, args, outputFile: other.outputFile?.replace(other.slot, () => slot) ?? null };
}

/** package.json signals consulted by `detectScript`/`detectDeps` detection. */
type Manifest = { scripts: ReadonlySet<string>; deps: ReadonlySet<string> };

const EMPTY_MANIFEST: Manifest = { scripts: new Set(), deps: new Set() };

/** Read `cwd`'s package.json script names and combined dep names; empty on any read/parse failure. */
function readManifest(cwd: string, contain: Root): Manifest {
  const pkg = parseRecord(readInside(contain, resolve(cwd, 'package.json')));
  return { scripts: new Set(keysOf(pkg?.['scripts'])), deps: new Set([...keysOf(pkg?.['dependencies']), ...keysOf(pkg?.['devDependencies'])]) };
}

/** True when this adapter declares any detection signal (so absence of a match means "off", not "always"). */
function hasAnySignal(a: Adapter): boolean {
  return (
    a.detect.length > 0 ||
    (a.detectTable?.length ?? 0) > 0 ||
    a.detectScript !== undefined ||
    (a.detectDeps?.length ?? 0) > 0 ||
    a.detectPin !== undefined
  );
}

/**
 * How detection reads one directory: which files sit there, the header of a
 * TOML table one of them opens (`[tool.ruff]`, or `null` when it opens none),
 * its package.json, and where a pin declares a tool for a check there
 * (`<file>: <key>`, or `null` when nothing but `PATH` would provide it).
 * `admits` says whether a check there can run an adapter's tool at all
 * (`chainCanRun`): one it can't is never picked by detection or the defaults
 * layer, since that would only trade a skip for a refusal, and the repo's
 * own config naming it still does. `declared` is every package the
 * package.json files from there up to the repo root declare, or `null` when
 * there's none to read, which a row's `flagDeps` are checked against, and
 * `major` the major of the copy of a tool a check there runs, which its
 * `fromMajor` is, or `undefined` when nothing says.
 */
type Detection = {
  fileExists: (file: string) => boolean;
  tableIn: (signal: TableSignal) => string | null;
  manifest: Manifest;
  pinned: (bin: string) => string | null;
  admits: (adapter: Adapter) => boolean;
  declared: () => ReadonlySet<string> | null;
  major: (tool: string) => number | undefined;
  /**
   * True while resolving a named suite, which runs exactly the checks its
   * config declares: an entry that tunes a slot and names no tool is a config
   * error there, whatever the machine would detect.
   */
  declaredOnly?: boolean;
};

/** Detection that finds nothing, so a dry resolution runs only the entry's own rules. */
const NO_DETECTION: Detection = {
  fileExists: () => false,
  tableIn: () => null,
  manifest: EMPTY_MANIFEST,
  pinned: () => null,
  admits: () => true,
  declared: () => null,
  major: () => undefined,
};

/**
 * The packages the package.json files from `dir` up to `repo` declare, or
 * `null` when there's none to read. A workspace root's devDependencies count
 * for a package below it, as oxlint finds tsgolint in any `node_modules/.bin`
 * above where it runs.
 */
function declaredUpTo(dir: string, repo: string, contain: Root): ReadonlySet<string> | null {
  const found = dirsUpTo(dir, repo).filter((d) => typeof locatedSync(contain, join(d, 'package.json')) === 'object');
  return found.length === 0 ? null : new Set(found.flatMap((d) => [...readManifest(d, contain).deps]));
}

/** `read`, called at most once for each argument, on first use: detection reads a package.json chain, or an installed copy, only for a row that asks. */
function once<T, K = void>(read: (of: K) => T): (of: K) => T {
  const seen = new Map<K, { v: T }>();
  return (of) => {
    const found = seen.get(of) ?? { v: read(of) };
    seen.set(of, found);
    return found.v;
  };
}

/**
 * The registry rows as a check under `detection` runs them: with a later
 * major's arguments where that is the copy it runs ({@link Adapter.fromMajor}),
 * and without an argument whose `flagDeps` no package.json there declares
 * ({@link Adapter.flagDeps}). With nothing to read, the rows stay as written,
 * so a resolution driven by injected files alone sees the registry.
 */
function rowsUnder(adapters: readonly Adapter[], detection: Detection): readonly Adapter[] {
  const rows = adapters.map((a) => atMajor(a, detection));
  const declared = rows.some((a) => a.flagDeps !== undefined) ? detection.declared() : null;
  return declared === null ? rows : rows.map((a) => dropUndeclared(a, declared));
}

/** `a` with its `fromMajor` arguments, where the copy of its tool a check under `detection` runs is of that major or a later one. */
function atMajor(a: Adapter, detection: Detection): Adapter {
  if (a.fromMajor === undefined) return a;
  const major = detection.major(execTool(a.command, a.args) ?? a.name);
  return major === undefined || major < a.fromMajor.major ? a : { ...a, args: a.fromMajor.args };
}

/** `a` without each argument none of whose packages `declared` holds, from every argv it carries. */
function dropUndeclared(a: Adapter, declared: ReadonlySet<string>): Adapter {
  const drop = new Set(
    Object.entries(a.flagDeps ?? {}).filter(([, deps]) => !deps.some((d) => declared.has(d))).map(([flag]) => flag),
  );
  if (drop.size === 0) return a;
  const kept = (argv: readonly string[]): string[] => argv.filter((arg) => !drop.has(arg));
  return {
    ...a,
    args: kept(a.args),
    ...(a.changedArgs !== undefined ? { changedArgs: kept(a.changedArgs) } : {}),
    ...(a.fixArgs !== undefined ? { fixArgs: kept(a.fixArgs) } : {}),
  };
}

/**
 * `check` reading as its row's `withoutFlags` says, where the arguments it
 * runs with lack one of the row's `flagDeps` arguments: resolution dropped
 * it, or the entry's own `args` leave it out. A `description` the entry
 * sets stands. Read from the arguments the check ends up with, so an entry
 * that names a dropped argument itself reads as the row does.
 */
function withoutFlagsShown(check: ResolvedCheck, entry: SlotConfig | undefined): ResolvedCheck {
  const a = check.adapter;
  if (a?.withoutFlags === undefined || a.flagDeps === undefined) return check;
  if (Object.keys(a.flagDeps).every((flag) => a.args.includes(flag))) return check;
  const described = isEntryObject(entry) && 'description' in entry && entry.description !== undefined;
  const description = described ? {} : { description: a.withoutFlags.description };
  return { ...check, adapter: { ...a, ...description, flagNote: a.withoutFlags.note } };
}

/**
 * The first header in a TOML file's text that opens `table` or a sub-table of
 * it, an array of tables included, as written (`[tool.ruff.lint]`), or `null`.
 * A best-effort read of the text: a header inside a multi-line string counts.
 */
function tomlTableHeader(text: string, table: string): string | null {
  const name = table.split('.').map((part) => part.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[ \\t]*\\.[ \\t]*');
  const header = new RegExp(`^[ \\t]*(\\[\\[?[ \\t]*${name}(?:[ \\t]*\\.[^\\]\\r\\n]*)?[ \\t]*\\]\\]?)[ \\t]*(?:#.*)?\\r?$`, 'm');
  return header.exec(text)?.[1]?.replaceAll(/\s+/g, '') ?? null;
}

/** The header of the table `signal` names in the file it names under `dir`, or `null` when the file can't be read or opens none. */
function tableAt(dir: string, signal: TableSignal, contain: Root): string | null {
  const text = readInside(contain, resolve(dir, signal.file));
  return text === null ? null : tomlTableHeader(text, signal.table);
}

/**
 * What made an adapter's detection fire, as the summary's `detected_by` names
 * it, or `null` for an adapter that declares no signal and so is always
 * available.
 */
type Signal = string | null;

/** The `detectDeps` package that appears in the manifest, as a named signal, or `undefined`. */
function depSignal(a: Adapter, manifest: Manifest): Signal | undefined {
  const dep = a.detectDeps?.find((d) => manifest.deps.has(d));
  return dep !== undefined ? `package.json: ${dep}` : undefined;
}

/**
 * The config that configures `adapter` in `dir`, absolute: the first of its
 * `detect` files there, or the first `detectTable` header one of its files
 * opens (`pyproject.toml: [tool.ruff]`), or `null` when neither does. A pin,
 * a dependency or a script says the tool should run, not how, so none counts.
 */
export function configuredBy(adapter: Adapter, dir: string): string | null {
  const contain = workTree(dir);
  const file = adapter.detect.find((f) => typeof locatedSync(contain, resolve(dir, f)) === 'object');
  if (file !== undefined) return file;
  for (const signal of adapter.detectTable ?? []) {
    const header = tableAt(dir, signal, contain);
    if (header !== null) return `${signal.file}: ${header}`;
  }
  return null;
}

/** The first `detectTable` table a file opens, as a named signal (`pyproject.toml: [tool.ruff]`), or `undefined`. */
function tableSignal(a: Adapter, detection: Detection): Signal | undefined {
  for (const signal of a.detectTable ?? []) {
    const header = detection.tableIn(signal);
    if (header !== null) return `${signal.file}: ${header}`;
  }
  return undefined;
}

/** The pin that declares an adapter's `detectPin` tool, as a named signal, or `undefined`. */
function pinSignal(a: Adapter, pinned: Detection['pinned']): Signal | undefined {
  return (a.detectPin === undefined ? null : pinned(a.detectPin)) ?? undefined;
}

/**
 * Which of an adapter's detection signals fires, or `undefined` when none does.
 * Precedence: a present `detect` file, then a `detectTable` table one of its
 * files opens, then `detectScript` (`scripts.<name>`), then a `detectDeps`
 * package in dependencies/devDependencies, then a pin that declares its
 * `detectPin` tool. An adapter with no signals at all (empty
 * `detect`, no `detectScript`/`detectDeps`/`detectPin`: `links`, `pnpm audit`
 * and the publish built-ins) is always available, which is the `null` signal.
 */
function detectionSignal(a: Adapter, detection: Detection): Signal | undefined {
  const file = a.detect.find((f) => detection.fileExists(f));
  if (file !== undefined) return file;
  const table = tableSignal(a, detection);
  if (table !== undefined) return table;
  const script = a.detectScript;
  if (script !== undefined && detection.manifest.scripts.has(script)) return `package.json: scripts.${script}`;
  return depSignal(a, detection.manifest) ?? pinSignal(a, detection.pinned) ?? (hasAnySignal(a) ? undefined : null);
}

/** First adapter for `slot` the check can run whose detection fires, plus the signal that matched (for the report). */
function detectAdapter(
  slot: string,
  adapters: readonly Adapter[],
  detection: Detection,
): { adapter: Adapter; signal: Signal } | null {
  for (const a of adapters) {
    if (a.slot !== slot || !detection.admits(a)) continue;
    const signal = detectionSignal(a, detection);
    if (signal !== undefined) return { adapter: a, signal };
  }
  return null;
}

/**
 * Why nothing filled `slot` on the detection path. When the slot's adapter gates
 * on a package script (`detectScript`, for example `build`), name the missing script so
 * an opted-in-but-scriptless slot stands down with a clear reason, and when it
 * applies only beside a file (`onlyWith`), give that file's reason; otherwise
 * the generic no-tool message.
 */
function undetectedReason(slot: string, adapters: readonly Adapter[]): string {
  const scripted = adapters.find((a) => a.slot === slot && a.detectScript !== undefined);
  if (scripted) return `no '${scripted.detectScript}' script in package.json`;
  return adapters.find((a) => a.slot === slot && a.onlyWith !== undefined)?.onlyWith?.skip ?? NO_TOOL_REASON;
}

/** Whether `r` fills a target-scope slot of a ts target, the implicit one at `.` included, whose checks name no pack. */
function isTsTargetCheck(r: ResolvedCheck): boolean {
  return SLOTS.some((s) => s.name === r.slot && s.scope === 'target') && (r.pack ?? PACKS.ts.name) === PACKS.ts.name;
}

/** Why a slot sits out when detection found no tool for it, and nothing else said why. */
const NO_TOOL_REASON = 'no tool detected for slot';

/**
 * Each ts target `checks` holds, with the slots detection found no tool for,
 * which `findUnreached` reads for configs nobody checks (#12): a target's
 * check by its target and root, and in a ts repo without targets, the one
 * implicit target at `.`. A slot switched off with `false` is a choice, not
 * a gap, so it isn't one.
 */
export function tsTargets(checks: readonly ResolvedCheck[]): TsTarget[] {
  const targets = new Map<string, { name: string | null; root: string; empty: string[] }>();
  for (const r of checks.filter(isTsTargetCheck)) {
    const key = r.target ?? '';
    const target = targets.get(key) ?? { name: r.target ?? null, root: r.root ?? '.', empty: [] };
    if (r.adapter === null && r.skip === NO_TOOL_REASON) target.empty.push(r.slot);
    targets.set(key, target);
  }
  return [...targets.values()];
}

/**
 * A slot whose adapter is gated on a package script (`detectScript`, for example `build`
 * → `scripts.build`) stands down as a skip — never a red check — when that script
 * is absent, however the adapter was selected, and so does one that applies only
 * beside a file (`onlyWith`, for example `terraform validate` → a lock file) where
 * that file is absent. Detection already filters the auto-detect path; this also
 * covers an explicit config entry, so a shared preset that names `build` is safe
 * on a repo that has no build script.
 */
function standDownIfUnfit(check: ResolvedCheck, detection: Detection): ResolvedCheck {
  const script = check.adapter?.detectScript;
  const onlyWith = check.adapter?.onlyWith;
  let skip: string | null = null;
  if (script !== undefined && !detection.manifest.scripts.has(script)) skip = `no '${script}' script in package.json`;
  else if (onlyWith !== undefined && !detection.fileExists(onlyWith.file)) skip = onlyWith.skip;
  if (skip === null) return check;
  // A check with no adapter isn't in the run, so it says nothing about why it would be.
  const { origin: _origin, detectedBy: _by, ...rest } = check;
  return { ...rest, adapter: null, skip };
}

/** The optional adapter fields a config entry may carry onto its adapter. */
type CarriedOverrides = Pick<Adapter, 'changedArgs' | 'fixArgs' | 'timeout' | 'order'>;

/**
 * Carry the optional fields a config entry (`UseConfig` or `CustomCheck`) shares
 * with an adapter, each spread only when present — so `applyOverrides` and
 * `customAdapter` don't each repeat the include-if-defined dance. `order` is
 * validated here (`slot` names the check in any error).
 */
function carriedOverrides(src: CarriedOverrides, slot: string): CarriedOverrides {
  const order = readOrder(src, slot);
  return {
    ...(src.changedArgs !== undefined ? { changedArgs: src.changedArgs } : {}),
    ...(src.fixArgs !== undefined ? { fixArgs: src.fixArgs } : {}),
    ...(src.timeout !== undefined ? { timeout: src.timeout } : {}),
    ...(order !== undefined ? { order } : {}),
  };
}

/**
 * Append attw's `--profile <name>` from the `profile` config shortcut. A no-op
 * on any other slot (the field is documented as attw-only). `profile` must be a
 * string; `context` names the check in the error.
 */
function applyProfile(adapter: Adapter, profile: unknown, context: string): Adapter {
  if (profile === undefined) return adapter;
  if (typeof profile !== 'string') invalidConfig(`'${context}' profile must be a string`);
  if (adapter.slot !== 'attw') return adapter;
  return { ...adapter, args: [...adapter.args, '--profile', profile] };
}

/**
 * True for a relative path that, read from the repo root, names a directory
 * outside it: one whose `..` segments climb past where it starts, under
 * either separator. `docs/../voice` stays inside and is none.
 */
function leavesRepo(path: string): boolean {
  const normal = posix.normalize(path.replaceAll('\\', '/'));
  return normal === '..' || normal.startsWith('../');
}

/**
 * Carry the `prose` slot's `exemplars` directory onto its adapter as
 * `options.prose`. A no-op on any other slot (the field is documented as
 * prose-only). `exemplars` must be a string, and on the `prose` slot a path
 * relative to the repo root: `prose` is a repo-scope slot, which a target
 * can't configure, so that root is the one directory the path is ever
 * resolved against. An absolute one, in any system's spelling, and one that
 * climbs out of the repo as written are refused here. That is a courtesy to
 * the reader: the guard is the containment the pre-flight keeps on real paths
 * (`missingExemplarsOutcome`), which a symlink can't get round. `context`
 * names the check in the error. Presence on disk is asserted at run time by
 * the orchestrator, never here.
 */
function applyExemplars(adapter: Adapter, exemplars: unknown, context: string): Adapter {
  if (exemplars === undefined) return adapter;
  if (typeof exemplars !== 'string') invalidConfig(`'${context}' exemplars must be a string`);
  if (adapter.slot !== 'prose') return adapter;
  if (isAbsoluteForm(exemplars)) invalidConfig(`'${context}' exemplars ${show(exemplars)} is absolute: give it relative to the repo root`);
  if (leavesRepo(exemplars)) invalidConfig(`'${context}' exemplars ${show(exemplars)} leaves the repository: it is read from the repo root, so name a directory inside the repo`);
  return withOptions(adapter, { prose: { exemplars } });
}

/**
 * What `o` does that takes `row`'s static mark, or `null` when it does
 * neither: swap the command, or hand the tool, in its `args` or
 * `changedArgs`, an argument the row carries in neither (D79), as prettier's
 * `--plugin` or a `--config` naming a code config does. Dropping or
 * reordering the row's own arguments adds none. But a `pnpm` row whose argv
 * no longer opens with its `exec <tool>` runs another command: `pnpm
 * prettier` is the package script of that name, wherever the repo has one.
 */
function staticDrop(row: Adapter, o: UseConfig): NonNullable<Adapter['staticDrop']> | null {
  if (o.command !== undefined) return { command: o.command };
  const carried = [...row.args, ...(row.changedArgs ?? [])];
  const argv = [...(o.args ?? row.args), ...(o.changedArgs ?? row.changedArgs ?? [])];
  const opens = argv.slice(0, 2);
  if (row.command === 'pnpm' && opens.some((arg, i) => arg !== carried[i])) return { command: `pnpm ${opens.join(' ')}` };
  const arg = argv.find((a) => !carried.includes(a));
  return arg === undefined ? null : { arg };
}

/**
 * The `static` mark an entry sets over its adapter's own (R13.4): the
 * defaults file's vouch when it gives one, else none for an entry that swaps
 * the command, which runs a command of the config's, as a custom check does,
 * or that adds an argument to the row's, since the repo's config is as
 * untrusted as its code under `--static-only`, kept as `staticDrop` so the
 * skip names it. A row that isn't static has no mark to lose. A preset the
 * config extends is merged in by now, so its overrides count the same.
 */
function staticMark(row: Adapter, o: UseConfig): Pick<Adapter, 'static' | 'staticDrop'> {
  if (o.static !== undefined) return { static: o.static };
  const drop = staticDrop(row, o);
  return drop === null || row.static !== true ? {} : { static: false, staticDrop: drop };
}

function applyOverrides(base: Adapter, o: UseConfig): Adapter {
  const merged: Adapter = {
    ...base,
    ...staticMark(base, o),
    ...(o.command !== undefined ? { command: o.command } : {}),
    ...(o.args !== undefined ? { args: o.args } : {}),
    ...(o.outputFile !== undefined ? { outputFile: o.outputFile } : {}),
    ...(o.description !== undefined ? { description: o.description } : {}),
    ...carriedOverrides(o, base.slot),
  };
  // Links validation runs first, preserving the error order of earlier releases.
  return applyExemplars(
    applyProfile(applyLinksOptions(merged, o, base.slot), o.profile, base.slot),
    o.exemplars,
    base.slot,
  );
}

function customAdapter(slot: string, c: CustomCheck): Adapter {
  return {
    name: c.name ?? `custom:${slot}`,
    slot,
    description: c.description ?? `Custom ${slot} check`,
    detect: c.detect ?? [],
    command: c.command,
    args: c.args ?? [],
    outputFile: c.outputFile ?? null,
    ...carriedOverrides(c, slot),
    ...(c.static === true ? { static: true } : {}),
    devDeps: {},
  };
}

/** Resolve a check's effective order: adapter (config-overridden) `order` ?? slot `order` ?? `'any'`. */
function effectiveOrder(slot: Slot, adapter: Adapter | null): Order {
  return adapter?.order ?? slot.order ?? 'any';
}

/** Why resolution picked an adapter: the origin, and with `detected` the signal that matched. */
type Provenance = Pick<ResolvedCheck, 'origin' | 'detectedBy'>;

const FROM_CONFIG: Provenance = { origin: 'config' };

/** The provenance of a detected adapter: the signal that fired, or `built-in` when it needs none. */
function fromDetection(signal: Signal): Provenance {
  return signal === null ? { origin: 'built-in' } : { origin: 'detected', detectedBy: signal };
}

/** `slot`'s check, run by `adapter`, whose own `slot` becomes this one, since a check's files are named after it. */
function active(slot: Slot, adapter: Adapter, provenance: Provenance, explicit = false): ResolvedCheck {
  return {
    slot: slot.name,
    optIn: slot.optIn ?? false,
    adapter: adapter.slot === slot.name ? adapter : { ...adapter, slot: slot.name },
    skip: null,
    order: effectiveOrder(slot, adapter),
    explicit,
    ...provenance,
  };
}

function skipped(slot: Slot, reason: string, explicit = false): ResolvedCheck {
  return {
    slot: slot.name,
    optIn: slot.optIn ?? false,
    adapter: null,
    skip: reason,
    order: effectiveOrder(slot, null),
    explicit,
  };
}

/**
 * Resolve an object-form config entry — `{ use }` (an adapter with overrides) or
 * `{ command }` (a custom adapter) — for `slot`. Returns `null` when the entry is
 * neither, so the caller falls through to detection.
 */
function resolveObjectEntry(
  slot: Slot,
  entry: UseConfig | CustomCheck | SlotTuning,
  adapters: readonly Adapter[],
  explicit: boolean,
): ResolvedCheck | null {
  checkNote(entry, slot.name);
  const escapes = outputFileProblem(entry, slot.name);
  if (escapes !== null) invalidConfig(escapes);
  if ('use' in entry) {
    const problem = skipExitCodeProblem(entry, slot.name);
    if (problem !== null) invalidConfig(problem);
    const base = byName(entry.use, adapters, slot.name);
    return base
      ? active(slot, applyOverrides(base, entry), FROM_CONFIG, explicit)
      : skipped(slot, `configured adapter '${entry.use}' is not in the registry`, explicit);
  }
  if ('command' in entry) {
    const check = active(slot, customAdapter(slot.name, entry), FROM_CONFIG, explicit);
    return withSkipExitCode(check, readSkipExitCode(entry, slot.name));
  }
  return null;
}

/** A config entry in object form: `{ use }`, `{ command }`, or tuning alone. */
type EntryObject = Exclude<SlotConfig, string | false>;

/** True for an entry that is a check of the repo's own: one with a `command`, and no `use`, which names an adapter for a slot. */
function isCustomCheck(entry: unknown): entry is CustomCheck {
  return isRecord(entry) && 'command' in entry && !('use' in entry);
}

/** True for an entry in object form; a hand-built config's `null` reads as no entry, as it always has. */
function isEntryObject(entry: SlotConfig | undefined): entry is EntryObject {
  return Boolean(entry) && typeof entry === 'object';
}

/**
 * A detected adapter with the `timeout` and `order` of the tuning entry that
 * left the tool to detection, so the entry changes how the slot runs and not
 * which tool fills it.
 */
function tuned(adapter: Adapter, entry: SlotConfig | undefined, context: string): Adapter {
  if (!isEntryObject(entry)) return adapter;
  const order = readOrder(entry, context);
  return {
    ...adapter,
    ...(entry.timeout !== undefined ? { timeout: entry.timeout } : {}),
    ...(order !== undefined ? { order } : {}),
  };
}

function resolveConfigOrDetect(
  slot: Slot,
  entry: SlotConfig | undefined,
  adapters: readonly Adapter[],
  detection: Detection,
  explicit: boolean,
): ResolvedCheck {
  if (typeof entry === 'string') {
    const adapter = byName(entry, adapters, slot.name);
    return adapter
      ? active(slot, adapter, FROM_CONFIG, explicit)
      : skipped(slot, `configured adapter '${entry}' is not in the registry`, explicit);
  }
  if (entry && typeof entry === 'object') {
    const resolved = resolveObjectEntry(slot, entry, adapters, explicit);
    if (resolved !== null) return resolved;
  }
  const detected = detectAdapter(slot.name, adapters, detection);
  if (!detected) return skipped(slot, undetectedReason(slot.name, adapters), explicit);
  return active(slot, tuned(detected.adapter, entry, slot.name), fromDetection(detected.signal));
}

function resolveOne(
  slot: Slot,
  entry: SlotConfig | undefined,
  adapters: readonly Adapter[],
  detection: Detection,
): ResolvedCheck {
  // Any non-`false` config entry is an explicit opt-in for this slot (`false`
  // disables it, so it never runs regardless). A tool detection chose is not,
  // with no entry or with one that only tunes it.
  const explicit = entry !== undefined && entry !== false;
  if (entry === false) {
    return skipped(slot, 'disabled in checkride.config.json');
  }
  if (detection.declaredOnly === true && isEntryObject(entry) && !decides(entry)) {
    invalidConfig(`checks.${slot.name} names no tool: a suite runs exactly the checks its config declares, so give it a "use" or a "command"`);
  }
  const resolved = withoutFlagsShown(resolveConfigOrDetect(slot, entry, rowsUnder(adapters, detection), detection, explicit), entry);
  // Config may override the slot's opt-in default (configure-without-opting-in).
  const overridden = applyOptIn(resolved, entry, slot.name);
  // A script-gated adapter (build) stands down — never red — when its script is
  // absent, and an `onlyWith` adapter without its file, even when config named it.
  return standDownIfUnfit(overridden, detection);
}

/**
 * Resolve a config-only custom check (an object with `command`, keyed by a name
 * not in the catalogue — for example a project's `"licenses"` check), or `null` when
 * `entry` is not such a check. Its effective order rides on the resolved check
 * (config `order` ?? `'any'`). A custom check with `detect` files stands down
 * (skipped, not failed) when none of them are present.
 */
function customCheckEntry(
  name: string,
  entry: SlotConfig,
  fileExists: (file: string) => boolean,
): ResolvedCheck | null {
  if (!isCustomCheck(entry)) return null;
  checkNote(entry, name);
  // Read before the detect gate, so a bad value surfaces even where the check stands down.
  const skipExitCode = readSkipExitCode(entry, name);
  const detect = entry.detect ?? [];
  if (detect.length > 0 && !detect.some((f) => fileExists(f))) {
    // No adapter carries the order on a skip, so pin it on the synthetic slot.
    const order = readOrder(entry, name);
    return applyOptIn(skipped(order !== undefined ? { name, order } : { name }, 'no detect file present'), entry, name);
  }
  const check = active({ name }, customAdapter(name, entry), { origin: 'custom' });
  // A custom check with `optIn: true` is held out of the default run (full-sweep only).
  return applyOptIn(withSkipExitCode(check, skipExitCode), entry, name);
}

/**
 * How {@link foldCustomChecks} reads a block beyond its own entries: `below`,
 * a lower block whose entry of the same name the block's own resolves over
 * (the pack block, under the top level of a repo without targets), and
 * `taken`, the names it leaves out.
 */
type FoldOptions = { below?: Readonly<Record<string, SlotConfig>>; taken?: ReadonlySet<string> };

/**
 * Resolve every config-only custom check (config key order preserved), skipping
 * any name that fills a catalogue slot. Order is baked onto each resolved check;
 * `resolveChecks` sorts the combined list.
 */
function foldCustomChecks(
  checks: Readonly<Record<string, SlotConfig>>,
  catalogueNames: ReadonlySet<string>,
  fileExists: (file: string) => boolean,
  { below = {}, taken = new Set() }: FoldOptions = {},
): ResolvedCheck[] {
  const customs: ResolvedCheck[] = [];
  for (const [name, own] of Object.entries(checks)) {
    if (catalogueNames.has(name) || taken.has(name)) continue;
    const entry = below[name] === undefined ? own : layeredEntry([own, below[name]], name);
    const resolved = entry === undefined ? null : customCheckEntry(name, entry, fileExists);
    if (resolved !== null) customs.push(resolved);
  }
  return customs;
}

/** A check the defaults layer added, marked as theirs; one that stood down has no origin to mark. */
function fromDefaults(check: ResolvedCheck): ResolvedCheck {
  return check.adapter === null ? check : { ...check, origin: 'defaults' };
}

/** A config's `packs.<pack>.checks`, or an empty block when it has none. */
function packBlock(config: CheckrideConfig | null | undefined, pack: string): Readonly<Record<string, SlotConfig>> {
  const packs: Readonly<Record<string, PackConfig | undefined>> = config?.packs ?? {};
  return packs[pack]?.checks ?? {};
}

/**
 * Where a check runs in the sequence: its group's `rank`, firsts (0), the
 * numeric line (1), singles (2) and lasts (3), and its position on that
 * `line`, where `'any'` and `'middle'` sit at 0, the conservative placement.
 * Checks are sorted by it here, and a run splits them into waves by it.
 */
export function scheduleGroup(order: Order): { rank: number; line: number } {
  if (order === 'first') return { rank: 0, line: 0 };
  if (order === 'single') return { rank: 2, line: 0 };
  if (order === 'last') return { rank: 3, line: 0 };
  return { rank: 1, line: typeof order === 'number' ? order : 0 };
}

/** What {@link resolveChecks} resolves from. */
type ResolveInput = {
  slots: readonly Slot[];
  /**
   * The adapters a check at the repo root resolves against: every check of a
   * ts root without targets, and the repo-scope ones of any other repo, where
   * each target, a root of another pack among them, resolves against its own
   * pack's rows in `PACKS`.
   */
  adapters: readonly Adapter[];
  config: CheckrideConfig | null;
  /**
   * The defaults layer (`--defaults`, R13.1), as {@link loadDefaultsFile}
   * reads it: its entries fill only a slot `config` and detection leave
   * empty, and its custom checks join only under names `config` doesn't
   * declare. Omitted or `null`, there's none.
   */
  defaults?: CheckrideConfig | null;
  /**
   * The suite the config is of; the default suite when omitted. A named
   * suite runs exactly the checks its config declares: detection fills no
   * slot, and no built-in joins on its own ({@link declaredChecks}).
   */
  suite?: Suite;
  cwd?: string;
  /** Answers for a path relative to the repo root, a target's files included. */
  fileExists?: (file: string) => boolean;
  /**
   * package.json signals for `detectScript`/`detectDeps` detection; read from
   * `cwd` (or a target's root) when omitted (tests inject an empty manifest to
   * stay hermetic, and it then stands for every directory).
   */
  manifest?: { scripts: ReadonlySet<string>; deps: ReadonlySet<string> };
};

/** A marker outside the repo gives the same answer whether it exists or not. */
function markerProbe(dir: string, contain: Root): (file: string) => boolean {
  return (file) => {
    const found = isAbsoluteForm(file) ? 'outside' : locatedSync(contain, resolve(dir, file));
    if (found === 'outside') invalidConfig(`detect file ${show(file)} must be a relative path inside the repository`);
    return found !== 'missing';
  };
}

/**
 * Detection at `root`, a directory relative to the repo root, with `.` for the
 * root itself, for a check of `pack`. A pin declares a tool through that
 * pack's chain, searched from `root` up; `pack` is omitted in implicit mode.
 */
function detectionAt(input: ResolveInput, root: string, pack?: string): Detection {
  const cwd = input.cwd ?? process.cwd();
  const dir = join(cwd, root);
  const contain = workTree(cwd);
  const injected = input.fileExists;
  const fileExists = injected
    ? (file: string) => injected(root === '.' ? file : posix.join(root, file))
    : markerProbe(dir, contain);
  // Read package.json only against an explicit `cwd`; a caller that injects just
  // `fileExists` (a test, `inventory`) wants detection driven by that alone, not
  // the ambient process cwd — so it gets an empty manifest unless one is passed.
  const manifest = input.manifest ?? (input.cwd !== undefined ? readManifest(dir, contain) : EMPTY_MANIFEST);
  // Pins and TOML tables are read off disk only against an explicit `cwd`, for the same reason.
  const repo = input.cwd;
  const pinned = repo !== undefined
    ? (bin: string) => pinDeclaration(bin, { cwd: dir, repo, pins: pinChain(pack) })
    : () => null;
  const tableIn = repo !== undefined ? (signal: TableSignal) => tableAt(dir, signal, contain) : () => null;
  const declared = repo !== undefined ? once(() => declaredUpTo(dir, repo, contain)) : () => null;
  const major = repo !== undefined ? once((tool: string) => jsLockfileMajor(dir, repo, tool)) : () => undefined;
  return { fileExists, tableIn, manifest, pinned, admits: (adapter) => chainCanRun(pack, adapter), declared, major, declaredOnly: declaredOnlyOf(input) };
}

/**
 * The config a top-level `key` is read from: the repo's own when it holds the
 * key, else the defaults layer's when that does (R13.1), else `null`.
 */
function holderOf(input: Pick<ResolveInput, 'config' | 'defaults'>, key: string): CheckrideConfig | null {
  const holds = (config: CheckrideConfig | null | undefined): config is CheckrideConfig => config !== null && config !== undefined && Object.hasOwn(config, key);
  if (holds(input.config)) return input.config;
  return holds(input.defaults) ? input.defaults : null;
}

/** True when `input` holds `key` with something in it: an empty list, as `schemas: []` is, declares nothing. */
function declaresKey(input: Pick<ResolveInput, 'config' | 'defaults'>, key: string): boolean {
  const holder = holderOf(input, key);
  if (holder === null) return false;
  const value: unknown = Reflect.get(holder, key);
  return !Array.isArray(value) || value.length > 0;
}

/**
 * The inactive check for `slot` when the config lacks the key the slot needs
 * (`Slot.activeWith`) and no entry picks its tool, or `null` when the slot is
 * active. An entry that picks a tool, a repo's own custom check of that name
 * among them, runs it either way.
 */
function inactiveCheck(slot: Slot, entry: SlotConfig | undefined, input: Pick<ResolveInput, 'config' | 'defaults'>): ResolvedCheck | null {
  const key = slot.activeWith;
  if (key === undefined || decides(entry) || declaresKey(input, key)) return null;
  return { ...skipped(slot, `runs only when checkride.config.json declares ${key}`), inactive: true };
}

/** One layer's entry for a check, or `undefined` where that layer has none. */
type Layer = SlotConfig | undefined;

/**
 * What the defaults layer fills a check from once the repo's layers and
 * detection leave it empty: the repo's layers (`repo`, highest first), whose
 * tuning still applies; the defaults layer's own entries, highest first (its
 * `packs.<pack>.checks`, then its `checks`, R3); and what the check resolves
 * against.
 */
type Fallback = {
  slot: Slot;
  repo: readonly Layer[];
  defaults: readonly Layer[];
  adapters: readonly Adapter[];
  detection: Detection;
};

/**
 * `resolved`, or, when the repo's layers and detection left it empty, the
 * check the defaults layer fills it with, marked `defaults` (R3, R13.1). The
 * defaults never beat a tool detection found or a repo entry that decides the
 * slot (a `false`, or a pick the registry lacks, included), and never wake an
 * inactive slot. A defaults `false`, or a pick this check can't run (a ts
 * linter, for a go target, or typos at a ts root, whose package manager can't
 * install it), leaves the gap as it was. A slot the defaults fill
 * keeps the opt-in status the repo gave it, since the defaults pick a tool and
 * the flags pick the run, and the repo's tuning applies over theirs.
 */
function filledByDefaults(resolved: ResolvedCheck, entry: Layer, fallback: Fallback): ResolvedCheck {
  if (resolved.adapter !== null || resolved.inactive === true || decides(entry)) return resolved;
  // Without a defaults entry that decides, resolving again would only repeat the detection that just failed.
  if (!fallback.defaults.some(decides)) return resolved;
  const layered = layeredEntry([...fallback.repo, ...fallback.defaults], fallback.slot.name);
  const filled = resolveOne(fallback.slot, layered, fallback.adapters, fallback.detection);
  // A `false`, a pick the check's adapters lack, a script-gated tool with no
  // script, and a tool the check's pin chain can't provide all fill nothing.
  if (filled.adapter === null || !fallback.detection.admits(filled.adapter)) return resolved;
  return { ...filled, origin: 'defaults', explicit: resolved.explicit === true };
}

/**
 * A slot at the repo root: inactive, or resolved from its top-level entry,
 * then detection, then the defaults layer's top-level entry. In a repo without
 * targets, `below` holds the pack block's entry for a target-scope slot, the
 * repo's under its top level and the defaults' over theirs.
 */
function repoSlotCheck(slot: Slot, input: ResolveInput, detection: Detection, below: { repo?: Layer; defaults?: Layer } = {}): ResolvedCheck {
  const top = input.config?.checks?.[slot.name];
  const repo = [top, below.repo];
  // An entry with nothing under it resolves as written, as it always has.
  const entry = below.repo === undefined ? top : layeredEntry(repo, slot.name);
  const resolved = inactiveCheck(slot, entry, input) ?? resolveOne(slot, entry, input.adapters, detection);
  const defaults = [below.defaults, input.defaults?.checks?.[slot.name]];
  return filledByDefaults(resolved, entry, { slot, repo, defaults, adapters: input.adapters, detection });
}

/**
 * The `unclaimed` built-in with what it checks carried on its options: the
 * targets that claim markers, the one implicit target at the root in a repo
 * without them, and `unclaimed.ignore`. Any other check passes through.
 */
function withClaims(check: ResolvedCheck, targets: readonly Target[], config: CheckrideConfig | null): ResolvedCheck {
  if (check.adapter?.builtin !== 'unclaimed') return check;
  const claims = { targets: targets.map(({ name, pack, root }) => ({ name, pack, root })), ignore: config?.unclaimed?.ignore ?? [], taken: checkKeys(config) };
  return { ...check, adapter: withOptions(check.adapter, { unclaimed: claims }) };
}

/**
 * The `schema` built-in with what it checks carried on its options: the
 * config's `schemas` rules, the defaults layer's where the repo's config holds
 * no `schemas` key, and the file that holds them. Any other check
 * passes through, and so does the built-in under a config with no rule, which
 * an entry that names it can still run, to find nothing to check.
 */
function withSchemas(check: ResolvedCheck, input: Pick<ResolveInput, 'config' | 'defaults'>): ResolvedCheck {
  if (check.adapter?.builtin !== SCHEMA_SLOT) return check;
  const config = holderOf(input, 'schemas');
  const rules = (config?.schemas ?? []).map(({ files, schema, format }) => ({ files, schema, ...(format === undefined ? {} : { format }) }));
  return { ...check, adapter: withOptions(check.adapter, { schema: { rules, configFile: labelOf(config) } }) };
}

/** The pack of a repo without targets (R2.1), from the markers its root holds. */
function implicitPackOf(input: ResolveInput): string {
  const cwd = input.cwd ?? process.cwd();
  return implicitPack(input.fileExists ?? markerAt(cwd));
}

/** A check of the one implicit target, named by its slot alone, with no target and no root of its own. */
function untargeted(check: ResolvedCheck): ResolvedCheck {
  const { target, root, ...rest } = check;
  return target === undefined && root === undefined ? check : rest;
}

/**
 * The custom checks of a repo without targets, whose top level is the
 * implicit target's own entry: under `top`, each top-level custom check over
 * the pack block's entry of its name, then the ones only the pack block
 * declares, under `pack`. The repo's come first, then the defaults layer's,
 * each under a name the repo declares nowhere, so its own `false` keeps one
 * out too (R13.1).
 */
function implicitCustomChecks(
  input: ResolveInput,
  pack: string,
  catalogueNames: ReadonlySet<string>,
  fileExists: (file: string) => boolean,
): { top: ResolvedCheck[]; pack: ResolvedCheck[] } {
  const layer = (config: CheckrideConfig | null | undefined, taken: ReadonlySet<string>) => {
    const top = config?.checks ?? {};
    const below = packBlock(config, pack);
    return {
      top: foldCustomChecks(top, catalogueNames, fileExists, { below, taken }),
      pack: foldCustomChecks(below, catalogueNames, fileExists, { taken: new Set([...taken, ...Object.keys(top)]) }),
    };
  };
  const repo = layer(input.config, new Set());
  const defaults = layer(input.defaults, new Set(checkKeys(input.config)));
  return {
    top: [...repo.top, ...defaults.top.map(fromDefaults)],
    pack: [...repo.pack, ...defaults.pack.map(fromDefaults)],
  };
}

/**
 * Implicit mode: the repo is one target at its root, and its top-level
 * entries rank as that target's own, above its pack block. A ts root resolves
 * as 0.13 did: every catalogue slot, then every custom check, against
 * `adapters` through the implicit pin chain, with no pack. Any other pack
 * resolves as a declared target of it rooted at `.` would, its chain and
 * variables included, with each check named by its slot alone (D66).
 */
function implicitChecks(input: ResolveInput, pack: string, catalogueNames: ReadonlySet<string>): ResolvedCheck[] {
  if (pack !== PACKS.ts.name) {
    const target: Target = { name: '', pack, root: '.' };
    const detection = detectionAt(input, '.', PACKS.repo.name);
    const customs = implicitCustomChecks(input, pack, catalogueNames, detection.fileExists);
    const catalogue = catalogueChecks(input, [targetScope(input, target, true)], detection);
    return [...catalogue, ...customs.top.map(inRepo), ...customs.pack.map((c) => inTarget(c, target))].map(untargeted);
  }
  const detection = detectionAt(input, '.');
  const repoPack = packBlock(input.config, pack);
  const defaultsPack = packBlock(input.defaults, pack);
  const catalogue = input.slots.map((slot) =>
    repoSlotCheck(slot, input, detection, slot.scope === 'repo' ? undefined : { repo: repoPack[slot.name], defaults: defaultsPack[slot.name] }),
  );
  const customs = implicitCustomChecks(input, pack, catalogueNames, detection.fileExists);
  return [...catalogue, ...customs.top, ...customs.pack];
}

/** One target as resolution reads it: its pack's adapters, the blocks that configure it, and detection at its root. */
type TargetScope = {
  target: Target;
  adapters: readonly Adapter[];
  /** `targets.<name>.checks`, the highest layer. */
  own: Readonly<Record<string, SlotConfig>>;
  /** `packs.<pack>.checks`, below the target's own and above the top level. */
  pack: Readonly<Record<string, SlotConfig>>;
  /**
   * True for the one target of a repo without targets, whose top-level
   * entries rank as its own, above its pack block, as they will once
   * `target add` moves them into it.
   */
  implicit: boolean;
  /** The defaults layer's `packs.<pack>.checks`, which ranks below detection and above the defaults' top level. */
  defaultsPack: Readonly<Record<string, SlotConfig>>;
  /** A local target's `timeout`: the default of its checks, over the config's own. */
  timeout?: number;
  detection: Detection;
};

function targetScope(input: ResolveInput, target: Target, implicit = false): TargetScope {
  const declared = input.config?.targets?.[target.name];
  return {
    target,
    adapters: packNamed(target.pack)?.adapters ?? [],
    // A local target's are its file's, composed in before resolution reads them.
    own: declared?.checks ?? {},
    pack: packBlock(input.config, target.pack),
    ...localTimeout(declared),
    implicit,
    defaultsPack: packBlock(input.defaults, target.pack),
    detection: detectionAt(input, target.root, target.pack),
  };
}

/** A local target's own `timeout`, as its scope carries it: nothing where it sets none, and for a target that isn't local. */
function localTimeout(declared: TargetConfig | undefined): Pick<TargetScope, 'timeout'> {
  return declared?.local === true && declared.timeout !== undefined ? { timeout: declared.timeout } : {};
}

/** True for an entry that decides a check: an adapter's name, `false`, `{ use }` or `{ command }`. */
function decides(entry: SlotConfig | undefined): boolean {
  return typeof entry === 'string' || entry === false || (isEntryObject(entry) && ('use' in entry || 'command' in entry));
}

/**
 * The tuning a target's check runs with: each of `optIn`, `timeout` and
 * `order` from the highest layer that sets it, so a target's `timeout` beats
 * its pack's, and the top level's `optIn` reaches every target that sets none.
 * Every layer's values are validated, the ones a higher layer beat included.
 */
function layerTuning(layers: readonly (SlotConfig | undefined)[], context: string): SlotTuning {
  const objects = layers.filter(isEntryObject);
  for (const o of objects) checkNote(o, context);
  const optIn = objects.map((o) => readOptIn(o, context)).find((v) => v !== undefined);
  const order = objects.map((o) => readOrder(o, context)).find((v) => v !== undefined);
  const timeout = objects.map((o) => o.timeout).find((v) => v !== undefined);
  return {
    ...(optIn !== undefined ? { optIn } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
    ...(order !== undefined ? { order } : {}),
  };
}

/**
 * The one entry a target's check resolves from (D10), given its layers highest
 * first: the target's own, its pack's, then the top level's. The highest layer
 * that picks a tool, or switches the check off, decides it, and the tuning of
 * every layer applies over it ({@link layerTuning}). With no layer deciding,
 * detection picks the tool.
 */
function layeredEntry(layers: readonly (SlotConfig | undefined)[], context: string): SlotConfig | undefined {
  const decider = layers.find(decides);
  if (decider === false) return false;
  const tuning = layerTuning(layers, context);
  if (typeof decider === 'string') return Object.keys(tuning).length > 0 ? { use: decider, ...tuning } : decider;
  if (decider !== undefined) return { ...decider, ...tuning };
  return layers.some(isEntryObject) ? tuning : undefined;
}

/** In multi-target mode, mark a check as one that checks the repo as a whole, from its root. */
function inRepo(check: ResolvedCheck): ResolvedCheck {
  return { ...check, pack: PACKS.repo.name };
}

/** Mark a check as `target`'s: it runs as `<target>:<slot>`, from the target's root. */
function inTarget(check: ResolvedCheck, target: Target): ResolvedCheck {
  return { ...check, target: target.name, root: target.root, pack: target.pack };
}

/**
 * Mark a check as the target's of `scope`, with the target's `timeout` where
 * the check sets none of its own: it ranks where the config's `timeout`
 * does, under an entry's and an adapter's, and over the config's.
 */
function inScope(check: ResolvedCheck, scope: TargetScope): ResolvedCheck {
  const placed = inTarget(check, scope.target);
  if (scope.timeout === undefined || placed.adapter === null || placed.adapter.timeout !== undefined) return placed;
  return { ...placed, adapter: { ...placed.adapter, timeout: scope.timeout } };
}

/**
 * The target's check for catalogue slot `slot`, or `null` when it has none:
 * its pack fills no such slot, and neither the target nor either pack block
 * configures one. The top-level entry, which V6 holds to `false` or tuning
 * once targets are declared, reaches only the targets whose pack fills the
 * slot, and the defaults' top-level entry (`defaultsTop`) the same. In a repo
 * without targets the top level may pick a tool too, and a pick is the one
 * target's own, for a slot its pack doesn't fill as much as for one it does.
 * Detection reads the target's root, and the defaults fill only what it
 * leaves empty.
 */
function targetSlotCheck(slot: Slot, scope: TargetScope, top: Layer, defaultsTop: Layer): ResolvedCheck | null {
  const own = scope.own[slot.name];
  const pack = scope.pack[slot.name];
  const defaultsPack = scope.defaultsPack[slot.name];
  const fills = scope.adapters.some((a) => a.slot === slot.name);
  const picked = scope.implicit && top !== false && decides(top);
  if (own === undefined && pack === undefined && defaultsPack === undefined && !fills && !picked) return null;
  const repo = scope.implicit ? [top, pack] : [own, pack, top];
  const entry = layeredEntry(repo, slot.name);
  const resolved = resolveOne(slot, entry, scope.adapters, scope.detection);
  const fallback = { slot, repo, defaults: [defaultsPack, defaultsTop], adapters: scope.adapters, detection: scope.detection };
  return inScope(filledByDefaults(resolved, entry, fallback), scope);
}

/**
 * The target's custom checks: each name outside the catalogue that its pack's
 * block or its own declares, pack names first, each resolved from the target's
 * entry over its pack's as a slot is, then the defaults' pack block's, each
 * under a name the repo declares nowhere (`taken`). A `detect` gate reads the
 * target's root.
 */
function targetCustomChecks(scope: TargetScope, catalogueNames: ReadonlySet<string>, taken: ReadonlySet<string>): ResolvedCheck[] {
  const names = Object.keys({ ...scope.pack, ...scope.own }).filter((name) => !catalogueNames.has(name));
  const repo = names.flatMap((name) => {
    const entry = layeredEntry([scope.own[name], scope.pack[name]], name);
    const check = entry === undefined ? null : customCheckEntry(name, entry, scope.detection.fileExists);
    return check === null ? [] : [check];
  });
  const defaults = foldCustomChecks(scope.defaultsPack, catalogueNames, scope.detection.fileExists, { taken }).map(fromDefaults);
  return [...repo, ...defaults].map((check) => inScope(check, scope));
}

/**
 * Each repo-scope slot once at the repo root, read through `detection`, and
 * each target-scope slot once for every scope that has it, in scope order.
 */
function catalogueChecks(input: ResolveInput, scopes: readonly TargetScope[], detection: Detection): ResolvedCheck[] {
  const top = input.config?.checks ?? {};
  const defaultsTop = input.defaults?.checks ?? {};
  return input.slots.flatMap((slot) =>
    slot.scope === 'repo'
      ? [inRepo(repoSlotCheck(slot, input, detection))]
      : scopes.flatMap((scope) => targetSlotCheck(slot, scope, top[slot.name], defaultsTop[slot.name]) ?? []),
  );
}

/**
 * Multi-target mode: each repo-scope slot once at the repo root, each
 * target-scope slot once for every target that has it, in target order, then
 * the top-level custom checks at the repo root, the repo's and then the
 * defaults', then each target's own. That natural order is the tie-break the
 * group sort keeps (R8.4).
 */
function targetChecks(input: ResolveInput, targets: readonly Target[], catalogueNames: ReadonlySet<string>): ResolvedCheck[] {
  const detection = detectionAt(input, '.', PACKS.repo.name);
  const scopes = targets.map((target) => targetScope(input, target));
  const taken = new Set(checkKeys(input.config));
  const customs = [
    ...foldCustomChecks(input.config?.checks ?? {}, catalogueNames, detection.fileExists),
    ...foldCustomChecks(input.defaults?.checks ?? {}, catalogueNames, detection.fileExists, { taken }).map(fromDefaults),
  ].map(inRepo);
  const targetCustoms = scopes.flatMap((scope) => targetCustomChecks(scope, catalogueNames, taken));
  const checks = [...catalogueChecks(input, scopes, detection), ...customs, ...targetCustoms];
  const targetNames = new Set(checks.flatMap((check) => (check.target === undefined ? [] : [checkName(check)])));
  const clash = customs.find((check) => targetNames.has(check.slot));
  if (clash !== undefined) invalidConfig(`checks.${clash.slot} is a custom check with the name of a target's own check, and a token like --only ${clash.slot} has to mean one thing: rename it`);
  return checks;
}

/** Sort into the group sequence, keeping the given order within a group. */
function sortByGroup(checks: readonly ResolvedCheck[]): ResolvedCheck[] {
  return checks
    .map((check) => ({ check, at: scheduleGroup(check.order ?? 'any') }))
    .toSorted((a, b) => a.at.rank - b.at.rank || a.at.line - b.at.line)
    .map(({ check }) => check);
}

/** True when `input` resolves a named suite, which runs exactly the checks its config declares. */
function declaredOnlyOf(input: ResolveInput): boolean {
  return declaresItsChecks(input.suite ?? DEFAULT_SUITE);
}

/**
 * True for the `schema` built-in a suite's `schemas` rules switched on. The
 * rules are the suite's own words for what to check, so they declare the
 * check with no `checks.schema` entry beside them: a suite whose rules ran
 * nothing would be the config that points at nothing and stays green.
 */
function declaredByRules(check: ResolvedCheck): boolean {
  return check.adapter?.builtin === SCHEMA_SLOT && check.inactive !== true;
}

/**
 * The top-level `checks.schema` entry when it's a custom check, a `command`
 * with no `use`, from the repo's config or else the defaults layer's; `null`
 * for any other entry, and for none.
 */
function customSchemaCheck(input: Pick<ResolveInput, 'config' | 'defaults'>): SlotConfig | null {
  const entry = input.config?.checks?.[SCHEMA_SLOT] ?? input.defaults?.checks?.[SCHEMA_SLOT];
  return isCustomCheck(entry) ? entry : null;
}

/**
 * Why a config can't hold both `schemas` rules and a custom check named
 * `schema`, or `null` when it holds at most one. The rules switch on the
 * built-in check of that name, and one would silently stand in for the
 * other, so the config says which it means by renaming its own.
 */
function schemaClashProblem(input: Pick<ResolveInput, 'config' | 'defaults'>): string | null {
  if (customSchemaCheck(input) === null || !declaresKey(input, 'schemas')) return null;
  return 'checks.schema is a custom check, and schemas switches on the built-in schema check, which takes that name: rename the custom check (checks.schema-lint, say), so that neither stands in for the other';
}

/**
 * The slots a resolution reads. A repo could name a custom check `schema`
 * before the slot of that name existed, so where the config holds no
 * `schemas` rule and `checks.schema` is such a check, the slot stands aside
 * and the check resolves as the custom check it always was: after the
 * catalogue, gated by its `detect`, recorded as `custom`.
 */
function slotsOf(input: ResolveInput): readonly Slot[] {
  const problem = schemaClashProblem(input);
  if (problem !== null) invalidConfig(problem);
  return customSchemaCheck(input) === null ? input.slots : input.slots.filter((slot) => slot.name !== SCHEMA_SLOT);
}

/**
 * The checks of a named suite, out of everything resolution found: each one
 * an entry of its config picks a tool for, a custom check or a `use` of an
 * adapter, the `schema` check its `schemas` rules declare, and nothing
 * detection or a built-in's default added. A declared
 * check that can't run, as one naming an adapter the registry lacks, stays as
 * a skipped row, so the mistake shows.
 */
function declaredChecks(checks: readonly ResolvedCheck[], catalogueNames: ReadonlySet<string>): ResolvedCheck[] {
  return checks.filter((check) => {
    if (check.origin === 'config' || !catalogueNames.has(check.slot) || declaredByRules(check)) return true;
    return check.adapter === null && check.explicit === true;
  });
}

/**
 * Resolve every catalogue slot (in SLOTS order) to an adapter or a skip reason,
 * fold in the config-only custom checks (config key order), then sort into the
 * group sequence: firsts, the numeric line ascending (`'any'`/`'middle'` at 0),
 * singles, lasts. The natural order — catalogue before customs — is the stable
 * within-group tie-break, so within any group catalogue members keep SLOTS order
 * and precede customs, which keep config-key order. The orchestrator's wave
 * scheduler waves on the same effective `order`.
 *
 * With `targets` declared, a repo-scope slot still resolves once at the repo
 * root, and a target-scope slot once for each target that has it, from that
 * target's root and against its pack's adapters, in the order D10 sets: the
 * target's entry, then its pack's, then the top level's, then detection. The
 * catalogue checks then sit in target order within a slot, and the top-level
 * custom checks before each target's own (R8.4). Without `targets`, the repo
 * is one target of the pack its root marks (R2.1), resolved as 0.13 did when
 * that's ts, with its top-level entries over its pack block.
 *
 * A local target is read composed with the file at its root
 * ({@link composedConfig}), whose `checks` are the target's own.
 *
 * `defaults` ranks below detection (R3): a slot the repo's entries and
 * detection leave empty takes its tool from the defaults' pack block, then
 * their top level, with `origin: 'defaults'`, and the defaults' custom checks
 * follow the repo's wherever the repo declares no check of that name. A config
 * error found here names the file the config came from.
 *
 * A named `suite`'s run keeps only the checks the config
 * declares ({@link declaredChecks}), and an entry that tunes a slot without
 * naming a tool is a config error, whatever detection would find.
 */
export function resolveChecks(given: ResolveInput): ResolvedCheck[] {
  return relabeled(labelOf(given.config), () => {
    const config = composedConfig(given.config, given.cwd ?? process.cwd(), given.suite);
    const input: ResolveInput = { ...given, config, slots: slotsOf({ ...given, config }) };
    const catalogueNames = new Set(input.slots.map((s) => s.name));
    const claimed = (checks: readonly ResolvedCheck[], targets: readonly Target[]): ResolvedCheck[] =>
      sortByGroup((declaredOnlyOf(input) ? declaredChecks(checks, catalogueNames) : checks).map((check) => withSchemas(withClaims(check, targets, input.config), input)));
    const declared = configuredTargets(input.config);
    if (declared !== null) return claimed(targetChecks(input, declared, catalogueNames), declared);
    const pack = implicitPackOf(input);
    return claimed(implicitChecks(input, pack, catalogueNames), [{ name: '', pack, root: '.' }]);
  });
}
