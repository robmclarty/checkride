/**
 * Built-in `smoke` check — a **liveness** probe of the built package, not a
 * type check (runtime *shapes* stay attw's job; the slots don't overlap).
 *
 * It enumerates the manifest's `exports` subpaths (falling back to `main`),
 * writes a probe script under `.check/`, and spawns a fresh
 * `node` on it (never in-process — isolation, the per-check timeout, and the
 * orchestrator's SIGTERM→SIGKILL reaping all apply). The probe asserts,
 * for every literal subpath:
 *
 *   - the built entry `await import()`s without throwing, and (for a dual
 *     package, that is, a subpath carrying an explicit `require` condition) also
 *     `require()`s cleanly — both through package **self-reference**
 *     (`import '<pkg>/<subpath>'`), exercising the real `exports`-map resolution
 *     a consumer would hit;
 *   - every **value** export named in the matching dist `.d.ts` is present at
 *     runtime. Export names come from a conservative, dependency-free `.d.ts`
 *     scanner ({@link scanValueExports}), and only those a `.d.ts` declares as
 *     values are asserted ({@link liveExports}). It errs toward
 *     *under*-collection: a missed name is only a weaker assertion, never a
 *     false failure.
 *
 * Wildcard (`./*`) and `null` (blocked) subpaths, and those that lead to data
 * or a stylesheet (notably the near-universal `"./package.json"` export) or to
 * types alone, carry no runtime module to probe, so they are skipped and
 * counted in the JSON output. A missing built artifact is caught before
 * spawning and reported with a "did `build` run?" hint.
 *
 * Returns a result the orchestrator persists to `.check/smoke.json`:
 *   stdout `{ ok: true,  results: [...], skipped: [...] }`   on success (exit 0)
 *   stdout `{ ok: false, results: [...], skipped: [...] }`   on an import/export miss (exit 1)
 *   stdout `{ ok: false, error, ... }`                       on a setup failure (bad manifest, missing dist, crashed probe)
 */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { prepareScratch, scratchDir, scratchFiles } from './artifacts/index.js';
import { writeFileAtomic } from './atomic.js';
import { errorMessage } from './errors.js';
import { isRecord, withoutMark } from './json.js';
import type { CheckOutcome } from './links.js';
import { builtInError } from './links.js';
import { readTextAsync } from './read.js';

/** The smoke probe spawner — same signature as the orchestrator's `spawnCheck`. */
export type SmokeSpawn = (
  command: string,
  args: string[],
  cwd: string,
  timeoutSec?: number,
) => Promise<CheckOutcome>;

/** A subpath skipped during enumeration, tagged with why it carries no required file. */
export type SmokeSkip = { subpath: string; reason: string };

/**
 * One enumerated `exports` subpath (or the `main` fallback). File paths are
 * manifest-relative with any leading `./` stripped, for on-disk existence and
 * `.d.ts` scanning; `specifier` is the package self-reference used by the probe
 * — `null` in `main`-fallback mode (no `exports` to self-resolve; the probe
 * imports the concrete file instead), or when the manifest has no `name`.
 */
export type SmokeTarget = {
  subpath: string;
  specifier: string | null;
  importFile: string | null;
  requireFile: string | null;
  typesFile: string | null;
  hasRequire: boolean;
};

/** Read `obj[key]` as a non-empty string, else null. */
function strField(manifest: Record<string, unknown>, key: string): string | null {
  const value = manifest[key];
  return typeof value === 'string' && value ? value : null;
}

/** Strip a leading `./` so manifest targets compare/resolve on equal footing. */
function normalize(target: string): string {
  return target.startsWith('./') ? target.slice(2) : target;
}

function normalizeMaybe(target: string | null): string | null {
  return target === null ? null : normalize(target);
}

/**
 * Resolve a conditional `exports` value to its first string leaf, stepping only
 * through the named conditions (in priority order) and recursing into nested
 * condition objects. A bare string is unconditional and returns as-is; an
 * unrecognized shape returns null (skipped — conservative on exotic maps).
 */
function resolveConditional(node: unknown, conditions: readonly string[]): string | null {
  if (typeof node === 'string') return node;
  if (!isRecord(node)) return null;
  for (const cond of conditions) {
    if (cond in node) {
      const resolved = resolveConditional(node[cond], conditions);
      if (resolved !== null) return resolved;
    }
  }
  return null;
}

/**
 * Normalize the `exports` field to `[subpath, value]` entries. A subpath map
 * has keys starting with `.`; a bare string or a conditions-only object (no
 * `.`-keys) is the sugar for the `.` subpath.
 */
function exportEntries(exportsField: unknown): [string, unknown][] {
  if (typeof exportsField === 'string') return [['.', exportsField]];
  if (isRecord(exportsField)) {
    const keys = Object.keys(exportsField);
    if (keys.some((key) => key.startsWith('.'))) return keys.map((key) => [key, exportsField[key]]);
    return [['.', exportsField]];
  }
  return [];
}

/** The `.d.ts` target for a subpath: its `types` condition, or the top-level `types`/`typings` for `.`. */
function resolveTypesFile(value: unknown, manifest: Record<string, unknown>, subpath: string): string | null {
  const conditioned = isRecord(value) ? normalizeMaybe(resolveConditional(value, ['types', 'typings'])) : null;
  if (conditioned !== null) return conditioned;
  if (subpath === '.') return normalizeMaybe(strField(manifest, 'types') ?? strField(manifest, 'typings'));
  return null;
}

/**
 * The explicit `require`-condition target, or null. A dual package carries a
 * `require` condition; a bare-string target is single-format and must NOT be
 * require-probed (requiring an ESM file would throw — a false failure).
 */
function resolveRequireFile(value: unknown): string | null {
  const requireNode = isRecord(value) ? value['require'] : undefined;
  if (requireNode === undefined) return null;
  return normalizeMaybe(resolveConditional(requireNode, ['import', 'module', 'default', 'require']));
}

/** Whether an `exports` value holds `types` conditions alone, so there is nothing to import at run time. */
function typesOnly(value: unknown): boolean {
  return isRecord(value) && Object.entries(value).every(([condition, target]) => /^typ(?:es|ings)\b/.test(condition) || typesOnly(target));
}

/**
 * The files `import()` loads no module from, each with why the probe passes it
 * over. A `.json` one, such as the near-universal `"./package.json":
 * "./package.json"`, would need an `with { type: 'json' }` attribute the probe
 * can't supply, and carries no value exports to assert.
 */
const NOT_MODULES: readonly (readonly [RegExp, string])[] = [
  [/\*/, 'wildcard target'],
  [/\.json$/, 'json data subpath'],
  [/\.d\.[cm]?ts$/, 'types-only subpath'],
  [/\.(?!(?:[cm]?[jt]s|node|wasm)$)[^./]+$/, 'not a JavaScript module'],
];

/** Why an `exports` entry carries no module to probe, or `null` when it does. `file` is the one it leads to at run time. */
function skipReason(subpath: string, value: unknown, file: string | null): string | null {
  if (subpath.includes('*')) return 'wildcard subpath';
  if (value === null) return 'null (blocked) subpath';
  if (typesOnly(value)) return 'types-only subpath';
  return NOT_MODULES.find(([ending]) => ending.test(file ?? ''))?.[1] ?? null;
}

/** Turn one `exports` entry into a target to probe, or a skip with its reason. */
function entryToTarget(
  subpath: string,
  value: unknown,
  name: string | null,
  manifest: Record<string, unknown>,
): { target: SmokeTarget } | { skip: SmokeSkip } {
  const importFile = normalizeMaybe(resolveConditional(value, ['import', 'module', 'default']));
  const requireFile = resolveRequireFile(value);
  const reason = skipReason(subpath, value, importFile ?? requireFile);
  if (reason !== null) return { skip: { subpath, reason } };
  const specifier = name === null ? null : subpath === '.' ? name : name + subpath.slice(1);
  return {
    target: {
      subpath,
      specifier,
      importFile,
      requireFile,
      typesFile: resolveTypesFile(value, manifest, subpath),
      hasRequire: requireFile !== null,
    },
  };
}

/** The single `main`-fallback target when a manifest has no `exports` field, or null when it has no `main`. */
function mainTarget(manifest: Record<string, unknown>): SmokeTarget | null {
  const main = strField(manifest, 'main');
  if (main === null) return null;
  const typesFile = normalizeMaybe(strField(manifest, 'types') ?? strField(manifest, 'typings'));
  return { subpath: '.', specifier: null, importFile: normalize(main), requireFile: null, typesFile, hasRequire: false };
}

/**
 * Enumerate the smoke targets from a manifest: every literal `exports`
 * subpath, or the `main` entry when there is no `exports` field. Wildcard and
 * `null` subpaths are skipped with a reason (they name no single file). The
 * self-reference `specifier` is derived from the package `name`.
 */
export function enumerateExports(manifest: Record<string, unknown>): {
  targets: SmokeTarget[];
  skipped: SmokeSkip[];
} {
  const exportsField = manifest['exports'];
  if (exportsField === undefined || exportsField === null) {
    const main = mainTarget(manifest);
    return { targets: main ? [main] : [], skipped: [] };
  }

  const name = strField(manifest, 'name');
  const targets: SmokeTarget[] = [];
  const skipped: SmokeSkip[] = [];
  for (const [subpath, value] of exportEntries(exportsField)) {
    const result = entryToTarget(subpath, value, name, manifest);
    if ('skip' in result) skipped.push(result.skip);
    else targets.push(result.target);
  }
  return { targets, skipped };
}

/**
 * Strip comments so an `export` inside a JSDoc block or `//` line can't be
 * mistaken for a real declaration. Block comments first (they can span lines),
 * then line comments.
 */
function stripComments(dts: string): string {
  return dts.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

/**
 * Only top-level (column-0) `export` declarations — never one nested inside a
 * `declare namespace { … }`, which is indented in `.d.ts` emit. `function`,
 * `const`, `class`, `enum` (optionally `abstract` for a class); the negative
 * lookahead drops `const enum` (a const enum has no runtime object).
 */
const DECL_RE = /^export\s+declare\s+(?:abstract\s+)?(?:function|const|class|enum)\s+(?!enum\b)([A-Za-z_$][\w$]*)/gm;

/** A top-level `export { … }` block (optionally `export type { … }`, which is type-only). */
const NAMED_RE = /^export\s+(type\s+)?\{([^}]*)\}/gm;

/**
 * The runtime name a single `export { … }` specifier binds, or null when it is
 * type-only (`type X`) or not a plain identifier. An alias (`foo as bar`)
 * resolves to the exported name (`bar`).
 */
function namedExportBinding(spec: string): string | null {
  const trimmed = spec.trim();
  if (trimmed === '' || /^type\s/.test(trimmed)) return null;
  const aliased = /\bas\s+([A-Za-z_$][\w$]*)$/.exec(trimmed);
  const exported = aliased ? aliased[1] : trimmed;
  return exported !== undefined && /^[A-Za-z_$][\w$]*$/.test(exported) ? exported : null;
}

/**
 * Scan a dist `.d.ts` for the **value** exports a live module must expose:
 * `export declare function|const|class|enum` and the non-`type` specifiers of
 * `export { … }` (aliases resolve to the exported name). Type-only forms —
 * `export type`, `export interface`, `export type { … }`, and `{ type X }`
 * specifiers — are excluded, as are `const enum`s and anything nested in a
 * namespace. Conservative by design: it under-collects on exotic shapes rather
 * than assert a name that isn't a runtime value.
 */
export function scanValueExports(dts: string): string[] {
  const source = stripComments(dts);
  const names = new Set<string>();

  for (const match of source.matchAll(DECL_RE)) {
    if (match[1]) names.add(match[1]);
  }

  for (const match of source.matchAll(NAMED_RE)) {
    if (match[1]) continue; // `export type { … }` — the whole block is type-only.
    for (const spec of (match[2] ?? '').split(',')) {
      const binding = namedExportBinding(spec);
      if (binding !== null) names.add(binding);
    }
  }

  return [...names].toSorted();
}

/**
 * What makes a name a runtime value in a `.d.ts`, exported or not: its own
 * top-level declaration, that of a namespace with a value inside, or a module
 * imported whole. A `const enum` has no runtime object.
 */
const VALUE_RES: readonly RegExp[] = [
  /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:function|const|let|var|class|enum)\s+(?!enum\b)([A-Za-z_$][\w$]*)/gm,
  /^(?:export\s+)?(?:declare\s+)?namespace\s+([A-Za-z_$][\w$]*)\s*\{[^}]*\b(?:function|const|let|var|class|enum)\s+(?!enum\b)/gm,
  /\*\s+as\s+([A-Za-z_$][\w$]*)/g,
];

/** A default export that is a value, whatever its name. */
const DEFAULT_RE = /^export\s+default\s+(?!interface\b)/m;

/** A name imported, exported or re-exported under another. */
const ALIAS_RE = /([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)/g;

/** A module of the package itself that a `.d.ts` takes names from. */
const FROM_RE = /\bfrom\s+['"](\.[^'"]*)['"]/g;

/** The declaration file of the module `spec` names from `file`, if it's on disk. */
function declarationOf(file: string, spec: string): string | undefined {
  const base = join(dirname(file), spec);
  return [base.replace(/\.([cm]?)js$/, '.d.$1ts'), `${base}.d.ts`, join(base, 'index.d.ts')].find((path) => /\.d\.[cm]?ts$/.test(path) && existsSync(path));
}

/** What one `.d.ts` says of names: the runtime values it declares, the names it knows under another, and the files of the package it takes names from. */
type Declared = { values: string[]; aliases: (readonly [string, string])[]; files: string[] };

/** {@link Declared} for the `.d.ts` at `file`, or nothing for one that can't be read. */
async function declaredIn(file: string): Promise<Declared> {
  const dts = stripComments((await readTextAsync(file)) ?? '');
  const values = VALUE_RES.flatMap((re) => [...dts.matchAll(re)].map(([, name = '']) => name));
  return {
    values: DEFAULT_RE.test(dts) ? [...values, 'default'] : values,
    aliases: [...dts.matchAll(ALIAS_RE)].map(([, name = '', other = '']) => [name, other] as const),
    files: [...dts.matchAll(FROM_RE)].flatMap(([, spec = '']) => declarationOf(file, spec) ?? []),
  };
}

/**
 * The value exports of the `.d.ts` at `file` to look for at run time. tsc
 * writes a re-exported interface as it does a function, `export { Options }
 * from './types.js'`, so a name counts only when that file, or one it takes
 * names from, declares it as a value. A name from anything but a relative path,
 * another package's say, is left out, since that file isn't read.
 */
async function liveExports(file: string): Promise<string[]> {
  const files = new Set([file]);
  const read: Declared[] = [];
  for (const at of files) {
    // oxlint-disable-next-line no-await-in-loop -- sequential by nature: each file names the next ones.
    const declared = await declaredIn(at);
    read.push(declared);
    for (const next of declared.files) files.add(next);
  }
  const values = new Set(read.flatMap((declared) => declared.values));
  // A file is read before the ones it takes names from, so theirs are renamed first.
  for (const [name, other] of read.flatMap((declared) => declared.aliases).toReversed()) if (values.has(name)) values.add(other);
  return scanValueExports((await readTextAsync(file)) ?? '').filter((name) => values.has(name));
}

/** One probe plan entry, embedded verbatim into the generated probe script. */
type ProbeEntry = { subpath: string; importArg: string; requireArg: string | null; expected: string[] };

/** What the probe's last line opens with, ahead of its verdict, so that nothing a module prints is read as one. */
const VERDICT = 'checkride smoke verdict: ';

/**
 * Node resolves a self-reference from the module doing the import. A linked
 * scratch folder can put the probe in another package entirely. Supply both
 * loaders from an ES module evaluated in the package's own working directory.
 * Keep the variable length plan in the file, off the command line.
 */
const LAUNCH = [
  "import { createRequire } from 'node:module';",
  "import { pathToFileURL } from 'node:url';",
  'const { probe } = await import(pathToFileURL(process.argv[1]).href);',
  'await probe((name) => import(name), createRequire(import.meta.url));',
].join('\n');

const PROBE_BODY = [
  'export async function probe(load, require) {',
  'const results = [];',
  'for (const t of TARGETS) {',
  '  const r = { subpath: t.subpath, ok: true, errors: [] };',
  '  let mod = null;',
  '  try { mod = await load(t.importArg); }',
  "  catch (err) { r.ok = false; r.errors.push('import failed: ' + (err && err.message ? err.message : String(err))); }",
  '  if (mod) {',
  '    const missing = t.expected.filter((n) => !(n in mod));',
  "    if (missing.length) { r.ok = false; r.errors.push('missing value export(s): ' + missing.join(', ')); }",
  '  }',
  '  if (t.requireArg) {',
  '    try {',
  '      const cjs = require(t.requireArg);',
  "      const obj = cjs && (typeof cjs === 'object' || typeof cjs === 'function') ? cjs : {};",
  '      const missing = t.expected.filter((n) => !(n in obj));',
  "      if (missing.length) { r.ok = false; r.errors.push('missing value export(s) via require: ' + missing.join(', ')); }",
  "    } catch (err) { r.ok = false; r.errors.push('require failed: ' + (err && err.message ? err.message : String(err))); }",
  '  }',
  '  results.push(r);',
  '}',
  'const ok = results.every((r) => r.ok);',
  "const said = results.flatMap((r) => r.errors.map((e) => 'smoke: ' + r.subpath + ': ' + e + '\\n')).join('');",
  "const verdict = '\\n" + VERDICT + "' + JSON.stringify({ ok, results }) + '\\n';",
  // A module may leave a timer or a server running, which would hold the process open.
  'process.stderr.write(said, () => process.stdout.write(verdict, () => process.exit(ok ? 0 : 1)));',
  '}',
  '',
].join('\n');

/** Read and parse the manifest; a missing/unreadable/non-object file is a setup failure. */
async function readManifest(
  cwd: string,
): Promise<{ ok: true; manifest: Record<string, unknown> } | { ok: false; error: string }> {
  try {
    const parsed: unknown = JSON.parse(withoutMark(await readFile(join(cwd, 'package.json'), 'utf8')));
    if (!isRecord(parsed)) return { ok: false, error: 'package.json is not an object' };
    return { ok: true, manifest: parsed };
  } catch (err) {
    return { ok: false, error: `could not read package.json: ${errorMessage(err)}` };
  }
}

/** Where `file` is on disk, or `null`. It's found as Node finds a `main`, which may leave off an extension, or name a directory for its index. */
function onDisk(cwd: string, file: string): string | null {
  const path = join(cwd, file);
  try {
    return createRequire(path).resolve(path);
  } catch {
    return null;
  }
}

/** Build one probe entry for a target, reading its `.d.ts` for expected value names. */
async function planTarget(cwd: string, target: SmokeTarget): Promise<ProbeEntry> {
  const file = target.importFile === null ? null : onDisk(cwd, target.importFile);
  const importArg = target.specifier ?? (file === null ? '' : pathToFileURL(file).href);
  const requireArg = target.specifier !== null && target.hasRequire ? target.specifier : null;
  const expected = target.typesFile === null ? [] : await liveExports(join(cwd, target.typesFile));
  return { subpath: target.subpath, importArg, requireArg, expected };
}

/** The verdict the probe printed, among whatever the modules it loaded printed too, or `null` when it printed none. */
function verdictIn(stdout: string): { ok: boolean; results: unknown } | null {
  const line = stdout.split('\n').findLast((text) => text.startsWith(VERDICT));
  const parsed: unknown = line === undefined ? null : JSON.parse(line.slice(VERDICT.length));
  return isRecord(parsed) ? { ok: parsed['ok'] === true, results: parsed['results'] } : null;
}

/**
 * Run the `smoke` check against `cwd`. Reads the manifest, enumerates its
 * targets, verifies the built artifacts exist (a miss is reported with a "did
 * build run?" hint before anything is spawned), then writes and runs the probe
 * through the injected `spawn`. Never throws: every setup failure resolves to a
 * failing outcome, apart from a `.check/` it can't write the probe into, which
 * resolves to a skip with the scratch reason.
 */
export async function checkSmoke(opts: {
  cwd: string;
  spawn: SmokeSpawn;
  timeoutSec?: number;
  /** The scratch directory, relative to `cwd`: the suite's own, `.check` for the default suite. */
  scratch: string;
}): Promise<CheckOutcome> {
  const { cwd, spawn, timeoutSec, scratch } = opts;

  const read = await readManifest(cwd);
  if (!read.ok) return builtInError('smoke', read.error);

  const { targets, skipped } = enumerateExports(read.manifest);
  if (targets.length === 0) {
    const passed = skipped.map(({ subpath, reason }) => `${subpath}: ${reason}`).join(', ');
    return builtInError(
      'smoke',
      'no exports/main entry to smoke-test',
      `no \`exports\` subpaths or \`main\` to import — nothing to smoke-test${passed && ` (${passed})`}`,
    );
  }

  // A required built entry that isn't on disk means the artifact checks are
  // running before a build produced `dist/` — the most common smoke failure.
  // Catch it here with a friendly hint rather than a raw import error.
  const missingDist = targets
    .filter((t) => t.importFile !== null && onDisk(cwd, t.importFile) === null)
    .map((t) => t.importFile ?? '');
  if (missingDist.length > 0) {
    return builtInError(
      'smoke',
      `built artifact(s) not found: ${missingDist.join(', ')}`,
      `built artifact(s) not found: ${missingDist.join(', ')} — did \`build\` run?`,
    );
  }

  const plan = await Promise.all(targets.map((t) => planTarget(cwd, t)));

  // Keep scratch in the repo whatever `--out` says. A read-only checkout skips the check.
  const probePath = join(scratchDir(cwd, scratch), 'smoke-probe.mjs');
  try {
    const unwritable = await prepareScratch(cwd, scratch);
    if (unwritable !== null) return { ok: true, exit_code: 0, stdout: '', stderr: '', skip: unwritable };
    const files = await scratchFiles(cwd, scratchDir(cwd, scratch));
    files.check(probePath);
    await writeFileAtomic(probePath, `const TARGETS = ${JSON.stringify(plan)};\n${PROBE_BODY}`);
  } catch (error) {
    return builtInError('smoke', errorMessage(error));
  }

  const outcome = await spawn('node', ['--input-type=module', '--eval', LAUNCH, probePath], cwd, timeoutSec);
  if (outcome.exit_code === -1) return outcome;

  const verdict = verdictIn(outcome.stdout);
  if (verdict !== null) {
    const merged = `${JSON.stringify({ ...verdict, skipped }, null, 2)}\n`;
    if (verdict.ok) {
      return {
        ok: true,
        exit_code: 0,
        stdout: merged,
        stderr: `check-smoke: ${plan.length} subpath(s) imported cleanly, all scanned value exports present\n`,
      };
    }
    return { ok: false, exit_code: 1, stdout: merged, stderr: outcome.stderr || 'check-smoke: one or more subpaths failed\n' };
  }

  // No verdict: the probe process itself failed, as it does when a module ends it.
  const detail = outcome.stderr.trim() || outcome.stdout.trim();
  return builtInError(
    'smoke',
    `smoke probe failed (exit ${outcome.exit_code})`,
    `smoke probe failed (exit ${outcome.exit_code})${detail ? `\n${detail}` : ''}`,
  );
}
