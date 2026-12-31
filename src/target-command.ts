/**
 * `checkride target add` (R7.4): declare a target in `checkride.config.json`,
 * creating the file when there's none, and convert a repo that declares no
 * targets yet, whose implicit target is of the pack its root marks (R2.1)
 * (see `./targets/add.ts`, which plans the change without reading a file).
 *
 * The new target adopts the tools its root already configures: each
 * non-opt-in slot detection fills there is named in its `checks`, as `init`
 * names what it adopts, so a tool added later doesn't take the slot over. The
 * slots `--add` names get their blessed tool named too, and, for a ts,
 * python or terraform target, the blessed config scaffolded under its root,
 * unless the root configures that tool already. The whole config is merged and
 * validated before anything is written, so a change that breaks a rule, such
 * as a ts target nesting under the converted root, exits 2 having written
 * nothing. Every change is printed, and `--dry-run` prints them and stops.
 */

import { join, posix } from 'node:path';

import { ADAPTERS, SLOTS, TARGET_SLOTS } from './adapters.js';
import { loadConfig, resolveChecks, validateConfigObject } from './config.js';
import { assertWritablePath } from './contain.js';
import { generatedSchemaUrl, scaffoldSlotConfigs } from './init.js';
import type { Out } from './orchestrator/index.js';
import type { Pack } from './packs/index.js';
import { PACKS } from './packs/index.js';
import { readRawConfig, writeTargetChange } from './target-files.js';
import { addTarget, declaresTargets, implicitPack, markedPack, markerAt, normalizeRoot } from './targets/index.js';

export type TargetAddOptions = {
  cwd?: string;
  name: string;
  /** The target's pack. */
  lang: string;
  /** The target's root, relative to the repo root. */
  root: string;
  /** Slots to scaffold the blessed config for and name in the target's checks. */
  add?: readonly string[];
  /** The name a converted repo's implicit target takes (default `app`). */
  rootName?: string;
  dryRun?: boolean;
  stdout?: Out;
};

export type TargetAddResult = { exitCode: number; changes: string[]; written: string[] };

/** The name a converted repo's implicit target takes by default. */
const DEFAULT_ROOT_NAME = 'app';

/** A pack a target can name: every pack but `repo`, whose slots check the repo as a whole. */
type TargetPack = Pack & { name: Exclude<Pack['name'], 'repo'> };

function isTargetPack(pack: Pack): pack is TargetPack {
  return pack.name !== PACKS.repo.name;
}

/** The pack named `lang`, or a usage error naming the packs a target takes. */
function packOf(lang: string): TargetPack {
  const packs = Object.values(PACKS).filter(isTargetPack);
  const pack = packs.find((p) => p.name === lang);
  if (pack !== undefined) return pack;
  throw new Error(`target add: --lang ${JSON.stringify(lang)} isn't a pack (packs: ${packs.map((p) => p.name).join(', ')})`);
}

/** `--add`'s slots, each with the blessed adapter its pack fills it with; a slot the pack doesn't fill is a usage error. */
function blessedFor(pack: TargetPack, slots: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    slots.map((slot) => {
      const adapter = TARGET_SLOTS.has(slot) ? pack.adapters.find((a) => a.slot === slot) : undefined;
      if (adapter === undefined) {
        const why = TARGET_SLOTS.has(slot) ? `${pack.name} fills no ${slot} slot` : `${slot} is a repo-scope slot; scaffold it with checkride init --add ${slot}`;
        throw new Error(`target add: --add ${slot}: ${why}`);
      }
      return [slot, adapter.name];
    }),
  );
}

/** The tools the target's root already configures: each non-opt-in slot detection fills there, named. */
function adopted(cwd: string, name: string, pack: TargetPack, root: string): Record<string, string> {
  // Validate the root before detection looks for tools there, including on a dry run.
  const config = validateConfigObject({ targets: { [name]: { lang: pack.name, root } } }, join(cwd, 'checkride.config.json'), cwd);
  const checks = resolveChecks({ slots: SLOTS, adapters: ADAPTERS, config, cwd });
  return Object.fromEntries(
    checks.flatMap((r) => (r.target === name && r.origin === 'detected' && !r.optIn && r.adapter !== null ? [[r.slot, r.adapter.name]] : [])),
  );
}

/**
 * Whether the repo at `cwd`, which declares no targets, has an implicit target
 * to keep: its root marks a pack (R2.1), or its config and detection resolve
 * a target-scope check that runs a tool, such as an `.oxlintrc.json`, a
 * `fallow.toml` or a `packs.ts.checks` entry gives a markerless root.
 */
function implicitIsMarked(cwd: string): boolean {
  if (markedPack(markerAt(cwd)) !== null) return true;
  const checks = resolveChecks({ slots: SLOTS, adapters: ADAPTERS, config: loadConfig(cwd), cwd });
  return checks.some((r) => TARGET_SLOTS.has(r.slot) && r.adapter !== null && (r.origin === 'detected' || r.origin === 'config'));
}

/** Print the changes, and what was written, or that nothing was. */
function report(stdout: Out, heading: string, changes: readonly string[], written: readonly string[], dryRun: boolean): void {
  stdout.write(`\ncheckride target add: ${heading}\n\n`);
  for (const line of changes) stdout.write(`  ${line}\n`);
  stdout.write(dryRun ? '\ndry run: nothing written\n\n' : `\nwrote ${written.join(', ')}\n\n`);
}

/** Declare a target (R7.4); see the module comment. */
export async function runTargetAdd(options: TargetAddOptions): Promise<TargetAddResult> {
  const cwd = options.cwd ?? process.cwd();
  const stdout = options.stdout ?? process.stdout;
  const dryRun = options.dryRun ?? false;
  const pack = packOf(options.lang);
  const root = normalizeRoot(options.root);
  const add = options.add ?? [];
  const checks = { ...adopted(cwd, options.name, pack, options.root), ...blessedFor(pack, add) };
  const raw = readRawConfig(cwd, () => ({ $schema: generatedSchemaUrl() }));
  const change = addTarget(raw, { name: options.name, lang: pack.name, root, checks }, {
    rootName: options.rootName ?? DEFAULT_ROOT_NAME,
    implicitPack: implicitPack(markerAt(cwd)),
    targetSlots: TARGET_SLOTS,
    marked: !declaresTargets(raw) && implicitIsMarked(cwd),
  });
  // Check the entire path from the repo root before committing a config that
  // names these tools. A target can be a valid read through an internal link.
  const plan = await scaffoldSlotConfigs(join(cwd, root), add, { dryRun: true, pack: pack.name });
  for (const file of plan.written) assertWritablePath(cwd, join(root, file));
  const files = await writeTargetChange(cwd, change, { dryRun, command: 'target add' });
  const scaffold = dryRun || plan.written.length === 0 ? plan : await scaffoldSlotConfigs(join(cwd, root), add, { dryRun, pack: pack.name });
  const scaffolded = scaffold.written.map((file) => posix.join(root, file));
  const changes = [...change.changes, ...files.changes, ...scaffolded.map((file) => `${file} written (--add)`), ...scaffold.configured];
  const written = [...files.files, ...scaffolded];
  report(stdout, `${options.name} (${pack.name} at ${root})`, changes, written, dryRun);
  return { exitCode: 0, changes, written: dryRun ? [] : written };
}
