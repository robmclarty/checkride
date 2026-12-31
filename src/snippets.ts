/**
 * Built-in `snippets` check.
 *
 * A doc snippet typecheck. It pulls
 * fenced ```ts / ```typescript blocks out of `README.md` and the non-recursive
 * `docs/*.md`, and typechecks only the ones explicitly opted in with an HTML
 * comment on the line immediately above the fence:
 *
 *     <!-- snippet: check -->
 *
 * Opt-in (rather than checking every fence) keeps the check honest: many doc
 * fences are deliberately partial fragments that assert nothing about the API.
 * A tagged snippet that fails to compile is documentation that lies — this
 * turns that into a build failure. Opting the slot in but tagging *nothing* is
 * a misconfiguration, not a vacuous pass, so zero tagged snippets is a hard
 * error ({@link vacuousOptInError}).
 *
 * The pure machinery — no filesystem, no spawning:
 *
 *   - {@link extractSnippets} parses one doc's markdown into its ts/typescript
 *     fenced blocks, recording each block's start line and whether it is tagged;
 *   - {@link slugForDoc} / {@link snippetFileName} name the emitted scratch file
 *     for a block (`<slug>__<n>.ts`);
 *   - {@link planSnippets} folds a set of docs into the emission plan (the
 *     checked blocks to write, each mapped back to `<doc>:<line>`) plus the
 *     checked/skipped counts;
 *   - {@link generateSnippetTsconfig} builds the generated tsconfig (extends the
 *     repo's own, relaxes the three emit/style flags plus the composite-build
 *     fields a `tsc --build` project carries, embeds the caller's mode-specific
 *     `paths`).
 *
 * Execution, consuming the primitives above:
 *
 *   - {@link deriveSrcPaths} resolves **src mode**'s `paths` mapping: the repo's
 *     own tsconfig `paths` where one maps the package's name, else the
 *     `src/index.ts` convention beside them, else null (the caller fails,
 *     recommending `snippets-dist`);
 *   - {@link checkSnippets} discovers the doc set, plans it, derives the mode's
 *     `paths`, emits the scratch files + generated tsconfig under
 *     `.check/doc-snippets/`, and typechecks them via a spawned
 *     `<pm> exec tsc --noEmit -p`, returning a {@link CheckOutcome} whose
 *     failure `stderr` carries tsc's raw output plus the `snippet -> source
 *     map:` legend.
 */

import { existsSync } from 'node:fs';
import { mkdir, open, readdir, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

import { prepareScratch, scratchDir, SNIPPETS_DIR } from './artifacts/index.js';
import { writeFileAtomic } from './atomic.js';
import { assertWritablePath } from './contain.js';
import { errorMessage } from './errors.js';
import { isRecord, isStringArray, parseRecord } from './json.js';
import type { CheckOutcome } from './links.js';
import { builtInError } from './links.js';
import type { PackageManager } from './launch/index.js';
import { toolSpawn } from './launch/index.js';
import { readTextAsync } from './read.js';

/**
 * The opt-in marker: an HTML comment `<!-- snippet: check -->` that must sit on
 * the line immediately above a fence for its snippet to be typechecked.
 */
export const CHECK_MARKER_RE = /<!--\s*snippet:\s*check\s*-->/;

/** An opening fence — `ts` or `typescript` only, nothing else on the line. */
export const FENCE_OPEN_RE = /^```(ts|typescript)\s*$/;

/** A closing fence: three backticks alone on the line. */
export const FENCE_CLOSE_RE = /^```\s*$/;

/**
 * One `ts`/`typescript` fenced block extracted from a doc. `code` is the fence
 * body verbatim (no trailing newline — {@link checkSnippets} appends one on write); `startLine`
 * is the 1-based line of the opening fence; `checked` is true when a
 * {@link CHECK_MARKER_RE} marker sits on the immediately preceding line.
 */
export type Snippet = {
  code: string;
  startLine: number;
  checked: boolean;
};

/** A doc to plan over: its repo-relative path and full text. */
export type DocInput = {
  relPath: string;
  text: string;
};

/**
 * One checked snippet in the emission plan: the scratch file to write
 * (`<slug>__<n>.ts`), and the source doc + line it maps back to (the
 * `snippet -> source map:` legend rendered on failure).
 */
export type SnippetPlanEntry = {
  name: string;
  file: string;
  line: number;
  code: string;
};

/** The emission plan for a doc set: checked blocks to write, plus the counts. */
export type SnippetsPlan = {
  entries: SnippetPlanEntry[];
  checked: number;
  skipped: number;
};

/** The two modes `snippets` runs in: fast against `src`, or against built `dist/*.d.ts`. */
export type SnippetMode = 'src' | 'dist';

/** The generated tsconfig object (serialized to `.check/doc-snippets/tsconfig.json`). */
export type SnippetTsconfig = {
  extends: string;
  compilerOptions: {
    paths?: Record<string, string[]>;
    noEmit: true;
    verbatimModuleSyntax: false;
    isolatedModules: false;
    noPropertyAccessFromIndexSignature: false;
    rootDir: string;
    composite: false;
    declaration: false;
    declarationMap: false;
    incremental: false;
  };
  include: string[];
  exclude: string[];
};

/**
 * Select the doc files to check from a `docs/` directory listing: always
 * `README.md`, then every non-recursive `docs/*.md` entry, README first and the
 * `docs/` entries in the order given. Pure — the caller does the (non-recursive)
 * `readdir` and passes its entries; a plain entry list means a nested
 * `docs/sub/x.md` never appears (its listing entry `sub` fails `.md`) —
 * discovery is deliberately non-recursive.
 */
export function selectDocFiles(docsEntries: readonly string[]): string[] {
  const files = ['README.md'];
  for (const name of docsEntries) {
    if (name.endsWith('.md')) files.push(`docs/${name}`);
  }
  return files;
}

/**
 * Parse a doc's markdown into its `ts`/`typescript` fenced blocks. A block
 * is `checked` when a {@link CHECK_MARKER_RE} marker sits on the line immediately
 * above its opening fence — a marker anywhere else does not count. Untagged
 * blocks are still returned (the caller counts them as skipped).
 */
export function extractSnippets(text: string): Snippet[] {
  const lines = text.split('\n');
  const blocks: Snippet[] = [];
  let i = 0;
  while (i < lines.length) {
    if (FENCE_OPEN_RE.test(lines[i] ?? '')) {
      const startLine = i + 1;
      const checked = i > 0 && CHECK_MARKER_RE.test(lines[i - 1] ?? '');
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !FENCE_CLOSE_RE.test(lines[i] ?? '')) {
        body.push(lines[i] ?? '');
        i += 1;
      }
      blocks.push({ code: body.join('\n'), startLine, checked });
    }
    i += 1;
  }
  return blocks;
}

/**
 * The scratch-file slug for a doc's repo-relative path: every non-alphanumeric
 * run collapses to a single `_`, with leading/trailing `_` trimmed
 * (`README.md` → `README_md`, `docs/guide.md` → `docs_guide_md`). Two docs
 * can share one, as `docs/a-b.md` and `docs/a_b.md` do.
 */
export function slugForDoc(relPath: string): string {
  return relPath.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
}

/**
 * The scratch-file name for a block: `<slug>__<n>.ts`, where `n` is the block's
 * 1-based position among *all* ts/typescript fences in its doc (checked or not) —
 * so a skipped fence still advances the number.
 */
export function snippetFileName(relPath: string, blockIndex: number): string {
  return `${slugForDoc(relPath)}__${blockIndex}.ts`;
}

/**
 * Fold a set of docs into the emission plan: every checked block becomes a
 * {@link SnippetPlanEntry} (named, mapped back to `<doc>:<line>`), untagged
 * blocks bump `skipped`. The block index for naming counts all fences in a doc,
 * so a checked block keeps its position even after skipped ones. A name that a
 * doc with the same slug took already gets a `_` in front, which no slug starts
 * with. Pure — the caller reads the docs and writes the files.
 */
export function planSnippets(docs: readonly DocInput[]): SnippetsPlan {
  const entries: SnippetPlanEntry[] = [];
  const taken = new Set<string>();
  let checked = 0;
  let skipped = 0;
  for (const doc of docs) {
    extractSnippets(doc.text).forEach((block, index) => {
      if (!block.checked) {
        skipped += 1;
        return;
      }
      let name = snippetFileName(doc.relPath, index + 1);
      while (taken.has(name)) name = `_${name}`;
      taken.add(name);
      entries.push({
        name,
        file: doc.relPath,
        line: block.startLine,
        code: block.code,
      });
      checked += 1;
    });
  }
  return { entries, checked, skipped };
}

/**
 * The vacuous-opt-in guard: a plan with no checked snippets is a hard
 * error, not a vacuous green — opting the slot in obligates at least one tagged
 * fence. Returns the error message for {@link checkSnippets} to surface, or
 * null when the plan has something to check.
 */
export function vacuousOptInError(plan: SnippetsPlan): string | null {
  if (plan.checked > 0) return null;
  return 'no tagged snippets found — refusing to pass vacuously (add a `<!-- snippet: check -->` marker above a ts/typescript fence)';
}

/**
 * Build the generated tsconfig: extend the repo's own config so the
 * snippets inherit its strictness, then relax exactly the three flags that
 * false-positive on illustrative snippets (`verbatimModuleSyntax`,
 * `isolatedModules`, `noPropertyAccessFromIndexSignature`) while keeping the
 * type-correctness flags that catch real API drift. `include` names just the
 * snippets emitted by this run. `paths` is the caller's
 * mode-specific module resolution (src vs dist), and without it the repo's own
 * `paths` apply.
 *
 * A `tsc --build` project (composite, `rootDir`/`outDir` pinned to `src`/`dist`
 * for project-reference emit) fails TS6059 on any *source* file outside its
 * `rootDir` — and the generated snippets live under `.check/doc-snippets/`,
 * while src mode's `paths` mapping pulls in a real source file elsewhere in the
 * repo (dist mode's self-referenced `.d.ts` is exempt: a declaration file isn't
 * subject to the same check). `rootDir: '../..'` re-scopes to `cwd` — the
 * common ancestor of both — so either file satisfies it; `composite`/
 * `declaration`/`declarationMap`/`incremental` are turned off since this is a
 * one-shot typecheck, never a build. All four are no-ops on a plain
 * (non-composite) project's tsconfig, so the override is harmless there too.
 */
export function generateSnippetTsconfig(opts: {
  extendsPath: string;
  files: readonly string[];
  paths?: Record<string, string[]>;
  /** The way from the generated tsconfig's directory up to `cwd`: `../..` from `.check/doc-snippets/`. */
  up: string;
}): SnippetTsconfig {
  return {
    extends: opts.extendsPath,
    compilerOptions: {
      ...(opts.paths === undefined ? {} : { paths: opts.paths }),
      noEmit: true,
      verbatimModuleSyntax: false,
      isolatedModules: false,
      noPropertyAccessFromIndexSignature: false,
      rootDir: opts.up,
      composite: false,
      declaration: false,
      declarationMap: false,
      incremental: false,
    },
    include: opts.files.map((file) => `./${file}`),
    exclude: [],
  };
}

// ---------------------------------------------------------------------------
// Execution: doc discovery, tsconfig `paths` derivation, snippet +
// tsconfig emission, and compilation via a spawned `<pm> exec tsc`.
// ---------------------------------------------------------------------------

/** The compilation subprocess spawner — same signature as the orchestrator's `spawnCheck`. */
export type SnippetSpawn = (
  command: string,
  args: string[],
  cwd: string,
  timeoutSec?: number,
) => Promise<CheckOutcome>;

/** Mark the last line so the compiler still reports the same line numbers. */
const GENERATED = '\n// Generated by checkride snippets.\n';

/** A stale name might belong to a large unrelated file. Read just the last line. */
async function generatedSnippet(file: string): Promise<boolean> {
  const handle = await open(file, 'r');
  try {
    const { size } = await handle.stat();
    const tail = Buffer.alloc(Buffer.byteLength(GENERATED));
    if (size < tail.length) return false;
    await handle.read(tail, 0, tail.length, size - tail.length);
    return tail.toString() === GENERATED;
  } finally {
    await handle.close();
  }
}

/** An older file belongs to this check only when it bears both its name and its mark. */
async function clearOldSnippets(cwd: string, folder: string, keep: ReadonlySet<string>): Promise<void> {
  assertWritablePath(cwd, folder, 'directory');
  const dir = scratchDir(cwd, folder);
  const files = await readdir(dir, { withFileTypes: true });
  const stale = files.filter((file) => file.isFile() && /^[a-zA-Z0-9_]+__\d+\.ts$/.test(file.name) && !keep.has(file.name));
  await Promise.all(stale.map(async ({ name }) => {
    const file = join(dir, name);
    assertWritablePath(cwd, join(folder, name));
    if (await generatedSnippet(file)) {
      assertWritablePath(cwd, join(folder, name));
      await rm(file, { force: true });
    }
  }));
}

/** Validate the whole set before writing even one snippet. No run owns the directory's other files. */
async function emitSnippets(cwd: string, scratch: string, entries: readonly SnippetPlanEntry[], mapping: SnippetPaths): Promise<void> {
  const folder = join(scratch, SNIPPETS_DIR);
  const dir = scratchDir(cwd, folder);
  const files = entries.map((entry) => entry.name);
  for (const file of [...files, 'tsconfig.json']) assertWritablePath(cwd, join(folder, file));
  await mkdir(dir, { recursive: true });
  await clearOldSnippets(cwd, folder, new Set(files));
  await Promise.all(entries.map((entry) => {
    assertWritablePath(cwd, join(folder, entry.name));
    return writeFileAtomic(join(dir, entry.name), entry.code + GENERATED);
  }));
  const up = upFrom(scratch);
  const tsconfig = generateSnippetTsconfig({ extendsPath: `${up}/tsconfig.json`, up, files, ...mapping });
  assertWritablePath(cwd, join(folder, 'tsconfig.json'));
  await writeFileAtomic(join(dir, 'tsconfig.json'), `${JSON.stringify(tsconfig, null, 2)}\n`);
}

/** The way up to `cwd` from `<scratch>/doc-snippets/`, the generated tsconfig's directory. */
function upFrom(scratch: string): string {
  const depth = join(scratch, SNIPPETS_DIR).split(sep).filter((part) => part !== '' && part !== '.').length;
  return Array.from({ length: depth }, () => '..').join('/');
}

/**
 * Read the doc set: `README.md` plus non-recursive `docs/*.md`, skipping
 * any that don't exist — a repo with no `docs/` directory (or no `README.md`)
 * still runs on what it has; an empty result is caught by
 * {@link vacuousOptInError}.
 */
export async function discoverDocs(cwd: string): Promise<DocInput[]> {
  let docsEntries: string[] = [];
  try {
    docsEntries = await readdir(join(cwd, 'docs'));
  } catch {
    // No docs/ directory — README.md alone still gets checked.
  }
  const found = await Promise.all(selectDocFiles(docsEntries).map(async (relPath) => ({ relPath, text: await readTextAsync(join(cwd, relPath)) })));
  return found.filter((d): d is DocInput => d.text !== null);
}

/** The package name from `package.json`, or null on any read/parse failure or a missing `name`. */
async function readManifestName(cwd: string): Promise<string | null> {
  const name = parseRecord(await readTextAsync(join(cwd, 'package.json')))?.['name'];
  return typeof name === 'string' && name ? name : null;
}

/** `text` as strict JSON: a tsconfig may hold comments, and a comma after the last entry of a list or an object. */
function strictJson(text: string): string {
  const bare = text.replaceAll(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, '$1');
  return bare.replaceAll(/("(?:[^"\\]|\\.)*")|,(?=\s*[}\]])/g, '$1');
}

/**
 * The `compilerOptions.paths` of the repo's **own** `tsconfig.json` (not one
 * through its `extends` chain — self-referencing paths are expected directly on
 * the root file), each target as an absolute path, which means the same in the
 * generated tsconfig, whatever `baseUrl` it inherits.
 */
async function readOwnPaths(cwd: string): Promise<Record<string, string[]>> {
  const tsconfig = parseRecord(strictJson((await readTextAsync(join(cwd, 'tsconfig.json'))) ?? ''));
  const options = tsconfig?.['compilerOptions'];
  if (!isRecord(options) || !isRecord(options['paths'])) return {};
  const base = resolve(cwd, typeof options['baseUrl'] === 'string' ? options['baseUrl'] : '.');
  return Object.fromEntries(
    Object.entries(options['paths']).flatMap(([key, targets]) => (isStringArray(targets) ? [[key, targets.map((target) => resolve(base, target))]] : [])),
  );
}

/** Whether the `paths` key `key` maps the package `name`: by that name, or by a pattern that says part of it, which a bare `*` doesn't. */
function mapsName(key: string, name: string): boolean {
  const [head = '', tail] = key.split('*');
  if (tail === undefined) return key === name;
  return key !== '*' && name.length >= head.length + tail.length && name.startsWith(head) && name.endsWith(tail);
}

/** The `paths` a mode gives the generated tsconfig, or none, for the ones it inherits. */
type SnippetPaths = Pick<SnippetTsconfig['compilerOptions'], 'paths'>;

/**
 * Derive the `paths` mapping **src mode** needs so `import { x } from
 * '<pkg-name>'` resolves against source: none when the repo's own tsconfig maps
 * that name, since the generated one inherits its `paths`, else the
 * `src/index.ts` convention (`<pkg-name>` maps to `srcIndex`, that file's
 * absolute path) beside `ownPaths`, the aliases that source may use, when the
 * manifest names the package and that file exists. Where they don't, a repo
 * with `paths` of its own still inherits them, and one with none gets null —
 * the caller turns a null into a failing outcome that recommends
 * `snippets-dist` (whose dist-mode compilation needs no mapping at all: package
 * self-reference through `exports` resolves the built types).
 */
export function deriveSrcPaths(opts: { manifestName: string | null; ownPaths: Record<string, string[]>; srcIndex: string | null }): SnippetPaths | null {
  const { manifestName, ownPaths, srcIndex } = opts;
  const keys = Object.keys(ownPaths);
  if (manifestName === null || srcIndex === null || keys.some((key) => mapsName(key, manifestName))) return keys.length > 0 ? {} : null;
  return { paths: { ...ownPaths, [manifestName]: [srcIndex] } };
}

/** Compile the generated tsconfig with the package's own `tsc`, run as its package manager runs a tool. */
function runTsc(
  cwd: string,
  tsconfigRelPath: string,
  pm: PackageManager,
  spawn: SnippetSpawn,
  timeoutSec: number | undefined,
): Promise<CheckOutcome> {
  const { command, args } = toolSpawn('tsc', ['--noEmit', '-p', tsconfigRelPath], { cwd, repo: cwd, pm });
  return spawn(command, args, cwd, timeoutSec);
}

/**
 * Run the `snippets` check against `cwd` in `mode` (the `snippets` adapter
 * passes `'src'`, `snippets-dist` passes `'dist'`). Discovers the doc
 * set, plans the checked snippets ({@link vacuousOptInError} applies first —
 * zero tagged snippets is a hard error before anything is written), derives
 * the mode's `paths` mapping, emits the scratch files plus a generated
 * tsconfig under `.check/doc-snippets/`, and typechecks them through the
 * injected `spawn`. A compile failure's `stderr` carries tsc's raw output plus
 * the `snippet -> source map:` legend mapping each generated file back to
 * `<doc>:<line>`. When `.check/` can't be written the outcome is a skip, with
 * the scratch reason.
 */
export async function checkSnippets(opts: {
  cwd: string;
  mode: SnippetMode;
  pm: PackageManager;
  spawn: SnippetSpawn;
  timeoutSec?: number;
  /** The scratch directory, relative to `cwd`: the suite's own, `.check` for the default suite. */
  scratch: string;
}): Promise<CheckOutcome> {
  const { cwd, mode, pm, spawn, timeoutSec, scratch } = opts;

  const plan = planSnippets(await discoverDocs(cwd));
  const vacuous = vacuousOptInError(plan);
  if (vacuous) return builtInError('snippets', vacuous);

  // Dist mode maps nothing, and clears the repo's own `paths`.
  let mapping: SnippetPaths | null = { paths: {} };
  if (mode === 'src') {
    const [manifestName, ownPaths] = await Promise.all([readManifestName(cwd), readOwnPaths(cwd)]);
    const srcIndex = resolve(cwd, 'src', 'index.ts');
    mapping = deriveSrcPaths({ manifestName, ownPaths, srcIndex: existsSync(srcIndex) ? srcIndex : null });
  }
  if (mapping === null) {
    return builtInError(
      'snippets',
      "cannot map snippet imports to source: tsconfig.json has no self-referencing 'paths' and there is no " +
        "src/index.ts — add a 'paths' entry for the package name, or opt into the 'snippets-dist' adapter " +
        'instead (dist mode needs no mapping)',
    );
  }

  // Scratch stays under the repo whatever `--out` says, so a read-only
  // checkout skips the check rather than failing the run on a write.
  try {
    const unwritable = await prepareScratch(cwd, scratch);
    if (unwritable !== null) return { ok: true, exit_code: 0, stdout: '', stderr: '', skip: unwritable };
    await emitSnippets(cwd, scratch, plan.entries, mapping);
  } catch (error) {
    return builtInError('snippets', errorMessage(error));
  }

  const outcome = await runTsc(cwd, join(scratch, SNIPPETS_DIR, 'tsconfig.json'), pm, spawn, timeoutSec);
  if (outcome.exit_code === -1) return outcome;
  const status = { checked: plan.checked, skipped: plan.skipped, mode };

  if (outcome.ok) {
    return {
      ok: true,
      exit_code: 0,
      stdout: `${JSON.stringify({ ok: true, ...status }, null, 2)}\n`,
      stderr: `check-snippets: ${plan.checked} snippet(s) compile against ${mode} (${plan.skipped} skipped)\n`,
    };
  }

  const legend = plan.entries.map((e) => `  ${e.name}  <-  ${e.file}:${e.line}`).join('\n');
  const tscOutput = `${outcome.stdout}${outcome.stderr}`.trim();
  return {
    ok: false,
    exit_code: 1,
    stdout: `${JSON.stringify({ ok: false, ...status }, null, 2)}\n`,
    stderr: `check-snippets: snippet(s) failed to compile:\n\n${tscOutput}\n\nsnippet -> source map:\n${legend}\n`,
  };
}
