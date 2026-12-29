/**
 * Built-in `pack` check.
 *
 * Runs the detected package manager's tarball dry-run (`<pm> pack --dry-run
 * --json`, lifecycle scripts suppressed) and inspects the file list the way a
 * publish would ship it:
 *
 *   - every path the manifest promises (`exports`/`main`/`types`/`bin` targets,
 *     plus `README.md`) must be present — a miss means the package resolves to a
 *     file the tarball never included;
 *   - no path may match the fixed deny list (TypeScript source, tests, `src/`,
 *     `docs/`, `scripts/`, `.check/` and kin), with a carve-out for `dist`
 *     declaration files (`*.d.{ts,mts,cts}` and their maps) which are legitimate
 *     shipped artifacts.
 *
 * pnpm packs what the manifest's `publishConfig` says ({@link readPacked}), so
 * both are asked of the manifest and the directory that ship.
 *
 * The pack subprocess is spawned through the orchestrator's registering spawner
 * (injected as `spawn`), so its child is tracked as in flight and inherits the
 * per-check timeout + SIGTERM→SIGKILL reaping like every other check.
 *
 * Returns a result the orchestrator persists to `.check/pack.json`:
 *   stdout `{ ok: true, files: [...] }`                        on success (exit 0)
 *   stdout `{ ok: false, missing: [...], forbidden: [...] }`   on a content miss (exit 1)
 *   stdout `{ ok: false, error, ... }`                         when pack itself failed or emitted malformed output (exit 1)
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';

import { locatedSync, workTree } from './contain.js';
import { errorMessage } from './errors.js';
import { isRecord, withoutMark } from './json.js';
import type { CheckOutcome } from './links.js';
import { builtInError } from './links.js';
import type { PackageManager } from './launch/index.js';
import { parseToolJson } from './tool-json.js';

/** A forbidden path in the tarball, tagged with the deny pattern it matched. */
type Forbidden = { path: string; pattern: string };

/** The pack subprocess spawner — same signature as the orchestrator's `spawnCheck`. */
export type PackSpawn = (
  command: string,
  args: string[],
  cwd: string,
  timeoutSec?: number,
) => Promise<CheckOutcome>;

/**
 * The pack invocation for `pm`, or `null` when the PM has no supported
 * `pack --dry-run --json` form (yarn/bun — unavailable-until-adapter, mirroring
 * the pnpm-only `security` slot). Both supported managers emit npm's
 * `files[].path` shape, and both must have
 * lifecycle scripts suppressed so a `"prepack": "<build>"` can't rewrite `dist/`
 * mid-wave-20 under smoke/snippets-dist — npm spells that `--ignore-scripts`,
 * pnpm rejects that flag and spells it `--config.ignore-scripts=true`.
 */
export function packInvocation(pm: PackageManager): { command: string; args: string[] } | null {
  const base = ['pack', '--dry-run', '--json'];
  if (pm === 'npm') return { command: 'npm', args: [...base, '--ignore-scripts'] };
  if (pm === 'pnpm') return { command: 'pnpm', args: [...base, '--config.ignore-scripts=true'] };
  return null;
}

/** True when the PM rejected the `--dry-run` flag itself, not the pack. */
function rejectedDryRun(outcome: CheckOutcome): boolean {
  const text = `${outcome.stdout}\n${outcome.stderr}`;
  return text.includes('Unknown option') && text.includes('dry-run');
}

/**
 * The fallback for pnpm without `pack --dry-run` — the flag only landed in
 * pnpm 10.26.0, and every earlier pnpm (all of 9.x, 10.x through 10.25)
 * rejects it with `Unknown option: 'dry-run'`, which failed the slot hard on
 * a manager checkride promises to support. A real pack into a temp
 * destination emits the same npm-shaped `files[].path` JSON (verified back to
 * 10.18.1) and honors the same lifecycle-script suppression; the destination
 * lives outside the repo so a tarball can never land in the tree or another
 * check's view, and it is removed with the temp dir afterward, success or
 * not. Capability fallback by design: probing `pnpm --version` would trade
 * one brittle coupling for another.
 */
async function spawnPackFallback(
  spawn: PackSpawn,
  cwd: string,
  timeoutSec: number | undefined,
): Promise<CheckOutcome> {
  const dest = await mkdtemp(join(tmpdir(), 'checkride-pack-'));
  try {
    return await spawn(
      'pnpm',
      ['pack', '--json', '--pack-destination', dest, '--config.ignore-scripts=true'],
      cwd,
      timeoutSec,
    );
  } finally {
    await rm(dest, { recursive: true, force: true });
  }
}

/** Strip a leading `./` so manifest targets and pack paths compare on equal footing. */
function normalize(target: string): string {
  return target.startsWith('./') ? target.slice(2) : target;
}

/**
 * Collect every concrete file target reachable from an `exports` value: recurse
 * through condition/subpath objects and gather the string leaves. Relative
 * (`./…`) targets only — bare condition strings like `"default"` are keys, never
 * values here — and wildcard entries (`./dist/*.js`) and `null` (a blocked
 * subpath) are skipped, since neither names a single required file.
 */
function collectExportTargets(node: unknown, acc: Set<string>): void {
  if (typeof node === 'string') {
    if (node.startsWith('./') && !node.includes('*')) acc.add(normalize(node));
    return;
  }
  if (node && typeof node === 'object') {
    for (const value of Object.values(node)) collectExportTargets(value, acc);
  }
}

/** Add a single string field, such as a `bin` target, if it names a concrete file. */
function addField(value: unknown, acc: Set<string>): void {
  if (typeof value === 'string' && value && !value.includes('*')) acc.add(normalize(value));
}

/** What may be left off the end of a `types`, which TypeScript completes: the extension, or a directory's index. */
const TYPES_ENDS = ['', '.d.ts', '/index.d.ts'];

/** The entry fields that may leave off their file's end, each with the ends it's completed with, a `main`'s by Node. */
const LEFT_OFF: Readonly<Record<string, readonly string[]>> = {
  main: ['', '.js', '.json', '.node', '/index.js', '/index.json', '/index.node'],
  types: TYPES_ENDS,
  typings: TYPES_ENDS,
};

/** The file of `packed` that `value` names with one of `ends`, or `value` as written when it names none. */
function completed(value: unknown, ends: readonly string[], packed: ReadonlySet<string>): unknown {
  if (typeof value !== 'string') return value;
  return ends.map((end) => posix.normalize(value + end)).find((path) => packed.has(path)) ?? value;
}

/**
 * The set of paths the tarball must contain, derived from the manifest:
 * resolved `exports` targets, `main`, `types`/`typings`, `bin` targets — plus
 * `README.md`, which every publish is expected to ship. `packed`, the files
 * the tarball holds, says which file a `main` or `types` without an extension
 * means.
 */
export function deriveRequired(manifest: Record<string, unknown>, packed: ReadonlySet<string> = new Set()): Set<string> {
  const required = new Set<string>();
  collectExportTargets(manifest['exports'], required);
  for (const [field, ends] of Object.entries(LEFT_OFF)) addField(completed(manifest[field], ends, packed), required);
  const bin = manifest['bin'];
  if (typeof bin === 'string') addField(bin, required);
  else if (bin && typeof bin === 'object') {
    for (const value of Object.values(bin)) addField(value, required);
  }
  required.add('README.md');
  return required;
}

/**
 * Fixed deny list: paths that must never ship. A declaration file in the built
 * directory is exempt (`isBuiltDeclaration` — the carve-out is applied before
 * these), so `\.ts$` here bites `.ts` source, and a `.d.ts` anywhere else that
 * the manifest doesn't name.
 */
const DENY: readonly { re: RegExp; label: string }[] = [
  { re: /\.ts$/, label: 'TypeScript source' },
  { re: /\.test\./, label: 'test file' },
  { re: /(^|\/)src(\/|$)/, label: 'src/' },
  { re: /(^|\/)test(\/|$)/, label: 'test/' },
  { re: /(^|\/)docs(\/|$)/, label: 'docs/' },
  { re: /(^|\/)scripts(\/|$)/, label: 'scripts/' },
  { re: /(^|\/)\.check(\/|$)/, label: '.check/' },
  { re: /(^|\/)\.stryker-tmp(\/|$)/, label: '.stryker-tmp/' },
];

/**
 * A built declaration artifact — any `.d.ts`, `.d.mts` or `.d.cts` anywhere
 * under `built`, and their source maps. These legitimately ship, so they are
 * exempt from the deny list even though `dist/index.d.ts` matches `\.ts$`.
 */
function isBuiltDeclaration(path: string, built: string): boolean {
  return path.startsWith(built) && /\.d\.(ts|mts|cts)(\.map)?$/.test(path);
}

/**
 * Diff the packed file list against the required set and deny list. A required
 * path always wins over the deny list (you can't forbid a file you also
 * require), and a declaration under `built` is exempt via the carve-out: `dist/`,
 * or `''` for a package published from its built directory. Each path is as it
 * ships, since a directory it's published from can be called `src` or `docs`.
 */
export function evaluatePack(
  filePaths: readonly string[],
  required: ReadonlySet<string>,
  built = 'dist/',
): { missing: string[]; forbidden: Forbidden[] } {
  const present = new Set(filePaths);
  const missing = [...required].filter((path) => !present.has(path));

  const forbidden: Forbidden[] = [];
  for (const path of filePaths) {
    if (required.has(path)) continue;
    if (isBuiltDeclaration(path, built)) continue;
    const rule = DENY.find((d) => d.re.test(path));
    if (rule) forbidden.push({ path, pattern: rule.re.source });
  }
  return { missing, forbidden };
}

/** Read `obj[key]` off an unknown value without an unsafe assertion. */
function prop(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

/**
 * Parse the `files[].path` array out of a `pack --dry-run --json` payload.
 * Tolerant of a launcher preamble ahead of the JSON — see `parseToolJson`.
 */
function parsePackFiles(stdout: string): string[] {
  const json = parseToolJson(stdout);
  if (!json) throw new Error('pack output was not JSON');
  const parsed = json.value;
  const entry = Array.isArray(parsed) ? parsed[0] : parsed;
  const files = prop(entry, 'files');
  if (!Array.isArray(files)) throw new Error('pack output missing a `files` array');
  return files.map((f) => {
    const path = prop(f, 'path');
    return typeof path === 'string' ? path : '';
  });
}

/** Read and parse the manifest; a missing/unreadable/non-object file is a failure. */
async function readManifest(
  cwd: string,
): Promise<{ ok: true; manifest: Record<string, unknown> } | { ok: false; message: string }> {
  try {
    const parsed: unknown = JSON.parse(withoutMark(await readFile(join(cwd, 'package.json'), 'utf8')));
    if (!isRecord(parsed)) return { ok: false, message: 'package.json is not an object' };
    return { ok: true, manifest: parsed };
  } catch (err) {
    return { ok: false, message: errorMessage(err) };
  }
}

/** The manifest fields {@link deriveRequired} reads, each of which pnpm takes from `publishConfig` when it's there. */
const ENTRY_FIELDS: ReadonlySet<string> = new Set(['exports', 'main', 'types', 'typings', 'bin']);

/** `manifest` as pnpm publishes it: with the entry fields its `publishConfig` gives in place of its own. */
function asPublished(manifest: Record<string, unknown>): Record<string, unknown> {
  const config = manifest['publishConfig'];
  const given = isRecord(config) ? Object.entries(config).filter(([field]) => ENTRY_FIELDS.has(field)) : [];
  return { ...manifest, ...Object.fromEntries(given) };
}

/**
 * What `pm` packs: `dir`, the directory it packs, relative to `cwd` and empty
 * for `cwd` itself, and the manifest that ships. pnpm reads `publishConfig`
 * for both, and npm for neither. Its `directory` is packed in place of the
 * package's own, with the manifest found there.
 */
async function readPacked(
  cwd: string,
  pm: PackageManager,
): Promise<{ ok: true; dir: string; manifest: Record<string, unknown> } | { ok: false; message: string }> {
  const own = await readManifest(cwd);
  if (!own.ok) return own;
  if (pm !== 'pnpm') return { ...own, dir: '' };
  const directory = prop(own.manifest['publishConfig'], 'directory');
  const dir = typeof directory === 'string' ? posix.relative('.', directory) : '';
  if (dir === '') return { ok: true, dir, manifest: asPublished(own.manifest) };
  if (locatedSync(workTree(cwd), join(cwd, dir, 'package.json')) === 'outside') {
    return { ok: false, message: `publishConfig.directory ${JSON.stringify(directory)} leads outside the repository` };
  }
  const read = await readManifest(join(cwd, dir));
  return read.ok ? { ok: true, dir, manifest: asPublished(read.manifest) } : read;
}

/**
 * Run the `pack` check against `cwd`. Reads the manifest to derive the required
 * set, spawns the PM's pack dry-run through the injected `spawn`, then diffs the
 * tarball's file list. Never throws: a missing/unreadable manifest, a failed
 * pack subprocess, or malformed output all resolve to a failing outcome.
 */
export async function checkPack(opts: {
  cwd: string;
  pm: PackageManager;
  spawn: PackSpawn;
  timeoutSec?: number;
}): Promise<CheckOutcome> {
  const { cwd, pm, spawn, timeoutSec } = opts;

  const invocation = packInvocation(pm);
  // Availability is gated upstream (`isAvailableUnder`); this is a defensive guard.
  if (!invocation) return builtInError('pack', `pack is unavailable under ${pm}`, `pack --dry-run is unsupported under ${pm}`);

  const read = await readPacked(cwd, pm);
  if (!read.ok) return builtInError('pack', `could not read package.json: ${read.message}`);

  let outcome = await spawn(invocation.command, invocation.args, cwd, timeoutSec);
  if (outcome.exit_code !== 0 && pm === 'pnpm' && rejectedDryRun(outcome)) {
    outcome = await spawnPackFallback(spawn, cwd, timeoutSec);
  }
  if (outcome.exit_code === -1) return outcome;
  if (outcome.exit_code !== 0) {
    const error = `${invocation.command} pack exited ${outcome.exit_code}`;
    const detail = outcome.stderr.trim() || outcome.stdout.trim();
    return builtInError('pack', error, detail ? `${error}\n${detail}` : error);
  }

  let filePaths: string[];
  try {
    filePaths = parsePackFiles(outcome.stdout);
  } catch (err) {
    const error = `pack JSON parse failed: ${errorMessage(err)}`;
    return builtInError('pack', error, `${error}\n${outcome.stdout.slice(0, 500)}`);
  }

  const packed = evaluatePack(filePaths, deriveRequired(read.manifest, new Set(filePaths)), read.dir === '' ? undefined : '');
  // pnpm lists a file from the directory it packed, and the report names it from `cwd`.
  const from = (path: string): string => posix.join(read.dir, path);
  const files = filePaths.map(from);
  const missing = packed.missing.map(from);
  const forbidden = packed.forbidden.map((f) => ({ ...f, path: from(f.path) }));

  if (missing.length === 0 && forbidden.length === 0) {
    return {
      ok: true,
      exit_code: 0,
      stdout: `${JSON.stringify({ ok: true, files }, null, 2)}\n`,
      stderr: `check-pack: ${files.length} file(s) ship; required set present, no forbidden paths\n`,
    };
  }

  const lines = [
    ...missing.map((path) => `check-pack: missing required file: ${path}`),
    ...forbidden.map((f) => `check-pack: forbidden path ${f.path} (matched /${f.pattern}/)`),
  ];
  return {
    ok: false,
    exit_code: 1,
    stdout: `${JSON.stringify({ ok: false, missing, forbidden }, null, 2)}\n`,
    stderr: `${lines.join('\n')}\n`,
  };
}
