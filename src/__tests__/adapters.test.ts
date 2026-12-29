import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { ADAPTERS, SCHEMA_VERSION, SLOTS } from '../adapters.js';
import type { Adapter, Order } from '../adapters.js';
import { reportVerdict } from '../baseline/index.js';
import type { Out } from '../orchestrator/index.js';
import { runChecks } from '../orchestrator/index.js';
import { PACKS, TOOLS } from '../packs/index.js';

/** Discards output — the run's own stdout/stderr aren't under test here. */
const sink = (): Out => ({ write: () => true });

// A command that outlives a short config-level cap. Under the cap it is killed
// (exit -1); an adapter `timeout: 0` overrides the cap so it runs to completion.
const sleeper = (over: Partial<Adapter>): Adapter => ({
  name: 'sleep', slot: 'sleep', description: 'sleep', detect: [], outputFile: null, devDeps: {},
  command: 'node', args: ['-e', 'setTimeout(() => process.exit(0), 600)'], ...over,
});

/** Adapter names filling `slot`, in registry order (the first is the blessed default). */
const adapterNames = (slot: string): string[] => ADAPTERS.filter((a) => a.slot === slot).map((a) => a.name);

/** A slot's declared wave order, or undefined when it takes the `'any'` default. */
const orderOf = (name: string): Order | undefined => SLOTS.find((s) => s.name === name)?.order;

describe('registry invariants', () => {
  test('the registries are plain data: each survives a JSON round trip unchanged', () => {
    for (const value of [SLOTS, ADAPTERS, PACKS, TOOLS]) {
      expect(JSON.parse(JSON.stringify(value))).toStrictEqual(value);
    }
  });

  test('PACKS keys each pack by its own name', () => {
    expect(Object.keys(PACKS).length).toBeGreaterThan(0);
    for (const [key, pack] of Object.entries(PACKS)) expect(pack.name).toBe(key);
  });

  test('schema version is 1', () => {
    expect(SCHEMA_VERSION).toBe(1);
  });

  test('every pack row targets a catalogue slot', () => {
    // The pack rows, not ADAPTERS: ADAPTERS is laid out slot by slot, so a row
    // naming a slot outside the catalogue would drop out of it unseen.
    const slotNames = new Set(SLOTS.map((s) => s.name));
    for (const adapter of [...PACKS.ts.adapters, ...PACKS.repo.adapters]) {
      expect(slotNames.has(adapter.slot)).toBe(true);
    }
  });

  test('the repo-scope slots are struct, docs, links, spell, prose, unclaimed and schema; the rest are target-scope', () => {
    expect(SLOTS.filter((s) => s.scope === 'repo').map((s) => s.name)).toEqual(['struct', 'docs', 'links', 'spell', 'prose', 'unclaimed', 'schema']);
    expect(SLOTS.filter((s) => s.scope !== 'repo').every((s) => s.scope === 'target')).toBe(true);
  });

  test("ADAPTERS keeps 0.13's rows in their order, with the repo pack's alternates after their defaults", () => {
    // Order is part of a public export's value, and the blessed default is the
    // first row per slot, so the split must not move a single row, and a new
    // alternate (rumdl, typos) only ever follows its slot's default.
    expect(ADAPTERS.map((a) => `${a.slot}:${a.name}`)).toEqual([
      'types:tsc', 'format:prettier', 'format:biome-format', 'lint:oxlint', 'lint:biome', 'lint:eslint',
      'struct:ast-grep', 'dead:fallow', 'dead:knip', 'dupes:fallow', 'health:fallow', 'test:vitest', 'test:jest',
      'docs:markdownlint-cli2', 'docs:rumdl', 'links:links', 'spell:cspell', 'spell:typos', 'prose:vale', 'mutation:stryker',
      'security:pnpm-audit', 'build:build', 'publint:publint', 'attw:attw', 'pack:pack', 'smoke:smoke',
      'snippets:snippets', 'snippets:snippets-dist', 'unclaimed:unclaimed', 'schema:schema',
    ]);
  });

  test('the first adapter for each slot is the blessed default', () => {
    const blessed: Record<string, string> = {
      types: 'tsc', format: 'prettier', lint: 'oxlint', struct: 'ast-grep', dead: 'fallow',
      dupes: 'fallow', health: 'fallow', test: 'vitest',
      docs: 'markdownlint-cli2', links: 'links', spell: 'cspell', prose: 'vale',
      mutation: 'stryker', security: 'pnpm-audit',
      build: 'build', publint: 'publint', attw: 'attw', pack: 'pack', smoke: 'smoke', snippets: 'snippets',
      unclaimed: 'unclaimed',
      schema: 'schema',
    };
    for (const slot of SLOTS) {
      const first = ADAPTERS.find((a) => a.slot === slot.name);
      expect(first?.name).toBe(blessed[slot.name]);
    }
  });

  test('alternates are wired after the blessed default for swappable slots', () => {
    expect(adapterNames('format')).toEqual(['prettier', 'biome-format']);
    expect(adapterNames('lint')).toEqual(['oxlint', 'biome', 'eslint']);
    expect(adapterNames('dead')).toEqual(['fallow', 'knip']);
    expect(adapterNames('test')).toEqual(['vitest', 'jest']);
    expect(adapterNames('docs')).toEqual(['markdownlint-cli2', 'rumdl']);
    expect(adapterNames('spell')).toEqual(['cspell', 'typos']);
  });

  test('the three fallow analyses fill dead/dupes/health, each checkride-gated', () => {
    const fallow = ADAPTERS.filter((a) => a.name === 'fallow');
    expect(fallow.map((a) => a.slot)).toEqual(['dead', 'dupes', 'health']);
    for (const a of fallow) {
      // The report verdict is keyed by adapter name, not declared on the entry.
      expect(reportVerdict(a.name)).not.toBeNull();
      expect(a.detect).toEqual(['fallow.toml', '.fallowrc.json', '.fallowrc.jsonc', '.fallow.toml']);
      expect(a.args).toContain('--format');
      expect(a.devDeps).toEqual({ fallow: '3.59.1' });
    }
    // ... and nothing else in the registry claims one: every other adapter's
    // exit code is its verdict.
    for (const a of ADAPTERS) {
      if (a.name !== 'fallow') expect(reportVerdict(a.name)).toBeNull();
    }
    // dupes/health are opt-in so adopting checkride never fails a repo on
    // duplication/complexity it never signed up for.
    for (const name of ['dupes', 'health']) {
      expect(SLOTS.find((s) => s.name === name)?.optIn).toBe(true);
    }
  });

  test('format is an opt-in slot positioned before lint', () => {
    const names = SLOTS.map((s) => s.name);
    expect(SLOTS.find((s) => s.name === 'format')?.optIn).toBe(true);
    expect(names.indexOf('format')).toBeLessThan(names.indexOf('lint'));
  });

  test('opt-in slots are format + fallow dupes/health + prose + the trailing build/mutation/security/publint/attw/pack/smoke/snippets', () => {
    expect(SLOTS.filter((s) => s.optIn).map((s) => s.name)).toEqual([
      'format', 'dupes', 'health', 'prose', 'mutation', 'security', 'build', 'publint', 'attw', 'pack', 'smoke', 'snippets',
    ]);
    // The publish bundle closes the 0.13 catalogue; the slots appended after
    // it (R5.1) aren't opt-in, they're inactive until the config needs them.
    expect(SLOTS.slice(-7, -2).map((s) => s.name)).toEqual(['publint', 'attw', 'pack', 'smoke', 'snippets']);
    expect(SLOTS.at(-2)).toEqual({ name: 'unclaimed', scope: 'repo', activeWith: 'targets' });
    expect(SLOTS.at(-1)).toEqual({ name: 'schema', scope: 'repo', activeWith: 'schemas' });
  });

  test('the library-publishing slots are opt-in with JSON-capturing attw', () => {
    for (const name of ['publint', 'attw']) {
      expect(SLOTS.find((s) => s.name === name)?.optIn).toBe(true);
    }
    const attw = ADAPTERS.find((a) => a.name === 'attw');
    expect(attw?.slot).toBe('attw');
    expect(attw?.args).toEqual(['exec', 'attw', '--pack', '.', '--format', 'json']);
    expect(attw?.outputFile).toBe('attw.json');
    const publint = ADAPTERS.find((a) => a.name === 'publint');
    expect(publint?.slot).toBe('publint');
    expect(publint?.args).toEqual(['exec', 'publint']);
  });

  test('the blessed format adapter wires a prettier --check with a --write fix', () => {
    const prettier = ADAPTERS.find((a) => a.name === 'prettier');
    expect(prettier?.slot).toBe('format');
    expect(prettier?.detect).toContain('.prettierrc.json');
    expect(prettier?.args).toEqual(['exec', 'prettier', '--check', '.']);
    expect(prettier?.fixArgs).toEqual(['exec', 'prettier', '--write', '.']);
  });

  test('links, pnpm-audit, pack, smoke, the two snippets adapters, unclaimed and schema are the built-ins', () => {
    const builtins = ADAPTERS.filter((a) => a.builtin);
    expect(builtins.map((a) => a.name)).toEqual(['links', 'pnpm-audit', 'pack', 'smoke', 'snippets', 'snippets-dist', 'unclaimed', 'schema']);
  });

  test('the smoke slot is an opt-in wave-20 built-in on a node liveness probe (D9)', () => {
    expect(SLOTS.find((s) => s.name === 'smoke')?.optIn).toBe(true);
    expect(SLOTS.find((s) => s.name === 'smoke')?.order).toBe(20);
    const smoke = ADAPTERS.find((a) => a.name === 'smoke');
    expect(smoke?.slot).toBe('smoke');
    expect(smoke?.builtin).toBe('smoke');
    expect(smoke?.outputFile).toBe('smoke.json');
    expect(smoke?.devDeps).toEqual({});
    // Spawns a plain `node` (PM-agnostic, available everywhere) like `links`.
    expect(smoke?.command).toBe('node');
  });

  test('the pack slot is an opt-in wave-20 built-in on the npm/pnpm pack dry-run (D10)', () => {
    expect(SLOTS.find((s) => s.name === 'pack')?.optIn).toBe(true);
    expect(SLOTS.find((s) => s.name === 'pack')?.order).toBe(20);
    const pack = ADAPTERS.find((a) => a.name === 'pack');
    expect(pack?.slot).toBe('pack');
    expect(pack?.builtin).toBe('pack');
    expect(pack?.outputFile).toBe('pack.json');
    expect(pack?.devDeps).toEqual({});
    // The availability signature (`isAvailableUnder` reads command + args[0]).
    expect(pack?.command).toBe('pnpm');
    expect(pack?.args[0]).toBe('pack');
  });

  test('the prose slot is opt-in, filled by vale on its own config file alone (D3/D4)', () => {
    const prose = SLOTS.find((s) => s.name === 'prose');
    // Opt-in like format/dupes/health: adopting checkride never starts failing a
    // repo on the writing style it never signed up for.
    expect(prose?.optIn).toBe(true);
    expect(prose?.order).toBeUndefined();
    // Sits beside spell, its sibling: prose owns style, spell owns spelling.
    const names = SLOTS.map((s) => s.name);
    expect(names.indexOf('prose')).toBe(names.indexOf('spell') + 1);

    const vale = ADAPTERS.find((a) => a.name === 'vale');
    expect(vale?.slot).toBe('prose');
    expect(adapterNames('prose')).toEqual(['vale']);
    // Vale's own discovery names, but for `.vale` and `_vale`, which are as
    // often a directory — and no detectDeps, because vale hard-errors with no
    // config file rather than running configless (D4).
    expect(vale?.detect).toEqual(['.vale.ini', '_vale.ini', 'vale.ini']);
    expect(vale?.detectDeps).toBeUndefined();
    expect(vale?.outputFile).toBe('prose.json');
    // The exit code is the verdict — vale exits 1 iff error-severity alerts
    // exist, so no report verdict is registered for it (D6).
    expect(reportVerdict('vale')).toBeNull();
    expect(vale?.devDeps).toEqual({ '@vvago/vale': '3.25.1' });
  });

  test('the vale invocation pins --no-global, JSON output, and a trailing path (D9/D10)', () => {
    const args = ADAPTERS.find((a) => a.name === 'vale')?.args ?? [];
    // Without --no-global vale loads ~/.vale.ini and the verdict turns on the
    // machine, which is what docs/reliability.md forbids of a gate (D9).
    expect(args).toContain('--no-global');
    expect(args).toContain('--output=JSON');
    // The trailing `.` is not decoration: vale lints nothing without a path
    // argument, and paths are how a repo scopes the walk (D10).
    expect(args.at(-1)).toBe('.');
    expect(args).toEqual(['exec', 'vale', '--no-global', '--output=JSON', '.']);
  });

  test('D4 wave defaults: mutation runs single, build wave 10, publint/attw/pack/smoke share wave 20, the rest default to any', () => {
    expect(orderOf('mutation')).toBe('single');
    expect(orderOf('build')).toBe(10);
    expect(orderOf('publint')).toBe(20);
    expect(orderOf('attw')).toBe(20);
    expect(orderOf('pack')).toBe(20);
    expect(orderOf('smoke')).toBe(20);
    // The snippets slot itself stays 'any' (D4) — snippets-dist's wave 20 is an
    // adapter-level override, not a slot default (D12).
    expect(orderOf('snippets')).toBeUndefined();
    // Every other catalogue slot omits `order`, that is, defers to the 'any' default.
    const carriesOrder = new Set(['mutation', 'build', 'publint', 'attw', 'pack', 'smoke']);
    for (const slot of SLOTS) {
      if (!carriesOrder.has(slot.name)) expect(slot.order).toBeUndefined();
    }
  });

  test('snippets ships two adapters on one slot; only snippets-dist pins an adapter-level order (D12)', () => {
    const snippetAdapters = ADAPTERS.filter((a) => a.slot === 'snippets');
    expect(snippetAdapters.map((a) => a.name)).toEqual(['snippets', 'snippets-dist']);
    expect(snippetAdapters.find((a) => a.name === 'snippets')?.order).toBeUndefined();
    expect(snippetAdapters.find((a) => a.name === 'snippets-dist')?.order).toBe(20);
    // Every other adapter still carries no order override.
    for (const adapter of ADAPTERS) {
      if (adapter.name !== 'snippets-dist') expect(adapter.order).toBeUndefined();
    }
  });

  test('the build slot spawns the consumer build script, detected via scripts.build (D13/D18)', () => {
    expect(SLOTS.find((s) => s.name === 'build')?.optIn).toBe(true);
    const build = ADAPTERS.find((a) => a.name === 'build');
    expect(build?.slot).toBe('build');
    expect(build?.command).toBe('pnpm');
    expect(build?.args).toEqual(['run', 'build']);
    expect(build?.detect).toEqual([]);
    expect(build?.detectScript).toBe('build');
    expect(build?.devDeps).toEqual({});
  });

  test('detectDeps is populated only on the configless-capable adapters (D18)', () => {
    const withDeps = ADAPTERS.filter((a) => a.detectDeps !== undefined).map((a) => a.name);
    expect(withDeps).toEqual(['prettier', 'oxlint', 'knip', 'vitest', 'cspell', 'publint', 'attw']);
    // Most name their own package as the dependency signal; attw's package name
    // (@arethetypeswrong/cli) differs from its binary.
    const expected: Record<string, string[]> = {
      prettier: ['prettier'],
      oxlint: ['oxlint'],
      knip: ['knip'],
      vitest: ['vitest'],
      cspell: ['cspell'],
      publint: ['publint'],
      attw: ['@arethetypeswrong/cli'],
    };
    for (const name of withDeps) {
      expect(ADAPTERS.find((a) => a.name === name)?.detectDeps).toEqual(expected[name]);
    }
  });

  test('the stryker adapter ships uncapped (timeout: 0) — the one default among ADAPTERS (D4)', () => {
    expect(ADAPTERS.find((a) => a.name === 'stryker')?.timeout).toBe(0);
    // No other ts or repo row pins a timeout; the rest defer to the config/600s
    // default. The rust pack's cargo-mutants ships uncapped too (packs.test.ts).
    for (const adapter of ADAPTERS) {
      if (adapter.name !== 'stryker') expect(adapter.timeout).toBeUndefined();
    }
  });
});

describe('adapter timeout: 0 runs uncapped', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'checkride-timeout-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test('an adapter timeout of 0 beats and disables a shorter config cap', async () => {
    const result = await runChecks({
      cwd: dir, slots: [{ name: 'sleep' }], adapters: [sleeper({ timeout: 0 })],
      config: { timeout: 0.2 }, json: true, stdout: sink(), stderr: sink(),
    });
    expect(result.summary.checks[0]).toMatchObject({ ok: true, exit_code: 0 });
  }, 15_000);

  test('the same command IS killed when it inherits the short config cap (control)', async () => {
    const result = await runChecks({
      cwd: dir, slots: [{ name: 'sleep' }], adapters: [sleeper({})],
      config: { timeout: 0.2 }, json: true, stdout: sink(), stderr: sink(),
    });
    expect(result.summary.checks[0]).toMatchObject({ ok: false, exit_code: -1 });
  }, 15_000);
});
