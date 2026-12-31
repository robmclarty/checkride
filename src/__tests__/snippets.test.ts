import { execFileSync, spawn as nodeSpawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import {
  CHECK_MARKER_RE,
  FENCE_CLOSE_RE,
  FENCE_OPEN_RE,
  checkSnippets,
  deriveSrcPaths,
  extractSnippets,
  generateSnippetTsconfig,
  planSnippets,
  selectDocFiles,
  slugForDoc,
  snippetFileName,
  vacuousOptInError,
} from '../snippets.js';
import type { DocInput, SnippetSpawn } from '../snippets.js';

/** Join fixture lines into one markdown document. */
function md(...lines: string[]): string {
  return lines.join('\n');
}

/** A doc whose one snippet, `code`, is tagged to be checked. */
function tagged(...code: string[]): string {
  return md('<!-- snippet: check -->', '```ts', ...code, '```', '');
}

describe('the marker/fence regexes match fascicle byte-for-byte (D11)', () => {
  test('exact patterns', () => {
    expect(CHECK_MARKER_RE.source).toBe('<!--\\s*snippet:\\s*check\\s*-->');
    expect(FENCE_OPEN_RE.source).toBe('^```(ts|typescript)\\s*$');
    expect(FENCE_CLOSE_RE.source).toBe('^```\\s*$');
  });
});

describe('selectDocFiles', () => {
  test('always includes README.md first, then each docs/*.md in listing order', () => {
    expect(selectDocFiles(['guide.md', 'api.md'])).toEqual(['README.md', 'docs/guide.md', 'docs/api.md']);
  });

  test('an empty docs/ listing still checks README.md', () => {
    expect(selectDocFiles([])).toEqual(['README.md']);
  });

  test('non-.md entries (and subdirectory names) are skipped — discovery is non-recursive', () => {
    expect(selectDocFiles(['guide.md', 'assets', 'notes.txt', 'sub'])).toEqual(['README.md', 'docs/guide.md']);
  });
});

describe('extractSnippets', () => {
  test('a marker on the immediately-preceding line marks the block checked', () => {
    const blocks = extractSnippets(md('<!-- snippet: check -->', '```ts', 'const a = 1;', '```'));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toEqual({ code: 'const a = 1;', startLine: 2, checked: true });
  });

  test('tag-on-previous-line ONLY — a blank line between marker and fence does not count', () => {
    const blocks = extractSnippets(md('<!-- snippet: check -->', '', '```ts', 'const a = 1;', '```'));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.checked).toBe(false);
  });

  test('a marker two lines above (prose in between) does not count', () => {
    const blocks = extractSnippets(md('<!-- snippet: check -->', 'Some prose.', '```ts', 'const a = 1;', '```'));
    expect(blocks[0]?.checked).toBe(false);
  });

  test('a fence on the very first line cannot be tagged (no preceding line)', () => {
    const blocks = extractSnippets(md('```ts', 'const a = 1;', '```'));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.checked).toBe(false);
  });

  test('only ts/typescript fences are extracted — a js fence is ignored even when tagged', () => {
    const blocks = extractSnippets(md('<!-- snippet: check -->', '```js', 'const a = 1;', '```'));
    expect(blocks).toEqual([]);
  });

  test('`typescript` is accepted alongside `ts`', () => {
    const blocks = extractSnippets(md('<!-- snippet: check -->', '```typescript', 'const a = 1;', '```'));
    expect(blocks).toHaveLength(1);
    expect(blocks[0]?.checked).toBe(true);
  });

  test('a `tsx` fence is not a ts fence (the language must be exactly ts/typescript)', () => {
    expect(extractSnippets(md('```tsx', 'const a = 1;', '```'))).toEqual([]);
  });

  test('startLine is the 1-based line of the opening fence, and the body is verbatim (no trailing newline)', () => {
    const blocks = extractSnippets(
      md('# Title', '', '<!-- snippet: check -->', '```ts', 'const a: number = 1;', 'const b = a + 1;', '```'),
    );
    expect(blocks[0]?.startLine).toBe(4);
    expect(blocks[0]?.code).toBe('const a: number = 1;\nconst b = a + 1;');
  });

  test('multiple fences in one doc are all returned, tagged independently', () => {
    const blocks = extractSnippets(
      md('```ts', 'skipped', '```', '', '<!-- snippet: check -->', '```ts', 'checked', '```'),
    );
    expect(blocks.map((b) => b.checked)).toEqual([false, true]);
  });
});

describe('slugForDoc / snippetFileName', () => {
  test('collapses every non-alphanumeric run to `_` and trims the ends (fascicle algorithm)', () => {
    expect(slugForDoc('README.md')).toBe('README_md');
    expect(slugForDoc('docs/guide.md')).toBe('docs_guide_md');
    expect(slugForDoc('docs/contract.md')).toBe('docs_contract_md');
  });

  test('distinct docs in the discovered namespace get distinct slugs (no emitted-file collision)', () => {
    const docs = ['README.md', 'docs/guide.md', 'docs/api.md', 'docs/contract.md', 'docs/reliability.md'];
    const slugs = docs.map(slugForDoc);
    expect(new Set(slugs).size).toBe(docs.length);
  });

  test('snippetFileName composes the slug with the 1-based block index', () => {
    expect(snippetFileName('docs/guide.md', 3)).toBe('docs_guide_md__3.ts');
    expect(snippetFileName('README.md', 1)).toBe('README_md__1.ts');
  });
});

describe('planSnippets', () => {
  test('checked blocks become plan entries mapped back to <doc>:<line>; untagged ones only bump skipped', () => {
    const docs: DocInput[] = [
      {
        relPath: 'README.md',
        text: md('<!-- snippet: check -->', '```ts', 'export const x = 1;', '```', '', '```ts', 'partial', '```'),
      },
    ];
    const plan = planSnippets(docs);
    expect(plan.checked).toBe(1);
    expect(plan.skipped).toBe(1);
    expect(plan.entries).toEqual([
      { name: 'README_md__1.ts', file: 'README.md', line: 2, code: 'export const x = 1;' },
    ]);
  });

  test('a skipped fence still advances the block number — the tagged block after it is __2.ts', () => {
    const docs: DocInput[] = [
      { relPath: 'README.md', text: md('```ts', 'skipped', '```', '', '<!-- snippet: check -->', '```ts', 'checked', '```') },
    ];
    const plan = planSnippets(docs);
    expect(plan.entries).toHaveLength(1);
    expect(plan.entries[0]?.name).toBe('README_md__2.ts');
    expect(plan.entries[0]?.line).toBe(6);
  });

  test('entries preserve doc order then block order across multiple docs', () => {
    const docs: DocInput[] = [
      { relPath: 'README.md', text: md('<!-- snippet: check -->', '```ts', 'a', '```') },
      { relPath: 'docs/guide.md', text: md('<!-- snippet: check -->', '```ts', 'b', '```') },
    ];
    const plan = planSnippets(docs);
    expect(plan.entries.map((e) => e.name)).toEqual(['README_md__1.ts', 'docs_guide_md__1.ts']);
    expect(plan.checked).toBe(2);
    expect(plan.skipped).toBe(0);
  });

  test('two docs whose names differ only in what a slug drops each keep their own file', () => {
    const paths = ['docs/a-b.md', 'docs/a_b.md', 'docs/a b.md', 'docs/指南.md', 'docs/教程.md'];
    const { entries, checked } = planSnippets(paths.map((relPath) => ({ relPath, text: tagged(relPath) })));
    expect(checked).toBe(5);
    expect(entries.map((e) => e.name)).toEqual(['docs_a_b_md__1.ts', '_docs_a_b_md__1.ts', '__docs_a_b_md__1.ts', 'docs_md__1.ts', '_docs_md__1.ts']);
    expect(entries.map((e) => [e.file, e.code])).toEqual(paths.map((path) => [path, path]));
  });

  test('an empty doc set is an empty plan', () => {
    expect(planSnippets([])).toEqual({ entries: [], checked: 0, skipped: 0 });
  });
});

describe('vacuousOptInError (D11 — zero tagged snippets is a hard error)', () => {
  test('a plan with no checked snippets returns the hard-error message', () => {
    const plan = planSnippets([{ relPath: 'README.md', text: md('```ts', 'partial', '```') }]);
    expect(plan.checked).toBe(0);
    expect(vacuousOptInError(plan)).toContain('refusing to pass vacuously');
  });

  test('a plan with at least one checked snippet passes the guard (null)', () => {
    const plan = planSnippets([{ relPath: 'README.md', text: md('<!-- snippet: check -->', '```ts', 'ok', '```') }]);
    expect(vacuousOptInError(plan)).toBeNull();
  });
});

describe('generateSnippetTsconfig', () => {
  test('extends the repo config, relaxes the style flags plus the composite-build fields, and embeds the given paths', () => {
    const paths = { pkg: ['../../src/index.ts'] };
    expect(generateSnippetTsconfig({ extendsPath: '../../tsconfig.json', paths, up: '../..', files: ['a.ts'] })).toEqual({
      extends: '../../tsconfig.json',
      compilerOptions: {
        paths,
        noEmit: true,
        verbatimModuleSyntax: false,
        isolatedModules: false,
        noPropertyAccessFromIndexSignature: false,
        rootDir: '../..',
        composite: false,
        declaration: false,
        declarationMap: false,
        incremental: false,
      },
      include: ['./a.ts'],
      exclude: [],
    });
  });

  test('without paths it names none, so the ones the repo wrote are inherited', () => {
    expect(generateSnippetTsconfig({ extendsPath: '../../tsconfig.json', up: '../..', files: ['a.ts'] }).compilerOptions).not.toHaveProperty('paths');
  });

  test('clears the parent exclude and includes only this run’s snippets', () => {
    const cfg = generateSnippetTsconfig({ extendsPath: '../../tsconfig.json', paths: {}, up: '../..', files: ['a.ts', 'b.ts'] });
    expect(cfg.include).toEqual(['./a.ts', './b.ts']);
    expect(cfg.exclude).toEqual([]);
  });
});

describe('deriveSrcPaths (Q1 — src-mode path mapping)', () => {
  const srcIndex = '/repo/src/index.ts';

  test.each([
    ['@acme/core', '@acme/core'],
    ['@acme/*', '@acme/core'],
    ['@*/core', '@acme/core'],
  ])('leaves the repo tsconfig’s own paths to be inherited when %s maps the package', (key, manifestName) => {
    expect(deriveSrcPaths({ manifestName, ownPaths: { [key]: ['/repo/lib/*'] }, srcIndex })).toEqual({});
  });

  test.each(['@/*', '*', '@acme/core/*', '@acme/core-utils', '@acme/c*core'])('maps the package beside an own %s, which says nothing of it', (key) => {
    expect(deriveSrcPaths({ manifestName: '@acme/core', ownPaths: { [key]: ['/repo/lib/*'] }, srcIndex })).toEqual({
      paths: { [key]: ['/repo/lib/*'], '@acme/core': [srcIndex] },
    });
  });

  test('leaves the repo’s own paths to be inherited when there is no package name or no src/index.ts to map', () => {
    const ownPaths = { '@acme/a': ['/repo/packages/a/src/index.ts'] };
    expect(deriveSrcPaths({ manifestName: null, ownPaths, srcIndex })).toEqual({});
    expect(deriveSrcPaths({ manifestName: 'acme', ownPaths, srcIndex: null })).toEqual({});
  });

  test('falls back to the src/index.ts convention when tsconfig has no paths', () => {
    expect(deriveSrcPaths({ manifestName: 'checkride', ownPaths: {}, srcIndex })).toEqual({ paths: { checkride: [srcIndex] } });
  });

  test('returns null (recommend snippets-dist) when there is no manifest name', () => {
    expect(deriveSrcPaths({ manifestName: null, ownPaths: {}, srcIndex })).toBeNull();
  });

  test('returns null when there is no src/index.ts and no tsconfig paths', () => {
    expect(deriveSrcPaths({ manifestName: 'checkride', ownPaths: {}, srcIndex: null })).toBeNull();
  });
});

const passingSpawn: SnippetSpawn = () => Promise.resolve({ ok: true, exit_code: 0, stdout: '', stderr: '' });

/** A real spawner, mirroring the orchestrator's `spawnCheck` capture. */
const realSpawn: SnippetSpawn = (command, args, cwd) =>
  new Promise((resolve) => {
    const proc = nodeSpawn(command, args, { cwd, env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' } });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    proc.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    proc.on('error', (err) => resolve({ ok: false, exit_code: -1, stdout, stderr: err.message }));
    proc.on('close', (code) => resolve({ ok: code === 0, exit_code: code ?? -1, stdout, stderr }));
  });

describe('checkSnippets (fixture repo, real subprocess)', () => {
  // Nested under this repo's own `.check/` (gitignored) rather than the OS
  // tmpdir: `pnpm exec tsc` requires a package.json to resolve at all, and
  // resolves the `tsc` binary by walking up from `cwd` through ancestor
  // `node_modules/.bin` — nesting here lets it find this repo's own pinned
  // typescript install instead of hitting the network.
  let dir: string;
  beforeEach(async () => {
    await mkdir(join(process.cwd(), '.check'), { recursive: true });
    dir = await mkdtemp(join(process.cwd(), '.check', 'checkride-snippets-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const TSCONFIG = {
    compilerOptions: {
      target: 'ES2022',
      module: 'NodeNext',
      moduleResolution: 'NodeNext',
      strict: true,
      types: [],
    },
  };

  test('a passing snippet typechecks against source (src mode, src/index.ts convention)', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fixture-pkg', version: '1.0.0' }));
    await writeFile(join(dir, 'tsconfig.json'), JSON.stringify(TSCONFIG));
    await mkdir(join(dir, 'src'), { recursive: true });
    await writeFile(join(dir, 'src', 'index.ts'), 'export const answer = 42;\n');
    await writeFile(
      join(dir, 'README.md'),
      [
        '# fixture-pkg',
        '',
        '<!-- snippet: check -->',
        '```ts',
        "import { answer } from 'fixture-pkg';",
        'const x: number = answer;',
        'console.log(x);',
        '```',
        '',
      ].join('\n'),
    );

    const outcome = await checkSnippets({ cwd: dir, mode: 'src', pm: 'pnpm', spawn: realSpawn, scratch: '.check' });

    expect(outcome.ok).toBe(true);
    expect(outcome.exit_code).toBe(0);
    const parsed = JSON.parse(outcome.stdout) as { ok: boolean; checked: number; skipped: number; mode: string };
    expect(parsed).toEqual({ ok: true, checked: 1, skipped: 0, mode: 'src' });
  }, 15000);

  test('a passing snippet typechecks against the built .d.ts (dist mode, package self-reference)', async () => {
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({
        name: 'fixture-pkg',
        version: '1.0.0',
        type: 'module',
        exports: { '.': { types: './dist/index.d.ts', default: './dist/index.js' } },
      }),
    );
    await writeFile(join(dir, 'tsconfig.json'), JSON.stringify(TSCONFIG));
    await mkdir(join(dir, 'dist'), { recursive: true });
    await writeFile(join(dir, 'dist', 'index.js'), 'export const answer = 42;\n');
    await writeFile(join(dir, 'dist', 'index.d.ts'), 'export declare const answer: number;\n');
    await writeFile(
      join(dir, 'README.md'),
      [
        '<!-- snippet: check -->',
        '```ts',
        "import { answer } from 'fixture-pkg';",
        'const x: number = answer;',
        '```',
        '',
      ].join('\n'),
    );

    const outcome = await checkSnippets({ cwd: dir, mode: 'dist', pm: 'pnpm', spawn: realSpawn, scratch: '.check' });

    expect(outcome.ok).toBe(true);
    const parsed = JSON.parse(outcome.stdout) as { ok: boolean; mode: string };
    expect(parsed).toEqual({ ok: true, checked: 1, skipped: 0, mode: 'dist' });
  }, 15000);

  test('a failing snippet reports tsc output plus a legend mapping back to <doc>:<line>', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fixture-pkg', version: '1.0.0' }));
    await writeFile(join(dir, 'tsconfig.json'), JSON.stringify(TSCONFIG));
    await mkdir(join(dir, 'src'), { recursive: true });
    await writeFile(join(dir, 'src', 'index.ts'), 'export const answer = 42;\n');
    await writeFile(
      join(dir, 'README.md'),
      [
        '# fixture-pkg',
        '',
        '<!-- snippet: check -->',
        '```ts',
        "const broken: number = 'not a number';",
        '```',
        '',
      ].join('\n'),
    );

    const outcome = await checkSnippets({ cwd: dir, mode: 'src', pm: 'pnpm', spawn: realSpawn, scratch: '.check' });

    expect(outcome.ok).toBe(false);
    expect(outcome.exit_code).toBe(1);
    expect(outcome.stderr).toContain('snippet(s) failed to compile');
    expect(outcome.stderr).toContain('README_md__1.ts');
    expect(outcome.stderr).toContain('snippet -> source map:');
    expect(outcome.stderr).toContain('README_md__1.ts  <-  README.md:4');
  }, 15000);

  test.skipIf(process.getuid?.() === 0)('skips with the scratch reason when .check/ is read-only, and never spawns tsc (F29)', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fixture-pkg', version: '1.0.0' }));
    await writeFile(join(dir, 'README.md'), ['<!-- snippet: check -->', '```ts', 'const x = 1;', '```', ''].join('\n'));
    await mkdir(join(dir, '.check'), { mode: 0o555 });
    let spawned = false;
    const spy: SnippetSpawn = (...args) => {
      spawned = true;
      return realSpawn(...args);
    };
    try {
      const outcome = await checkSnippets({ cwd: dir, mode: 'dist', pm: 'pnpm', spawn: spy, scratch: '.check' });
      expect(spawned).toBe(false);
      expect(outcome.skip).toBe('needs a writable ./.check for scratch files');
    } finally {
      await chmod(join(dir, '.check'), 0o755);
    }
  });

  test.each(['doc-snippets', 'doc-snippets/README_md__1.ts', 'doc-snippets/tsconfig.json'])('a symlink at %s fails before the compiler runs', async (linked) => {
    await writeFile(join(dir, 'README.md'), tagged('const x = 1;'));
    const kept = join(dir, 'kept');
    await mkdir(kept);
    await writeFile(join(kept, 'file'), 'kept');
    const path = join(dir, '.check', linked);
    await mkdir(join(path, '..'), { recursive: true });
    await symlink(linked === 'doc-snippets' ? kept : join(kept, 'file'), path);
    const spawn: SnippetSpawn = () => { throw new Error(`unexpected tsc at ${linked}`); };
    const result = await checkSnippets({ cwd: dir, mode: 'dist', pm: 'pnpm', spawn, scratch: '.check' });
    expect(result).toMatchObject({ ok: false, stderr: expect.stringContaining('symlink') });
    expect(await readFile(join(kept, 'file'), 'utf8')).toBe('kept');
    expect(existsSync(join(kept, 'tsconfig.json'))).toBe(false);
  });

  test('only stale generated snippets are removed, including after a document loses its second example', async () => {
    const out = join(dir, '.check', 'doc-snippets');
    const first = tagged('const x = 1;');
    await writeFile(join(dir, 'README.md'), first + tagged('const y = 2;'));
    const options = { cwd: dir, mode: 'dist', pm: 'pnpm', spawn: passingSpawn, scratch: '.check' } as const;
    expect((await checkSnippets(options)).ok).toBe(true);
    expect(existsSync(join(out, 'README_md__2.ts'))).toBe(true);
    await writeFile(join(out, 'docs_older_md__1.ts'), 'mine');
    await writeFile(join(dir, 'README.md'), first);
    expect((await checkSnippets(options)).ok).toBe(true);
    expect(existsSync(join(out, 'README_md__2.ts'))).toBe(false);
    expect(await readFile(join(out, 'docs_older_md__1.ts'), 'utf8')).toBe('mine');
  });

  test.each(['tsconfig.json', 'README_md__1.ts'])('a linked scratch directory keeps a tracked %s', async (name) => {
    await writeFile(join(dir, 'README.md'), tagged('const x = 1;'));
    await mkdir(join(dir, 'reports/doc-snippets'), { recursive: true });
    await symlink('reports', join(dir, '.check'));
    const file = `reports/doc-snippets/${name}`;
    await writeFile(join(dir, file), 'mine');
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['add', file], { cwd: dir });
    const spawn: SnippetSpawn = () => { throw new Error(`unexpected tsc with tracked ${name}`); };
    const result = await checkSnippets({ cwd: dir, mode: 'dist', pm: 'pnpm', spawn, scratch: '.check' });
    expect(result).toMatchObject({ ok: false, stderr: expect.stringContaining(`git tracks ${file}`) });
    expect(await readFile(join(dir, file), 'utf8')).toBe('mine');
  });

  test('a tracked stale snippet stays in a linked directory even if it bears the check’s mark', async () => {
    await mkdir(join(dir, 'reports'));
    await symlink('reports', join(dir, '.check'));
    execFileSync('git', ['init', '-q'], { cwd: dir });
    const first = tagged('const x = 1;');
    await writeFile(join(dir, 'README.md'), first + tagged('const y = 2;'));
    const options = { cwd: dir, mode: 'dist', pm: 'pnpm', spawn: passingSpawn, scratch: '.check' } as const;
    expect((await checkSnippets(options)).ok).toBe(true);
    const file = 'reports/doc-snippets/README_md__2.ts';
    execFileSync('git', ['add', file], { cwd: dir });
    await writeFile(join(dir, 'README.md'), first);
    expect((await checkSnippets(options)).ok).toBe(true);
    expect(await readFile(join(dir, file), 'utf8')).toContain('const y = 2;');
  });

  test('a named suite’s scratch is its own: the snippets compile from there, and the default suite’s files stay', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fixture-pkg', version: '1.0.0' }));
    await writeFile(join(dir, 'tsconfig.json'), JSON.stringify(TSCONFIG));
    await mkdir(join(dir, 'src'), { recursive: true });
    await writeFile(join(dir, 'src', 'index.ts'), 'export const answer = 42;\n');
    await writeFile(
      join(dir, 'README.md'),
      ['<!-- snippet: check -->', '```ts', "import { answer } from 'fixture-pkg';", 'const x: number = answer;', 'console.log(x);', '```', ''].join('\n'),
    );
    // An unrelated file must survive and never enter the compilation.
    await mkdir(join(dir, '.check', 'doc-snippets'), { recursive: true });
    await writeFile(join(dir, '.check', 'doc-snippets', 'theirs.ts'), 'const bad: number = false;\n');

    const spawned: string[][] = [];
    const spy: SnippetSpawn = (command, args, ...rest) => { spawned.push(args); return realSpawn(command, args, ...rest); };
    const outcome = await checkSnippets({ cwd: dir, mode: 'src', pm: 'pnpm', spawn: spy, scratch: '.check/suites/evals' });

    expect(outcome.stderr).toContain('1 snippet(s) compile against src');
    expect(outcome.ok).toBe(true);
    const own = join(dir, '.check', 'suites', 'evals', 'doc-snippets');
    expect(spawned[0]?.at(-1)).toBe(join('.check', 'suites', 'evals', 'doc-snippets', 'tsconfig.json'));
    const tsconfig = JSON.parse(await readFile(join(own, 'tsconfig.json'), 'utf8')) as { extends: string; compilerOptions: { rootDir: string; paths: Record<string, string[]> } };
    expect(tsconfig.extends).toBe('../../../../tsconfig.json');
    expect(tsconfig.compilerOptions.rootDir).toBe('../../../..');
    expect(tsconfig.compilerOptions.paths).toEqual({ 'fixture-pkg': [join(dir, 'src', 'index.ts')] });
    expect(existsSync(join(dir, '.check', 'doc-snippets', 'theirs.ts'))).toBe(true);

    // And the other way round: a default run touches only its own files.
    const whole = await checkSnippets({ cwd: dir, mode: 'src', pm: 'pnpm', spawn: realSpawn, scratch: '.check' });
    expect(whole.ok).toBe(true);
    expect(await readFile(join(dir, '.check', 'doc-snippets', 'theirs.ts'), 'utf8')).toBe('const bad: number = false;\n');
    expect(existsSync(join(own, 'tsconfig.json'))).toBe(true);
    const theirs = JSON.parse(await readFile(join(dir, '.check', 'doc-snippets', 'tsconfig.json'), 'utf8')) as { extends: string };
    expect(theirs.extends).toBe('../../tsconfig.json');
  }, 30000);

  test('zero tagged snippets is a hard error and never spawns tsc', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fixture-pkg', version: '1.0.0' }));
    await writeFile(join(dir, 'README.md'), ['# fixture-pkg', '', '```ts', 'untagged', '```', ''].join('\n'));

    let spawned = false;
    const spy: SnippetSpawn = (...args) => {
      spawned = true;
      return realSpawn(...args);
    };
    const outcome = await checkSnippets({ cwd: dir, mode: 'src', pm: 'pnpm', spawn: spy, scratch: '.check' });

    expect(spawned).toBe(false);
    expect(outcome.ok).toBe(false);
    expect(outcome.stderr).toContain('refusing to pass vacuously');
  });

  test.each([
    ['a comment', '{\n  // our own source, by name\n  "compilerOptions": { /* one entry */ "paths": { "fixture-pkg": ["./src/lib.ts"] } }\n}'],
    ['a trailing comma', '{ "compilerOptions": { "paths": { "fixture-pkg": ["./src/lib.ts",], }, }, // the end\n}'],
    ['a glob that reads as a comment', '{ "include": ["src/**/*.ts", "a//b", ",]"], "compilerOptions": { "paths": { "fixture-pkg": ["./src/lib.ts"] } } }'],
  ])('src mode reads the paths of a tsconfig that holds %s', async (_, tsconfig) => {
    await writeFile(join(dir, 'tsconfig.json'), tsconfig);
    await writeFile(join(dir, 'README.md'), ['<!-- snippet: check -->', '```ts', 'const x = 1;', '```', ''].join('\n'));
    const outcome = await checkSnippets({ cwd: dir, mode: 'src', pm: 'pnpm', spawn: passingSpawn, scratch: '.check' });
    // With no package name and no src/index.ts, a tsconfig whose paths went unread would fail here.
    expect(outcome.ok).toBe(true);
  });

  test('src mode resolves the repo’s own paths from the tsconfig that holds them, and dist mode clears them', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fixture-pkg', version: '1.0.0' }));
    await writeFile(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { ...TSCONFIG.compilerOptions, paths: { 'fixture-pkg': ['./lib/entry.ts'] } } }));
    await mkdir(join(dir, 'lib'));
    await writeFile(join(dir, 'lib', 'entry.ts'), 'export const answer = 42;\n');
    const checked = async (mode: 'src' | 'dist', type: string): Promise<{ ok: boolean; stderr: string }> => {
      await writeFile(join(dir, 'README.md'), tagged("import { answer } from 'fixture-pkg';", `export const x: ${type} = answer;`));
      return checkSnippets({ cwd: dir, mode, pm: 'pnpm', spawn: realSpawn, scratch: '.check' });
    };
    expect((await checked('src', 'number')).ok).toBe(true);
    expect((await checked('src', 'string')).stderr).toContain('TS2322');
    expect((await checked('dist', 'number')).stderr).toContain('TS2307');
  }, 30000);

  test('src mode checks the package’s own source where the tsconfig maps only aliases, which that source uses', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fixture-pkg', version: '1.0.0' }));
    await writeFile(join(dir, 'tsconfig.json'), `{\n  // compiler\n  "compilerOptions": ${JSON.stringify({ ...TSCONFIG.compilerOptions, paths: { '@/*': ['./src/*'] } })}\n}\n`);
    await mkdir(join(dir, 'src'));
    await writeFile(join(dir, 'src', 'answer.ts'), 'export const answer = 42;\n');
    await writeFile(join(dir, 'src', 'index.ts'), "export { answer } from '@/answer.js';\n");
    const checked = async (type: string): Promise<{ ok: boolean; stderr: string }> => {
      await writeFile(join(dir, 'README.md'), tagged("import { answer } from 'fixture-pkg';", `export const x: ${type} = answer;`));
      return checkSnippets({ cwd: dir, mode: 'src', pm: 'pnpm', spawn: realSpawn, scratch: '.check' });
    };
    expect(await checked('number')).toMatchObject({ ok: true });
    expect((await checked('string')).stderr).toContain('TS2322');
  }, 30000);

  test('a compile that never finished reports why, as any check does', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fixture-pkg', version: '1.0.0' }));
    await writeFile(join(dir, 'README.md'), tagged('const x = 1;'));
    const timedOut = { ok: false, exit_code: -1, stdout: '', stderr: 'timed out after 5s\n' };
    expect(await checkSnippets({ cwd: dir, mode: 'dist', pm: 'pnpm', spawn: () => Promise.resolve(timedOut), scratch: '.check' })).toEqual(timedOut);
  });

  test('src mode with no tsconfig paths and no src/index.ts fails with a snippets-dist recommendation, never spawning', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'fixture-pkg', version: '1.0.0' }));
    await writeFile(
      join(dir, 'README.md'),
      ['<!-- snippet: check -->', '```ts', 'const x = 1;', '```', ''].join('\n'),
    );

    let spawned = false;
    const spy: SnippetSpawn = (...args) => {
      spawned = true;
      return realSpawn(...args);
    };
    const outcome = await checkSnippets({ cwd: dir, mode: 'src', pm: 'pnpm', spawn: spy, scratch: '.check' });

    expect(spawned).toBe(false);
    expect(outcome.ok).toBe(false);
    expect(outcome.stderr).toContain('snippets-dist');
  });
});
