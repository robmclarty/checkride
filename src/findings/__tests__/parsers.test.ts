/**
 * The parser registry and what each parser returns beside its keys: the
 * stream it declares (D49), every finding it read with whether that finding
 * gates, its 1-based position, and the fields a reader sees. The keys
 * themselves are held by the golden in
 * `src/__tests__/baseline-fingerprint.test.ts` (F46).
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from 'vitest';

import type { KeyedFinding } from '../index.js';
import { contextOf, currentKey, parseFallowReport, parserFor, streamText } from '../index.js';
import { findingKey } from '../key.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '__tests__', 'fixtures');
const read = (name: string): string => readFileSync(join(FIXTURES, name), 'utf8');

/** `adapter`'s findings over `raw`, failing loudly when it has no parser or can't trust the output. */
function parse(adapter: string, raw: string, argv?: readonly string[], root?: string): readonly KeyedFinding[] {
  const findings = parserFor(adapter)?.parse(raw, { argv, root, repoRoot: undefined });
  if (!findings) throw new Error(`${adapter} returned no findings`);
  return findings;
}

/** A fallow dead-code report of `total` issues, holding `arrays` and whatever `rest` adds. */
function deadCode(total: number, arrays: Record<string, unknown[]>, rest: Record<string, unknown> = {}): string {
  return JSON.stringify({ schema_version: 12, kind: 'dead-code', summary: { total_issues: total }, ...arrays, ...rest });
}

/** Whether a warning gates for an oxlint that found `count` of them under `argv` from `root`, in a repo holding `files`. */
function warningGates(files: Record<string, string>, argv: readonly string[] = ['oxlint', '--format=json'], root?: string, count = 1): boolean | undefined {
  const warning = { filename: 'a.ts', code: 'eslint(no-debugger)', message: 'm', severity: 'warning' };
  const report = JSON.stringify({ diagnostics: Array.from({ length: count }, () => warning) });
  return parserFor('oxlint')?.parse(report, { argv, root, read: (path) => files[posix.join(root ?? '', path)] ?? null })?.[0]?.gates;
}

/** A fallow health report's keys, in report order, or `false` when it can't be read. */
function healthKeys(fixture: string, root?: string): string[] | false {
  const report = parseFallowReport(read(fixture), { root });
  return report.ok && report.findings.map((f) => f.key);
}

describe('parserFor', () => {
  test.each([
    ['oxlint', 'artifact'],
    ['ast-grep', 'artifact'],
    ['vale', 'artifact'],
    ['fallow', 'artifact'],
    ['cspell', 'stdout'],
    ['eslint', 'artifact'],
    ['biome', 'artifact'],
  ])('%s declares the %s stream', (adapter, stream) => {
    expect(parserFor(adapter)?.stream).toBe(stream);
  });

  test('an adapter with no parser, or a name only an object prototype carries, has none', () => {
    for (const adapter of ['vitest', 'knip', 'biome-format', 'constructor', 'toString', '__proto__']) {
      expect(parserFor(adapter), adapter).toBeUndefined();
    }
  });
});

describe('streamText', () => {
  const output = { stdout: 'out', stderr: 'err' };

  test('a stderr parser is handed stderr', () => {
    expect(streamText(output, 'stderr')).toBe('err');
  });

  test('a stdout or artifact parser is handed stdout, which holds the artifact', () => {
    expect(streamText(output, 'stdout')).toBe('out');
    expect(streamText(output, 'artifact')).toBe('out');
  });
});

describe('parsers return every finding, and say which gate', () => {
  const OXLINT_ARGV = ['oxlint', '--format=json'];

  test('oxlint returns its warnings beside its errors, marked as not gating', () => {
    const findings = parse('oxlint', read('baseline-oxlint.json'), OXLINT_ARGV);
    expect(findings).toHaveLength(4);
    expect(findings.filter((f) => f.gates).map((f) => f.rule)).toEqual(['typescript(no-unused-vars)']);
    expect(findings.find((f) => f.gates)).toEqual({
      file: 'src/config.ts',
      line: 12,
      column: 9,
      rule: 'typescript(no-unused-vars)',
      message: 'Variable is assigned a value but never used.',
      severity: 'error',
      gates: true,
      key: 'src/config.ts:typescript(no-unused-vars):Variable is assigned a value but never used.',
    });
  });

  test('oxlint under --deny-warnings, or with no argv, marks every finding as gating', () => {
    expect(parse('oxlint', read('baseline-oxlint.json'), [...OXLINT_ARGV, '--deny-warnings']).every((f) => f.gates)).toBe(true);
    expect(parse('oxlint', read('baseline-oxlint.json')).every((f) => f.gates)).toBe(true);
  });

  test('a package script named after oxlint hides its flags, as any wrapper does', () => {
    for (const argv of [['pnpm', 'run', '--silent', 'oxlint'], ['npm', 'run', 'oxlint'], ['yarn', 'run', 'oxlint']]) {
      expect(parse('oxlint', read('baseline-oxlint.json'), argv).every((f) => f.gates), argv.join(' ')).toBe(true);
    }
    expect(parse('oxlint', read('baseline-oxlint.json'), ['pnpm', 'exec', ...OXLINT_ARGV]).filter((f) => f.gates)).toHaveLength(1);
  });

  test.each([
    ['.oxlintrc.json', '{"options":{"denyWarnings":true}}', true],
    ['.oxlintrc.jsonc', '{\n  // none allowed\n  "options": { "maxWarnings": 0 },\n}', true],
    ['oxlint.config.ts', "export default defineConfig({ options: { denyWarnings: process.env.CI === 'true' } });", true],
    ['.oxlintrc.json', '{"options":{"denyWarnings": false}}', false],
    ['.oxlintrc.json', '{"rules":{"no-debugger":"warn"}}', false],
    ['.oxlintrc.json', '{\n  // "options": { "denyWarnings": true },\n  /* "maxWarnings": 0 */\n}', false],
    ['.oxlintrc.json', '{"ignorePatterns":["dist/**"],"options":{"denyWarnings":true},"overrides":[{"files":["a/*/b"]}]}', true],
    // Within the limit, no warning can have failed the run.
    ['.oxlintrc.json', '{"options":{"maxWarnings":50}}', false],
    ['oxlint.config.ts', 'export default defineConfig({ options: { maxWarnings: limit } });', true],
    ['oxlint.config.js', 'export default { options: { denyWarnings: true } };', false],
  ])('a warning gates where %s holds %j: %s', (file, text, gates) => {
    expect(warningGates({ [file]: text })).toBe(gates);
  });

  test('every warning gates once there are more than the config allows, by the lowest limit in the ones it extends', () => {
    const files = { '.oxlintrc.json': '{"extends":["./base.json"],"options":{"maxWarnings":3}}', 'base.json': '{"options":{"maxWarnings":2}}' };
    expect(warningGates(files, undefined, undefined, 2)).toBe(false);
    expect(warningGates(files, undefined, undefined, 3)).toBe(true);
    // The flag gates each one, whatever its number.
    expect(warningGates({}, ['oxlint', '--max-warnings=50'])).toBe(true);
  });

  test("oxlint's config is the one its argv names, else the nearest from the check's root up, with the JSON ones it extends", () => {
    const strict = '{"options":{"denyWarnings":true}}';
    expect(warningGates({ '.oxlintrc.json': strict }, undefined, 'apps/web')).toBe(true);
    expect(warningGates({ '.oxlintrc.json': strict, 'apps/web/.oxlintrc.json': '{}' }, undefined, 'apps/web')).toBe(false);
    for (const flag of [['-c', 'lint/strict.json'], ['--config=lint/strict.json']]) {
      expect(warningGates({ '.oxlintrc.json': '{}', 'lint/strict.json': strict }, ['oxlint', ...flag]), flag.join(' ')).toBe(true);
    }
    expect(warningGates({ '.oxlintrc.json': strict, 'lint/loose.json': '{}' }, ['oxlint', '-c', 'lint/loose.json'])).toBe(false);
    expect(warningGates({ '.oxlintrc.json': '{"extends": ["./lint/base.json"]}', 'lint/base.json': '{"extends":["../shared.json"]}', 'shared.json': strict })).toBe(true);
    // One that extends itself is read once.
    expect(warningGates({ '.oxlintrc.json': '{"extends":["./.oxlintrc.json"]}' })).toBe(false);
  });

  test('yarn and bun run a tool themselves where no script has its name, so its flags are its own', () => {
    const repo = mkdtempSync(join(tmpdir(), 'checkride-findings-'));
    try {
      const argvOf = (argv: string[], root?: string): readonly string[] | undefined => contextOf(argv, { root, repoRoot: repo }).argv;
      const yarn = ['yarn', 'run', '--silent', 'oxlint', '--format=json'];
      // With no package.json to say, the name might be a script's.
      expect(argvOf(yarn)).toEqual(yarn);
      writeFileSync(join(repo, 'package.json'), '{"scripts":{"lint":"oxlint"}}');
      expect(argvOf(yarn)).toEqual(['yarn', '--silent', 'oxlint', '--format=json']);
      expect(argvOf(['bun', 'run', 'oxlint'], 'apps/web')).toEqual(['bun', 'oxlint']);
      // A script always runs for these two, and so does one of the name.
      for (const pm of ['pnpm', 'npm']) expect(argvOf([pm, 'run', 'oxlint'])).toEqual([pm, 'run', 'oxlint']);
      expect(argvOf(['yarn', 'run', 'lint'])).toEqual(['yarn', 'run', 'lint']);
      expect(argvOf(['yarn', 'oxlint', 'run'])).toEqual(['yarn', 'oxlint', 'run']);
      mkdirSync(join(repo, 'web'));
      writeFileSync(join(repo, 'web/package.json'), '{"scripts":{"oxlint":"oxlint --deny-warnings"}}');
      expect(argvOf(yarn, 'web')).toEqual(yarn);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test('a config is read only where it really is inside the repo', () => {
    const base = mkdtempSync(join(tmpdir(), 'checkride-findings-'));
    try {
      const repo = join(base, 'repo');
      mkdirSync(join(repo, 'web'), { recursive: true });
      writeFileSync(join(base, 'outside.json'), 'outside');
      writeFileSync(join(repo, 'inside.json'), 'inside');
      symlinkSync('../outside.json', join(repo, 'linked.json'));
      const { read: file } = contextOf(undefined, { root: 'web', repoRoot: repo });
      expect(['../inside.json', '../linked.json', '../../outside.json', 'missing.json'].map((path) => file?.(path))).toEqual(['inside', null, null, null]);
      expect(contextOf(undefined, { root: 'web' }).read).toBeUndefined();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test('an ast-grep match of a rule with no message is a finding all the same', () => {
    const raw = JSON.stringify([{ file: 'a.ts', ruleId: 'no-foo', severity: 'error', message: '', range: { start: { line: 1, column: 0 } } }]);
    expect(parse('ast-grep', raw, ['ast-grep', 'scan', '--json=compact'])).toEqual([
      { file: 'a.ts', line: 2, column: 1, rule: 'no-foo', message: '', severity: 'error', gates: true, key: 'a.ts:no-foo:' },
    ]);
  });

  test('ast-grep marks its warning and hint matches as not gating, and counts its positions from 0', () => {
    const findings = parse('ast-grep', read('baseline-ast-grep-severities.json'), ['ast-grep', 'scan', '--json=compact']);
    expect(findings.map((f) => [f.rule, f.severity, f.gates, f.line, f.column])).toEqual([
      ['no-class', 'error', true, 1, 8],
      ['no-var', 'warning', false, 1, 1],
      ['no-console', 'hint', false, 2, 1],
    ]);
  });

  test('vale returns its warnings, and only error-severity alerts gate', () => {
    const findings = parse('vale', read('baseline-vale.json'));
    expect(findings).toHaveLength(10);
    expect(findings.filter((f) => f.gates).every((f) => f.severity === 'error')).toBe(true);
    expect(findings.filter((f) => !f.gates).every((f) => f.severity === 'warning')).toBe(true);
    expect(findings[0]).toMatchObject({ file: 'docs/tools.md', line: 1, column: 1, rule: 'Repo.ThereIs' });
  });

  test('vale returns null for its runtime-error report', () => {
    expect(parserFor('vale')?.parse(read('baseline-vale-error.json'), { argv: undefined, root: undefined })).toBeNull();
  });

  test.each([
    ['oxlint', ''],
    ['oxlint', 'Failed to parse configuration file'],
    ['oxlint', '[]'],
    ['oxlint', '{"diagnostics":"nope"}'],
    ['ast-grep', ''],
    ['ast-grep', 'error: no sgconfig.yml found'],
    ['ast-grep', '{"matches":[]}'],
  ])('%s returns null for output that is not the JSON it prints: %j', (adapter, raw) => {
    expect(parserFor(adapter)?.parse(raw, { argv: undefined, root: undefined })).toBeNull();
  });

  test('a clean oxlint or ast-grep report is an empty array, not null', () => {
    expect(parse('oxlint', '{"diagnostics":[]}')).toEqual([]);
    expect(parse('ast-grep', '[]')).toEqual([]);
  });

  test('cspell names no rule and no severity, and every unknown word gates', () => {
    const findings = parse('cspell', read('baseline-cspell.txt'), undefined, 'apps/web');
    expect(findings).toHaveLength(4);
    expect(findings[0]).toEqual({
      file: 'apps/web/src/cli.ts',
      line: 35,
      column: 37,
      rule: '',
      message: 'Unknown word (oxlint)',
      gates: true,
      key: 'apps/web/src/cli.ts::Unknown word (oxlint)',
    });
  });

  test('a finding with no file or no message is not a finding', () => {
    const raw = JSON.stringify({ diagnostics: [{ filename: '', message: 'm' }, { filename: 'a.ts', message: '' }] });
    expect(parse('oxlint', raw)).toEqual([]);
  });
});

describe('eslint', () => {
  const ESLINT_ARGV = ['pnpm', 'exec', 'eslint', '.', '--format', 'json'];
  const at = { argv: ESLINT_ARGV, root: undefined, repoRoot: '/work/repo' };
  const parseEslint = (raw: string): unknown => parserFor('eslint')?.parse(raw, at);

  test('every message is a finding keyed on its rule, a parse error on none, and only an error gates', () => {
    const findings = parserFor('eslint')?.parse(read('findings-eslint.json'), at) ?? [];
    expect(findings.map((f) => [f.key, f.severity, f.gates])).toEqual([
      ["src/a.js:no-unused-vars:'unused' is assigned a value but never used.", 'warning', false],
      ["src/a.js:prefer-const:'unused' is never reassigned. Use 'const' instead.", 'warning', false],
      ["src/a.js:eqeqeq:Expected '===' and instead saw '=='.", 'error', true],
      ["src/a.js:no-debugger:Unexpected 'debugger' statement.", 'error', true],
      ["src/a.js:eqeqeq:Expected '===' and instead saw '=='.", 'error', true],
      ['src/broken.js::Parsing error: Unexpected token =', 'error', true],
      ["src/nested/c.js:prefer-const:'y' is never reassigned. Use 'const' instead.", 'warning', false],
    ]);
    expect(findings[3]).toEqual({
      file: 'src/a.js',
      line: 4,
      column: 5,
      rule: 'no-debugger',
      message: "Unexpected 'debugger' statement.",
      severity: 'error',
      gates: true,
      key: "src/a.js:no-debugger:Unexpected 'debugger' statement.",
    });
  });

  test('a warning gates under --max-warnings, written either way, and under an argv that hides the flags', () => {
    const raw = read('findings-eslint.json');
    for (const argv of [[...ESLINT_ARGV, '--max-warnings', '0'], [...ESLINT_ARGV, '--max-warnings=10'], ['sh', '-c', 'npm run lint'], undefined]) {
      expect(parserFor('eslint')?.parse(raw, { ...at, argv })?.every((f) => f.gates), String(argv)).toBe(true);
    }
  });

  test('an absolute path outside the repo root, or with no root to measure from, stays as printed', () => {
    const findings = parserFor('eslint')?.parse(read('findings-eslint.json'), { ...at, repoRoot: undefined }) ?? [];
    expect(findings[0]?.file).toBe('/work/repo/src/a.js');
  });

  test('output that is no array of results, or holds a message the format never prints, is untrustworthy', () => {
    expect(parseEslint('')).toBeNull();
    expect(parseEslint('Oops! Something went wrong! :(')).toBeNull();
    expect(parseEslint('{"results":[]}')).toBeNull();
    expect(parseEslint('[{"filePath":"/work/repo/a.js"}]')).toBeNull();
    expect(parseEslint('[{"filePath":"/work/repo/a.js","messages":[{"ruleId":"x","severity":"high","message":"m"}]}]')).toBeNull();
    expect(parseEslint('[{"filePath":"/work/repo/a.js","messages":[{"ruleId":"x","severity":2}]}]')).toBeNull();
    expect(parseEslint('[]')).toEqual([]);
    expect(parseEslint('[{"filePath":"/work/repo/a.js","messages":[],"suppressedMessages":[{"ruleId":"x","severity":2,"message":"m"}]}]')).toEqual([]);
  });
});

describe('biome', () => {
  const BIOME_ARGV = ['pnpm', 'exec', 'biome', 'check', '--reporter=json'];
  const web = { argv: BIOME_ARGV, root: 'apps/web', repoRoot: undefined };
  const parseBiome = (value: unknown): unknown => parserFor('biome')?.parse(typeof value === 'string' ? value : JSON.stringify(value), web);

  test('every diagnostic is a finding keyed on its category, an error gates, and a warning or info does not', () => {
    const findings = parserFor('biome')?.parse(read('findings-biome.json'), web) ?? [];
    expect(findings.map((f) => [f.key, f.severity, f.gates])).toEqual([
      ['apps/web/biome.json:deserialize:The use of the recommended field has been deprecated, and will removed in the next major version of Biome. Use preset instead.', 'info', false],
      ['apps/web/src/a.js:lint/style/useConst:This let declares a variable that is only assigned once.', 'warning', false],
      ['apps/web/src/a.js:lint/correctness/noUnusedVariables:This variable unused is unused.', 'warning', false],
      ['apps/web/src/nested/c.js:lint/style/useConst:This let declares a variable that is only assigned once.', 'warning', false],
      ['apps/web/biome.json:format:Formatter would have printed the following content:', 'error', true],
      ['apps/web/src/a.js:lint/suspicious/noDoubleEquals:Using == may be unsafe if you are relying on type coercion.', 'error', true],
      ['apps/web/src/a.js:lint/suspicious/noDebugger:This is an unexpected use of the debugger statement.', 'error', true],
      ['apps/web/src/a.js:lint/suspicious/noDoubleEquals:Using == may be unsafe if you are relying on type coercion.', 'error', true],
      ['apps/web/src/a.js:format:Formatter would have printed the following content:', 'error', true],
      ["apps/web/src/broken.js:parse:Expected an identifier, an array pattern, or an object pattern but instead found '= 1'.", 'error', true],
      ['apps/web/src/broken.js:parse:expected `,` but instead found `;`', 'error', true],
      ["apps/web/src/broken.js:parse:Expected an identifier, an array pattern, or an object pattern but instead found '= 1'.", 'error', true],
      ["apps/web/src/broken.js:format:Code formatting aborted due to parsing errors. To format code with errors, enable the 'formatter.formatWithErrors' option.", 'error', true],
      ['apps/web/src/nested/c.js:format:Formatter would have printed the following content:', 'error', true],
    ]);
    // A whole-file diagnostic, such as a formatting one, names no position.
    expect(findings[4]).toEqual({
      file: 'apps/web/biome.json',
      rule: 'format',
      message: 'Formatter would have printed the following content:',
      severity: 'error',
      gates: true,
      key: 'apps/web/biome.json:format:Formatter would have printed the following content:',
    });
    expect(findings[5]).toMatchObject({ line: 3, column: 9 });
  });

  test('a warning gates under --error-on-warnings, or an argv that hides the flags; an info never does', () => {
    const raw = read('findings-biome.json');
    for (const argv of [[...BIOME_ARGV, '--error-on-warnings'], ['sh', '-c', 'npm run lint'], undefined]) {
      const findings = parserFor('biome')?.parse(raw, { ...web, argv }) ?? [];
      expect(findings.filter((f) => !f.gates).map((f) => f.severity), String(argv)).toEqual(['info']);
    }
  });

  test('a payload whose diagnostics the summary doesn\'t count, or that the format never prints, is untrustworthy', () => {
    const report = JSON.parse(read('findings-biome.json')) as { summary: Record<string, number>; diagnostics: Record<string, unknown>[] };
    expect(parseBiome('')).toBeNull();
    expect(parseBiome('[]')).toBeNull();
    expect(parseBiome({ ...report, summary: { ...report.summary, errors: 9 } })).toBeNull();
    expect(parseBiome({ ...report, summary: { ...report.summary, warnings: 4 } })).toBeNull();
    expect(parseBiome({ ...report, summary: { ...report.summary, diagnosticsNotPrinted: 3 } })).toBeNull();
    expect(parseBiome({ ...report, diagnostics: report.diagnostics.map((d, i) => (i === 5 ? { ...d, message: [{ content: 'markup' }] } : d)) })).toBeNull();
    // A clean run is an empty list, not an unread one.
    expect(parseBiome({ summary: { errors: 0, warnings: 0, infos: 0, diagnosticsNotPrinted: 0 }, diagnostics: [], command: 'check' })).toEqual([]);
  });
});

describe('the fallow parser', () => {
  const WEB = { root: 'apps/web' };

  test('a dead-code finding names its category as its rule, its symbol as its message, and its slot', () => {
    const report = parseFallowReport(read('baseline-fallow-dead-code.json'), WEB);
    expect(report.ok && report.findings.map(({ key: _key, ...rest }) => rest)).toEqual([
      { file: 'apps/web/src/unused.ts', rule: 'unused_files', message: '', gates: true, slot: 'dead' },
      { file: 'apps/web/src/extras.ts', line: 1, column: 17, rule: 'unused_exports', message: 'extraExport', gates: true, slot: 'dead' },
    ]);
  });

  test('a clone group names its first instance and its fingerprint, and a health finding its function', () => {
    const dupes = parseFallowReport(read('baseline-fallow-dupes.json'), WEB);
    expect(dupes.ok && dupes.findings[0]).toMatchObject({
      file: 'apps/web/src/dupeA.ts',
      line: 1,
      column: 26,
      rule: 'code-duplication',
      message: 'dup:0d3e33a3',
      slot: 'dupes',
    });
    const health = parseFallowReport(read('baseline-fallow-health.json'), { root: undefined });
    expect(health.ok && health.findings[0]).toEqual({
      file: 'src/complex.ts',
      line: 1,
      column: 8,
      rule: 'complexity',
      message: 'tangled',
      severity: 'high',
      gates: true,
      slot: 'health',
      key: 'health:src/complex.ts:tangled',
    });
  });

  test('a cycle names its first file and its whole chain', () => {
    const raw = JSON.stringify({
      schema_version: 7,
      kind: 'dead-code',
      summary: { total_issues: 1 },
      circular_dependencies: [{ files: ['src/b.ts', 'src/a.ts'] }],
    });
    const report = parseFallowReport(raw, { root: undefined });
    expect(report.ok && report.findings[0]).toMatchObject({ file: 'src/a.ts', message: 'src/a.ts -> src/b.ts' });
  });

  test('an import across a boundary keys on its two ends, and a forbidden call or an unzoned file on its path and position (#23)', () => {
    // fallow 3.31.0 over one import out of a zone, one forbidden call, and one
    // file no zone covers: one finding in each of the three boundary arrays.
    const report = parseFallowReport(read('findings-fallow-dead-boundaries.json'), WEB);
    expect(report.ok && report.findings.map((f) => f.key)).toEqual([
      'dead-code:boundary_violations:apps/web/src/core.ts:apps/web/src/edge.ts',
      'dead-code:boundary_coverage_violations:apps/web/src/clock.ts:1:0',
      'dead-code:boundary_call_violations:apps/web/src/core.ts:2:43',
    ]);
    expect(report.ok && report.findings[0]).toMatchObject({ file: 'apps/web/src/core.ts', line: 1, column: 10, rule: 'boundary_violations', message: 'apps/web/src/core.ts -> apps/web/src/edge.ts' });
    expect(report).toMatchObject({ issueCount: 3, fullyTracked: true, unkeyed: [] });
  });

  test('a binary no dependency provides keys on its name, at the first place that runs it', () => {
    // fallow 3.43.1 over a package.json whose scripts run a binary it doesn't
    // list, trimmed to the fields read: one finding, however many scripts.
    const raw = JSON.stringify({
      kind: 'dead-code', schema_version: 11, total_issues: 2,
      summary: { total_issues: 2 },
      unlisted_binaries: [
        { binary_name: 'checkride', used_in: [{ path: 'package.json', line: 12, col: 0, script_name: 'check' }, { path: 'package.json', line: 13, col: 0, script_name: 'check:all' }], effective_severity: 'warn' },
        { binary_name: 'tofu', used_in: [] },
      ],
    });
    const report = parseFallowReport(raw, WEB);
    expect(report.ok && report.findings).toEqual([
      { file: 'apps/web/package.json', line: 12, column: 1, rule: 'unlisted_binaries', message: 'checkride', severity: 'warn', gates: true, slot: 'dead', key: 'dead-code:unlisted_binaries:checkride' },
      { file: '', rule: 'unlisted_binaries', message: 'tofu', gates: true, slot: 'dead', key: 'dead-code:unlisted_binaries:tofu' },
    ]);
    expect(report).toMatchObject({ issueCount: 2, fullyTracked: true, unkeyed: [] });
  });

  test('a finding about a name with several places keys on the name, and sits at the first', () => {
    const report = parseFallowReport(deadCode(2, {
      unlisted_dependencies: [{ package_name: 'left-pad', imported_from: [{ path: 'src/a.ts', line: 2, col: 9 }, { path: 'src/b.ts', line: 1, col: 0 }], effective_severity: 'error' }],
      duplicate_exports: [{ export_name: 'located', locations: [{ path: 'src/a.ts', line: 4, col: 13 }, { path: 'src/b.ts', line: 8, col: 13 }], effective_severity: 'error' }],
    }), WEB);
    expect(report.ok && report.findings).toEqual([
      { file: 'apps/web/src/a.ts', line: 2, column: 10, rule: 'unlisted_dependencies', message: 'left-pad', severity: 'error', gates: true, slot: 'dead', key: 'dead-code:unlisted_dependencies:left-pad' },
      { file: 'apps/web/src/a.ts', line: 4, column: 14, rule: 'duplicate_exports', message: 'located', severity: 'error', gates: true, slot: 'dead', key: 'dead-code:duplicate_exports:located' },
    ]);
  });

  test('an alias, a dependency override and a constant parameter key on what they name, never their position', () => {
    // The first two verbatim from fallow 3.55.0, trimmed to the fields read; the third from its report types.
    const report = parseFallowReport(deadCode(3, {
      duplicate_export_aliases: [{ path: 'src/index.tsx', local_name: 'App', export_names: ['App', 'default'], line: 3, col: 13, locations: [{ export_name: 'App', line: 3, col: 13 }, { export_name: 'default', line: 4, col: 0 }], effective_severity: 'warn' }],
      unused_dependency_overrides: [{ raw_key: 'undici@<6', target_package: 'undici', version_range: '6.1.0', path: 'pnpm-workspace.yaml', line: 5, effective_severity: 'warn' }],
      constant_parameters: [{ path: 'src/a.ts', function_name: 'render', parameter_name: 'depth', line: 9, col: 22 }],
    }), { root: undefined });
    expect(report.ok && report.findings.map((f) => f.key)).toEqual([
      'dead-code:duplicate_export_aliases:src/index.tsx:App',
      'dead-code:unused_dependency_overrides:pnpm-workspace.yaml:undici@<6',
      'dead-code:constant_parameters:src/a.ts:render.depth',
    ]);
  });

  test('a test that proves nothing keys on its titles, and on its position only where one is computed', () => {
    // Verbatim from fallow 4.1.0's report, trimmed to the fields read; 3.59.1 lists the same ones.
    const report = parseFallowReport(deadCode(2, {
      low_signal_tests: [
        { path: 'src/a.test.ts', line: 5, col: 2, category: 'smoke', evidence: 'no assertion', title_path: ['one', 'says nothing'], test_id: 'src/a.test.ts::one > says nothing' },
        { path: 'src/a.test.ts', line: 15, col: 0, category: 'empty-test-body', evidence: 'empty test body', title_path: [null], test_id: 'src/a.test.ts::computed ${one}' },
      ],
    }), { root: undefined });
    expect(report.ok && report.findings.map((f) => [f.message, f.key])).toEqual([
      ['one > says nothing', 'dead-code:low_signal_tests:src/a.test.ts:one > says nothing'],
      ['', 'dead-code:low_signal_tests:src/a.test.ts:15:0'],
    ]);
  });

  test("a broken rule and a forbidden call say what they're about beside their position", () => {
    const report = parseFallowReport(deadCode(2, {
      policy_violations: [{ path: 'src/a.ts', line: 3, col: 0, rule_id: 'no-moment', severity: 'error', message: 'Use date-fns.' }],
      boundary_call_violations: [{ path: 'src/a.ts', line: 7, col: 2, callee: 'fs.readFile' }],
    }), { root: undefined });
    expect(report.ok && report.findings.map((f) => [f.message, f.key])).toEqual([
      ['Use date-fns.', 'dead-code:policy_violations:src/a.ts:3:0'],
      ['fs.readFile', 'dead-code:boundary_call_violations:src/a.ts:7:2'],
    ]);
  });

  test('an opt-in signal is a finding at `error`, and only where the total counts it', () => {
    // Shapes from fallow 3.55.0 runs with each rule at `error`.
    const signals = {
      prop_drilling_chains: [{ prop: 'theme', depth: 4, hops: [{ file: 'src/outer.tsx', line: 3, component: 'Outer' }, { file: 'src/leaf.tsx', line: 2, component: 'Leaf' }], effective_severity: 'error' }],
      duplicate_prop_shapes: [{ file: 'src/a1.tsx', line: 3, component: 'A1', shape: ['qty', 'sku'], effective_severity: 'error' }],
      thin_wrappers: [{ file: 'src/tw.tsx', line: 3, component: 'TW', child_component: 'A1', effective_severity: 'warn' }],
    };
    const counted = parseFallowReport(deadCode(3, { unused_files: [{ path: 'src/a.ts' }], ...signals }), { root: undefined });
    expect(counted).toMatchObject({ fullyTracked: true, unkeyed: [] });
    expect(counted.ok && counted.findings.map((f) => f.key)).toEqual([
      'dead-code:unused_files:src/a.ts',
      'dead-code:prop_drilling_chains:src/outer.tsx:theme',
      'dead-code:duplicate_prop_shapes:src/a1.tsx:A1',
    ]);
    // fallow 3.31.0 lists them at the same level, and leaves them out of its total.
    const uncounted = parseFallowReport(deadCode(1, { unused_files: [{ path: 'src/a.ts' }], ...signals }), { root: undefined });
    expect(uncounted).toMatchObject({ fullyTracked: true });
    expect(uncounted.ok && uncounted.findings.map((f) => f.key)).toEqual(['dead-code:unused_files:src/a.ts']);
  });

  test("a report names each gate of fallow's own that failed the run, and each file it couldn't read whole", () => {
    // Verbatim from fallow 3.55.0 under `failOnParseError`, over one unused file and one that doesn't parse, and with a coverage gate that isn't enforced.
    const report = parseFallowReport(deadCode(1, { unused_files: [{ path: 'src/a.ts' }] }, {
      gate_outcomes: {
        'error-severity-findings': { status: 'fail', enforced: true, observed: 1, threshold_label: 'error' },
        'parse-error': { status: 'fail', enforced: true, observed: 1, files: [{ path: 'src/b.ts', error_count: 1, panicked: true }] },
        'health-coverage-gaps': { status: 'fail', enforced: false },
        'health-min-score': { status: 'pass', enforced: true },
      },
      workspace_diagnostics: [
        { path: 'src/b.ts', kind: 'source-parse-degraded', error_count: 1, panicked: true },
        { path: 'dist/app.js', kind: 'skipped-minified-file' },
        { path: '.', kind: 'boundaries-not-configured' },
      ],
    }), WEB);
    expect(report).toMatchObject({ gates: [{ name: 'parse-error', file: 'apps/web/src/b.ts' }], unread: ['apps/web/src/b.ts'] });
    expect(parseFallowReport(read('baseline-fallow-health.json'), WEB)).toMatchObject({ gates: [], unread: [] });
  });

  test("a gate about findings that fails while the report counts none is named too, since the count alone would pass", () => {
    // fallow 3.59.1's `fallow health --css` over a stylesheet with two findings at `error`, which it lists in `styling_findings`.
    const report = parseFallowReport(JSON.stringify({
      schema_version: 14, kind: 'health', findings: [], styling_findings: [{ code: 'css-dead-surface' }, { code: 'css-selector-complexity' }],
      gate_outcomes: { 'health-findings': { status: 'fail', enforced: true, observed: 2, threshold_label: 'error' } },
    }), WEB);
    expect(report).toMatchObject({ issueCount: 0, gates: [{ name: 'health-findings' }] });
  });

  test('a package cycle keys on its package roots, and the package baselines fallow lists are no finding (#23)', () => {
    // fallow 3.31.0 over two workspace packages importing each other, under a
    // `workspaces.changedSince` that lists one package's baseline.
    const report = parseFallowReport(read('findings-fallow-dead-packages.json'), { root: undefined });
    expect(report.ok && report.findings.map((f) => f.key)).toEqual([
      'dead-code:circular_dependencies:packages/alpha/src/index.ts->packages/beta/src/index.ts',
      'dead-code:package_cycles:packages/alpha->packages/beta',
    ]);
    expect(report).toMatchObject({ issueCount: 2, fullyTracked: true, unkeyed: [] });
  });

  test('a finding with no key is named by its array', () => {
    const raw = JSON.stringify({
      schema_version: 7,
      kind: 'dead-code',
      summary: { total_issues: 2 },
      unused_files: [{ path: 'src/a.ts' }],
      future_cycles: [{ members: ['a', 'b'] }],
    });
    expect(parseFallowReport(raw, { root: undefined })).toMatchObject({ fullyTracked: false, unkeyed: ['future_cycles'] });
  });

  test('an unreadable report is a reason, and the parser reads it as untrustworthy', () => {
    expect(parseFallowReport('', { root: undefined })).toEqual({ ok: false, reason: 'fallow produced no JSON output' });
    expect(parserFor('fallow')?.parse('boom: fatal error', { argv: undefined, root: undefined })).toBeNull();
  });

  test("an Angular component's roll-up and its template file key without a position, and an inline template keeps its own (#8)", () => {
    // fallow 3.31.0 over two templateUrl components, one file holding two
    // inline templates, and one file holding two components.
    expect(healthKeys('findings-fallow-health-angular.json')).toEqual([
      'health:src/app/foo.component.ts:<component>',
      'health:src/app/foo.component.html:<template>',
      'health:src/app/bar.component.ts:<template>:3:0',
      'health:src/app/bar.component.ts:<template>:27:0',
      'health:src/app/one.html:<template>',
      'health:src/app/two.html:<template>',
      'health:src/app/bar.component.ts:tally',
      'health:src/app/foo.component.ts:pick',
      'health:src/app/two.component.ts:a',
      'health:src/app/two.component.ts:b',
    ]);
  });

  test("a Vue or Svelte component's template keys without a position, and a Svelte snippet keeps its own (#8)", () => {
    expect(healthKeys('findings-fallow-health-sfc.json', 'apps/web')).toEqual([
      'health:apps/web/src/A.vue:<template>',
      'health:apps/web/src/B.svelte:<template>',
      'health:apps/web/src/B.svelte:<snippet:row>:14:7',
    ]);
  });

  test('a unit that keys without a position still says where it sits', () => {
    const report = parseFallowReport(read('findings-fallow-health-angular.json'), { root: undefined });
    expect(report.ok && report.findings[0]).toMatchObject({ file: 'src/app/foo.component.ts', line: 11, column: 7, message: '<component>' });
  });
});

describe('findingKey', () => {
  test.each([
    // ruff, govet, eslint, revive, dupl and mypy, as each prints it.
    ['Redefinition of unused `os` from line 8: `os` redefined here', 'Redefinition of unused `os` from line …: `os` redefined here'],
    ['shadow: declaration of "err" shadows declaration at line 6', 'shadow: declaration of "err" shadows declaration at line …'],
    ["'x' is already defined on line 3 column 7", "'x' is already defined on line … column …"],
    ['string literal "a" appears twice (lines 56 and 58)', 'string literal "a" appears twice (lines …)'],
    ['28-39 lines are duplicate of `a.go:41-52`', '… lines are duplicate of `a.go:…`'],
    ['Name "x" already defined on line 5', 'Name "x" already defined on line …'],
  ])('leaves out a place the message names, which an edit above it moves: %s', (message, keyed) => {
    const key = findingKey('src/a.go', 'rule', message);
    expect(key).toBe(`src/a.go:rule:${keyed}`);
    expect(currentKey(key)).toBe(key);
  });

  test.each([
    ['r', 'Function has 12 lines, 4 over the limit'],
    ['r', 'pipeline 7 is unused'],
    ['r', 'expected 2-3 arguments'],
    ['r', 'column widths differ'],
    ['r', 'line too long (120 > 100)'],
    // A name that reads like a place tells two findings apart.
    ['eslint(no-dupe-keys)', "Duplicate key 'column 1'"],
    ['eslint(no-dupe-keys)', "Duplicate key 'line 2'"],
    ['required', '/address:line 1'],
    // A baseline reads back what a capture wrote, so the rule isn't read for one either.
    ['House.EnDash', '10-12 needs an en dash, not a hyphen'],
    ['House.EnDash', '10-12 lines need an en dash'],
  ])('keeps every number that is not a place, and a file named like one: %s, %s', (rule, message) => {
    const key = findingKey('docs/line 8.md', rule, message);
    expect(key).toBe(`docs/line 8.md:${rule}:${message}`);
    expect(currentKey(key)).toBe(key);
  });
});

describe('currentKey', () => {
  test("reads an earlier release's key holding a place its message names as the key it takes now", () => {
    expect(currentKey('src/a.py:F811:Redefinition of unused `os` from line 8')).toBe('src/a.py:F811:Redefinition of unused `os` from line …');
    expect(currentKey('a.go:dupl:28-39 lines are duplicate of `b.go:41-52`')).toBe('a.go:dupl:… lines are duplicate of `b.go:…`');
    // The file a key opens with is never a place, and fallow's keys hold names alone.
    expect(currentKey('docs/line 8.md::Unknown word (teh)')).toBe('docs/line 8.md::Unknown word (teh)');
    expect(currentKey('dead-code:unused_files:docs/line 8.ts')).toBe('dead-code:unused_files:docs/line 8.ts');
    expect(currentKey('health:src/a.ts:at line 8')).toBe('health:src/a.ts:at line 8');
  });


  test('reads an earlier release\'s positional key for a unit fallow names as the key it takes now (#8)', () => {
    expect(currentKey('health:src/app/foo.component.ts:<component>:11:6')).toBe('health:src/app/foo.component.ts:<component>');
    expect(currentKey('health:src/app/foo.component.html:<template>:2:7')).toBe('health:src/app/foo.component.html:<template>');
    expect(currentKey('health:apps/web/src/A.vue:<template>:6')).toBe('health:apps/web/src/A.vue:<template>');
  });

  test('leaves every other key as it is: an inline template, a snippet, a placeholder, a named function, any other tool', () => {
    for (const key of [
      'health:src/app/bar.component.ts:<template>:3:0',
      'health:apps/web/src/B.svelte:<snippet:row>:14:7',
      'health:src/a.ts:<arrow>:4:2',
      'health:src/a.ts:render',
      'health:src/app/foo.component.ts:<component>',
      'dead-code:unused_files:src/a.ts',
      'src/a.ts:eslint(eqeqeq):Expected === and instead saw ==',
    ]) {
      expect(currentKey(key), key).toBe(key);
    }
  });
});
