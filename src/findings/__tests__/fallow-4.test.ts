import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from 'vitest';

import { asFallow3, parseFallowReport } from '../index.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '../../__tests__/fixtures');

type Report = Record<string, unknown>;

/**
 * One planted project's three reports from fallow 3.59.1, and from 4.1.0 as
 * the adapters run it, trimmed of their advice and their unread sections.
 */
const planted = (major: 3 | 4): Record<'dead' | 'dupes' | 'health', Report> =>
  JSON.parse(readFileSync(join(FIXTURES, `findings-fallow-${major}.json`), 'utf8')) as Record<'dead' | 'dupes' | 'health', Report>;

/** A fallow 4 report of `kind`, holding `findings` and whatever `rest` adds. */
const four = (kind: string, findings: Report[], rest: Report = {}): Report => ({
  kind, protocol_version: 1, schema_version: 1, version: '4.1.0', findings, exit_code: 0, ...rest,
});

/** One finding of `rule`, with fallow 3's item for it as its `details`. */
const of = (rule: string, details: Report, severity = 'warn'): Report => ({ rule, severity, details: { ...details, effective_severity: severity } });

const parse = (report: Report, root?: string): ReturnType<typeof parseFallowReport> => parseFallowReport(JSON.stringify(report), { root });

/** The keys of a report's findings, or the reason it has none. */
const keysOf = (report: Report): string[] | string => {
  const parsed = parse(report);
  return parsed.ok ? parsed.findings.map((f) => f.key) : parsed.reason;
};

describe("a fallow 4 report reads as fallow 3's of the same code", () => {
  test.each([['dead', 26], ['dupes', 1], ['health', 3]] as const)('%s: the same %i finding(s), under the same keys', (slot, count) => {
    const [three, now] = [parse(planted(3)[slot]), parse(planted(4)[slot])];
    expect(three).toMatchObject({ ok: true, issueCount: count, fullyTracked: true });
    expect(now).toMatchObject({ ok: true, kind: slot === 'dead' ? 'dead-code' : slot, issueCount: count, fullyTracked: true, unkeyed: [], gates: [] });
    expect(three.ok && now.ok && now.findings.map((f) => f.key).toSorted()).toEqual(three.ok && three.findings.map((f) => f.key).toSorted());
  });

  test("a finding keeps its place and its slot, and takes the name fallow 4's config knows its rule by", () => {
    const [three, now] = [parse(planted(3).dead, 'apps/web'), parse(planted(4).dead, 'apps/web')];
    const placed = (report: typeof now, rule: string): unknown => report.ok && report.findings.find((f) => f.rule === rule && f.message === 'unusedConst');
    expect(placed(now, 'unused-export')).toMatchObject({ file: 'apps/web/src/a.ts', line: 2, column: 14, slot: 'dead', gates: true, key: 'dead-code:unused_exports:apps/web/src/a.ts:unusedConst' });
    expect(placed(three, 'unused_exports')).toMatchObject({ file: 'apps/web/src/a.ts', line: 2, column: 14 });
  });

  test("each rule's findings go back under the array fallow 3 listed them in", () => {
    // Every dead-code and architecture rule of 4.1.0's registry, and beneath each array 3.59.1's registry names for one.
    const rules = [
      'unused-file', 'unused-export', 'unused-type', 'private-type-leak', 'deprecated-export-in-use', 'unused-dependency', 'unused-dev-dependency',
      'unused-optional-dependency', 'unused-enum-member', 'unused-class-member', 'unused-protected-class-member', 'namespace-escape', 'test-only-export',
      'low-signal-test', 'unused-namespace-member', 'unused-store-member', 'unresolved-import', 'unlisted-dependency', 'unlisted-binary',
      'duplicate-export', 'duplicate-export-alias', 'type-only-dependency', 'test-only-dependency', 'dev-dependency-in-production', 'invalid-client-export',
      'mixed-client-server-barrel', 'misplaced-directive', 'unprovided-inject', 'unrendered-component', 'unused-component-prop', 'absent-component-prop',
      'constant-parameter', 'unused-component-emit', 'unused-component-input', 'unused-component-output', 'unused-svelte-event', 'unused-server-action',
      'unused-load-data-key', 'unused-effect-layer', 'unused-tagged-error', 'unproduced-catch-tag', 'route-collision', 'dynamic-segment-name-conflict',
      'stale-suppression', 'unused-catalog-entry', 'empty-catalog-group', 'unresolved-catalog-reference', 'unused-dependency-override',
      'misconfigured-dependency-override', 'prop-drilling', 'thin-wrapper', 'duplicate-prop-shape', 'circular-dependency', 're-export-cycle',
      'package-cycle', 'boundary-violation', 'boundary-coverage', 'boundary-call-violation', 'policy-violation',
    ];
    const arrays = `absent_component_props boundary_call_violations boundary_coverage_violations boundary_violations circular_dependencies
      constant_parameters deprecated_exports_in_use dev_dependencies_in_production duplicate_export_aliases duplicate_exports duplicate_prop_shapes
      dynamic_segment_name_conflicts empty_catalog_groups invalid_client_exports low_signal_tests misconfigured_dependency_overrides
      misplaced_directives mixed_client_server_barrels namespace_escapes package_cycles policy_violations private_type_leaks prop_drilling_chains
      re_export_cycles route_collisions stale_suppressions test_only_dependencies test_only_exports thin_wrappers type_only_dependencies
      unlisted_binaries unlisted_dependencies unproduced_catch_tags unprovided_injects unrendered_components unresolved_catalog_references
      unresolved_imports unused_catalog_entries unused_class_members unused_component_emits unused_component_inputs unused_component_outputs
      unused_component_props unused_dependencies unused_dependency_overrides unused_dev_dependencies unused_effect_layers unused_enum_members
      unused_exports unused_files unused_load_data_keys unused_namespace_members unused_optional_dependencies unused_protected_class_members
      unused_server_actions unused_store_members unused_svelte_events unused_tagged_errors unused_types`.split(/\s+/);
    const laid = asFallow3(four('dead-code', rules.map((rule) => of(rule, {})), { total_findings: rules.length }));
    expect(laid.ok && Object.keys(laid.report).filter((key) => Array.isArray(laid.report[key])).toSorted()).toEqual(arrays);
  });

  test('a clone keys on the digits fallow 3 gave it, and its message is the whole fingerprint `--trace` takes', () => {
    const clone = of('code-duplication', { instances: [{ file: 'src/a.ts', start_line: 3, start_col: 0 }], fingerprint: 'dup:3787e5892e00e874' });
    const report = parse(four('duplication', [clone]));
    expect(report.ok && report.findings).toMatchObject([{ file: 'src/a.ts', line: 3, column: 1, message: 'dup:3787e5892e00e874', key: 'dupes:dup:2e00e874', severity: 'warn' }]);
  });
});

describe('what fallow 4 counts apart from fallow 3', () => {
  test('the total is each section\'s own, which leaves out an opt-in rule that only warns', () => {
    const chain = { prop: 'user', hops: [{ file: 'src/app.tsx', line: 2 }] };
    const exported = of('unused-export', { path: 'src/a.ts', export_name: 'a' }, 'error');
    const warned = four('dead-code', [exported, of('prop-drilling', chain)], { total_findings: 1, summary: { total_findings: 2 } });
    expect(parse(warned)).toMatchObject({ issueCount: 1, fullyTracked: true });
    expect(keysOf(warned)).toEqual(['dead-code:unused_exports:src/a.ts:a']);
    const failed = four('dead-code', [exported, of('prop-drilling', chain, 'error')], { total_findings: 2 });
    expect(keysOf(failed)).toEqual(['dead-code:unused_exports:src/a.ts:a', 'dead-code:prop_drilling_chains:src/app.tsx:user']);
  });

  test.each([
    [['cyclomatic'], 'cyclomatic'],
    [['file_lines'], 'file_lines'],
    [['cyclomatic', 'cognitive'], 'both'],
    [['cyclomatic', 'crap'], 'cyclomatic_crap'],
    [['cognitive', 'crap'], 'cognitive_crap'],
    [['crap', 'cognitive', 'cyclomatic'], 'all'],
  ])('a function over %j is one finding, over %s', (over, exceeded) => {
    const big = { path: 'src/a.ts', name: 'big', line: 1, col: 7, severity: 'critical' };
    const laid = asFallow3(four('health', [...over.map((one) => of(`high-${one}`, { ...big, exceeded: one })), of('high-crap-score', { ...big, name: 'other', exceeded: 'crap' })]));
    expect(laid.ok && laid.report['findings']).toMatchObject([{ name: 'big', exceeded, severity: 'critical' }, { name: 'other', exceeded: 'crap' }]);
  });

  test('a finding about no function keys on its rule and what it names, or its position, and a drilled prop is the dead-code report\'s to count', () => {
    const others = [
      of('css-dead-surface', { path: 'src/style.css', line: 1, value: 'nobody' }),
      of('untested-file', { path: 'src/a.ts' }),
      of('untested-export', { path: 'src/a.ts', export_name: 'a', line: 2, col: 4 }),
      of('invalid-threshold-override', { path: 'src/a.ts', line: 9, problem: 'unknown-metric' }),
    ];
    const report = parse(four('health', [...others, of('prop-drilling', { prop: 'user', hops: [] }, 'error')]), 'apps/web');
    expect(report).toMatchObject({ issueCount: 4, fullyTracked: true });
    expect(report.ok && report.findings.map(({ key, rule, message }) => [key, rule, message])).toEqual([
      ['health:css-dead-surface:apps/web/src/style.css:nobody', 'css-dead-surface', 'nobody'],
      ['health:untested-file:apps/web/src/a.ts', 'untested-file', ''],
      ['health:untested-export:apps/web/src/a.ts:a', 'untested-export', 'a'],
      ['health:invalid-threshold-override:apps/web/src/a.ts:9', 'invalid-threshold-override', 'unknown-metric'],
    ]);
  });

  test("a suppression a duplication report can't use is counted beside its clones", () => {
    const marker = of('invalid-suppression-marker', { path: 'src/a.ts', line: 4, problem: 'unclosed' });
    expect(keysOf(four('duplication', [marker]))).toEqual(['dupes:invalid-suppression-marker:src/a.ts:4']);
  });

  test('a gate on untested code says no more than the findings that list it, and stands where none do', () => {
    const gate_outcomes = { 'health-coverage-gaps': { status: 'fail', enforced: true } };
    expect(parse(four('health', [of('untested-file', { path: 'src/a.ts' }, 'error')], { gate_outcomes }))).toMatchObject({ issueCount: 1, gates: [] });
    expect(parse(four('health', [], { gate_outcomes }))).toMatchObject({ issueCount: 0, gates: [{ name: 'health-coverage-gaps' }] });
  });

  // From 4.1.0: `health --min-score 55 --hotspots` with no git history, and `--fail-on-regression` beside `--changed-since`.
  const section = { total_findings: 0, findings: [] };
  test.each([
    ['health', 'health-min-score', { observed: 60, threshold: 55 }, {}],
    ['duplication', 'baseline-growth', {}, {}],
    ['dead-code', 'regression', {}, section],
    ['architecture', 'regression', {}, section],
    ['combined', 'regression', {}, { dead_code: section, architecture: section }],
  ])("%s: a gate fallow 4 couldn't judge stops the run it exits 2 on, and only that one", (kind, name, measured, rest) => {
    const gate_outcomes = { [name]: { status: 'skipped', enforced: true, ...measured } };
    expect(parse(four(kind, [], { ...rest, gate_outcomes, exit_code: 2 }))).toMatchObject({ issueCount: 0, gates: [{ name, unmeasured: true }] });
    expect(parse(four(kind, [], { ...rest, gate_outcomes }))).toMatchObject({ issueCount: 0, gates: [] });
  });
});

describe("a fallow 4 report that can't be laid out is refused, never read as clean", () => {
  const section = { total_findings: 0, findings: [] };
  const both = { kind: 'combined', protocol_version: 1, dead_code: section, architecture: section };

  test('a combined report holds both analyses of the dead-code one, or says which it was asked to skip', () => {
    expect(keysOf(both)).toEqual([]);
    const { architecture: _, ...half } = both;
    expect(keysOf(half)).toBe('fallow combined JSON missing architecture');
    expect(keysOf({ ...half, skipped: [{ analysis: 'architecture', reason: 'not-requested' }] })).toEqual([]);
    const neither = { kind: 'combined', protocol_version: 1, skipped: [{ analysis: 'dead-code' }, { analysis: 'architecture' }] };
    expect(keysOf(neither)).toBe('fallow combined JSON missing dead_code and architecture');
  });

  test("a combined report of every analysis would drop the ones a check of its own reads, and names what doesn't", () => {
    expect(keysOf({ ...both, duplication: section, health: section })).toBe(
      'a combined fallow report that holds duplication and health too, which a check of its own reads. Run `fallow --only-analyses dead-code,architecture`.',
    );
  });

  test.each([
    ['a dead-code report with no findings', { kind: 'dead-code', total_findings: 0 }, 'fallow dead-code JSON missing findings'],
    ['a dead-code report with no total', { kind: 'architecture', findings: [] }, 'fallow dead-code JSON missing total_findings'],
    ['a duplication report with no findings', { kind: 'duplication' }, 'fallow duplication JSON missing findings'],
    ['a health report with no findings', { kind: 'health' }, 'fallow health JSON missing findings'],
    ['a kind no check reads', { kind: 'audit', findings: [] }, "unrecognized fallow report kind 'audit'"],
  ])('%s', (_, report, reason) => {
    expect(keysOf({ protocol_version: 1, schema_version: 1, ...report })).toBe(reason);
  });

  test('a finding in no shape this reads still counts, as one with no key', () => {
    const report = parse({ ...four('dead-code', [{ rule: 'unused-file' }], { total_findings: 2 }), findings: [{ rule: 'unused-file' }, 'odd'] });
    expect(report).toMatchObject({ issueCount: 2, fullyTracked: false, unkeyed: ['unused_files', 'findings'] });
  });

  test('a later format than fallow 4\'s is named for what it is, with the pin that works', () => {
    const later = { kind: 'dead-code', protocol_version: 2, version: '5.0.0', findings: [] };
    expect(keysOf(later)).toBe("unsupported fallow 5.0.0; checkride reads fallow 3's and fallow 4's reports. Pin it: `pnpm add -D fallow@4`.");
    expect(keysOf({ kind: 'dead-code', protocol_version: 2 })).toMatch(/^unsupported fallow 5 or later;/);
  });
});
