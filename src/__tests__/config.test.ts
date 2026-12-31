import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import Ajv from 'ajv';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { ADAPTERS, SLOTS } from '../adapters.js';
import type { Adapter } from '../adapters.js';
import { runCli } from '../cli.js';
import type { CheckrideConfig, CustomCheck, ResolvedCheck, SlotConfig, UseConfig } from '../config.js';
import { CONFIG_KEYS, configSchemaUrl, configuredSlots, holdsLocalFile, loadConfig, loadConfigFile, resolveChecks } from '../config.js';
import { isRecord } from '../json.js';
import { PACKS } from '../packs/index.js';
import { schemaRulesProblem } from '../schema/index.js';
import { configProblem } from '../targets/index.js';

const never = (): boolean => false;

/** The first rule `config` breaks, with the `schema` module's rules for `schemas` handed to the targets module's, as a loader hands them. */
const held = (config: Record<string, unknown>): string | null => configProblem(config, { cwd: '/repo', layer: 'repo', schemas: schemaRulesProblem });

/** Whether the loader takes `ref` as a `schemas` rule's schema. */
const loads = (ref: string): boolean => schemaRulesProblem([{ files: ['a.json'], schema: ref }]) === null;
const present = (...files: string[]) => (f: string): boolean => files.includes(f);

type Manifest = { scripts: ReadonlySet<string>; deps: ReadonlySet<string> };
/** package.json signals for `detectScript`/`detectDeps` detection. */
const manifest = (opts: { scripts?: string[]; deps?: string[] } = {}): Manifest => ({
  scripts: new Set(opts.scripts ?? []),
  deps: new Set(opts.deps ?? []),
});
const NO_MANIFEST = manifest();

function resolveSlot(
  slotName: string,
  config: CheckrideConfig | null,
  fileExists: (f: string) => boolean,
  pkg: Manifest = NO_MANIFEST,
) {
  const slots = SLOTS.filter((s) => s.name === slotName);
  const [resolved] = resolveChecks({ slots, adapters: ADAPTERS, config, fileExists, manifest: pkg });
  if (!resolved) throw new Error(`no resolution for ${slotName}`);
  return resolved;
}

/** The tool `slot` resolves to in a repo that holds one file alone, for each of `files`. */
const toolsFor = (slot: string, files: readonly string[]): (string | undefined)[] => files.map((file) => resolveSlot(slot, null, present(file)).adapter?.name);

/** A config, or a pack's block of one, that says only what `lint` is. */
const picks = (lint: unknown): Record<string, unknown> => ({ checks: { lint } });

describe('detection (no config)', () => {
  test('picks the blessed adapter when its config file is present', () => {
    const r = resolveSlot('lint', null, present('.oxlintrc.json'));
    expect(r.adapter?.name).toBe('oxlint');
    expect(r.skip).toBeNull();
  });

  test('skips a slot with no detectable tool', () => {
    const r = resolveSlot('lint', null, never);
    expect(r.adapter).toBeNull();
    expect(r.skip).toBe('no tool detected for slot');
  });

  test('a built-in (empty detect) is always available', () => {
    const r = resolveSlot('links', null, never);
    expect(r.adapter?.name).toBe('links');
  });

  test('propagates opt-in from the slot catalogue', () => {
    const r = resolveSlot('mutation', null, never);
    expect(r.optIn).toBe(true);
    expect(r.skip).toBe('no tool detected for slot');
  });

  test('detection alone does not mark an opt-in slot explicit', () => {
    const r = resolveSlot('format', null, present('.prettierrc.json'));
    expect(r.adapter?.name).toBe('prettier');
    expect(r.explicit).toBeFalsy();
  });

  test('publint/attw stand down (skip, not fail) when their tool is not installed', () => {
    for (const slot of ['publint', 'attw']) {
      const r = resolveSlot(slot, null, never);
      expect(r.adapter).toBeNull();
      expect(r.skip).toBe('no tool detected for slot');
    }
  });

  test('publint/attw detect via their installed dependency', () => {
    const p = resolveSlot('publint', null, never, manifest({ deps: ['publint'] }));
    expect(p.adapter?.name).toBe('publint');
    expect(p.detectedBy).toBe('package.json: publint');
    const a = resolveSlot('attw', null, never, manifest({ deps: ['@arethetypeswrong/cli'] }));
    expect(a.adapter?.name).toBe('attw');
  });

  test('naming publint in config forces it to run even without the dep (explicit ask)', () => {
    const r = resolveSlot('publint', { checks: { publint: 'publint' } }, never);
    expect(r.adapter?.name).toBe('publint');
    expect(r.skip).toBeNull();
  });
});

describe('detection widening (detectScript / detectDeps — D18)', () => {
  test('build detects via scripts.build and names the signal', () => {
    const r = resolveSlot('build', null, never, manifest({ scripts: ['build'] }));
    expect(r.adapter?.name).toBe('build');
    expect(r.skip).toBeNull();
    expect(r.detectedBy).toBe('package.json: scripts.build');
  });

  test('an opted-in build with no build script stands down as a skip, never red', () => {
    const r = resolveSlot('build', null, never, manifest({ scripts: ['test'] }));
    expect(r.adapter).toBeNull();
    expect(r.skip).toBe("no 'build' script in package.json");
  });

  test('a build named explicitly in config still stands down when scriptless (preset-safe)', () => {
    const r = resolveSlot('build', { checks: { build: 'build' } }, never, manifest({ scripts: [] }));
    expect(r.adapter).toBeNull();
    expect(r.skip).toBe("no 'build' script in package.json");
    // …but runs when the script is present.
    const ok = resolveSlot('build', { checks: { build: 'build' } }, never, manifest({ scripts: ['build'] }));
    expect(ok.adapter?.name).toBe('build');
  });

  test('detectDeps activates a configless-capable slot when the package is installed', () => {
    const r = resolveSlot('lint', null, never, manifest({ deps: ['oxlint'] }));
    expect(r.adapter?.name).toBe('oxlint');
    expect(r.detectedBy).toBe('package.json: oxlint');
  });

  test('a detect file wins over (and is named ahead of) the dep signal', () => {
    const r = resolveSlot('lint', null, present('.oxlintrc.json'), manifest({ deps: ['oxlint'] }));
    expect(r.adapter?.name).toBe('oxlint');
    expect(r.detectedBy).toBe('.oxlintrc.json');
  });

  test('each config name a tool reads detects it, and one it never reads doesn’t', () => {
    const scripts = ['js', 'mjs', 'cjs', 'ts', 'mts', 'cts'];
    expect(new Set(toolsFor('lint', scripts.map((ext) => `eslint.config.${ext}`)))).toEqual(new Set(['eslint']));
    expect(new Set(toolsFor('test', [...scripts, 'json'].map((ext) => `jest.config.${ext}`)))).toEqual(new Set(['jest']));
    const stryker = ['stryker.config', 'stryker.conf'].flatMap((name) => ['js', 'mjs', 'cjs', 'json'].map((ext) => `${name}.${ext}`));
    expect(new Set(toolsFor('mutation', stryker))).toEqual(new Set(['stryker']));
    expect(new Set(toolsFor('test', scripts.map((ext) => `vitest.config.${ext}`)))).toEqual(new Set(['vitest']));
    const prettier = ['.prettierrc', 'prettier.config'].flatMap((name) => scripts.map((ext) => `${name}.${ext}`));
    expect(new Set(toolsFor('format', prettier))).toEqual(new Set(['prettier']));
    const cspell = ['cspell', '.cspell', 'cspell.config', '.cspell.config'].flatMap((name) => ['json', 'jsonc', 'yaml', 'yml'].map((ext) => `${name}.${ext}`));
    const cspellScripts = ['cspell.config', '.cspell.config'].flatMap((name) => ['toml', ...scripts].map((ext) => `${name}.${ext}`));
    expect(new Set(toolsFor('spell', [...cspell, ...cspellScripts]))).toEqual(new Set(['cspell']));
    expect(toolsFor('dead', ['.fallowrc.json', '.fallowrc.jsonc', '.fallow.toml', '.knip.jsonc', 'knip.ts'])).toEqual(['fallow', 'fallow', 'fallow', 'knip', 'knip']);
    // oxlint reads its config as TypeScript, and passes over the other scripts.
    expect(toolsFor('lint', ['.oxlintrc.jsonc', 'oxlint.config.ts', 'oxlint.config.mts', 'oxlint.config.js'])).toEqual(['oxlint', 'oxlint', 'oxlint', undefined]);
    // markdownlint-cli2 reads .jsonc, .yaml, .cjs and .mjs, and passes over .json.
    expect(toolsFor('docs', ['.markdownlint-cli2.jsonc', '.markdownlint-cli2.json'])).toEqual(['markdownlint-cli2', undefined]);
  });

  test('neither a detect file nor a dep leaves the slot undetected', () => {
    const r = resolveSlot('lint', null, never, manifest({ deps: ['unrelated'] }));
    expect(r.adapter).toBeNull();
    expect(r.skip).toBe('no tool detected for slot');
  });

  test('a signal-free adapter (built-in) stays always-available regardless of manifest', () => {
    const r = resolveSlot('links', null, never, NO_MANIFEST);
    expect(r.adapter?.name).toBe('links');
    // "always available" is not surfaced as a detection signal.
    expect(r.detectedBy).toBeUndefined();
  });
});

/** The provenance fields of one resolved check. */
function provenance(r: ResolvedCheck): { origin: ResolvedCheck['origin']; detectedBy: string | undefined } {
  return { origin: r.origin, detectedBy: r.detectedBy };
}

describe('provenance (origin and detectedBy per resolution arm, S21)', () => {
  test('a detect file names itself', () => {
    const r = resolveSlot('lint', null, present('.oxlintrc.json'), manifest({ deps: ['oxlint'] }));
    expect(provenance(r)).toEqual({ origin: 'detected', detectedBy: '.oxlintrc.json' });
  });

  test('a dependency signal names package.json and the dep', () => {
    const r = resolveSlot('lint', null, never, manifest({ deps: ['oxlint'] }));
    expect(provenance(r)).toEqual({ origin: 'detected', detectedBy: 'package.json: oxlint' });
  });

  test('a script signal names package.json and the script', () => {
    const r = resolveSlot('build', null, never, manifest({ scripts: ['build'] }));
    expect(provenance(r)).toEqual({ origin: 'detected', detectedBy: 'package.json: scripts.build' });
  });

  test('a signal-free adapter is built-in, with no signal to name', () => {
    const r = resolveSlot('links', null, never);
    expect(provenance(r)).toEqual({ origin: 'built-in', detectedBy: undefined });
  });

  test('every config arm is config: a name, a { use } entry, a { command } entry and an opt-in-only entry', () => {
    const entries: Record<string, SlotConfig> = {
      name: 'oxlint',
      use: { use: 'oxlint', args: ['lint'] },
      command: { command: 'node', args: ['lint.js'] },
      configuredNotOptedIn: { use: 'oxlint', optIn: true },
    };
    for (const [arm, entry] of Object.entries(entries)) {
      // A detect file is present too, so config has to beat detection to read `config`.
      const r = resolveSlot('lint', { checks: { lint: entry } }, present('.oxlintrc.json'));
      expect(provenance(r), arm).toEqual({ origin: 'config', detectedBy: undefined });
    }
  });

  test('a config-only custom check is custom', () => {
    const resolved = resolveChecks({
      slots: [],
      adapters: ADAPTERS,
      config: { checks: { licenses: { command: 'node', args: ['licenses.js'] } } },
      fileExists: never,
    });
    expect(resolved.map((r) => [r.slot, r.origin])).toEqual([['licenses', 'custom']]);
  });

  test('a check that resolved to no adapter carries no provenance', () => {
    const skips = [
      resolveSlot('lint', null, never),
      resolveSlot('lint', { checks: { lint: false } }, present('.oxlintrc.json')),
      resolveSlot('lint', { checks: { lint: 'nope' } }, never),
      // Named in config, then stood down for want of its script.
      resolveSlot('build', { checks: { build: 'build' } }, never, manifest({ scripts: [] })),
    ];
    for (const r of skips) {
      expect(r.adapter).toBeNull();
      expect(r).not.toHaveProperty('origin');
      expect(r).not.toHaveProperty('detectedBy');
    }
    const [custom] = resolveChecks({
      slots: [],
      adapters: ADAPTERS,
      config: { checks: { gated: { command: 'node', detect: ['gated.json'] } } },
      fileExists: never,
    });
    expect(custom?.skip).toBe('no detect file present');
    expect(custom).not.toHaveProperty('origin');
  });
});

describe('config resolution', () => {
  test('false disables the slot even when a tool is present', () => {
    const r = resolveSlot('lint', { checks: { lint: false } }, present('.oxlintrc.json'));
    expect(r.skip).toBe('disabled in checkride.config.json');
  });

  test('a string selects an adapter, beating detection', () => {
    const r = resolveSlot('lint', { checks: { lint: 'oxlint' } }, never);
    expect(r.adapter?.name).toBe('oxlint');
  });

  test('an adapter another slot lists writes files of the slot that names it, its report among them', () => {
    const config: CheckrideConfig = { checks: { lint: 'oxlint', format: 'biome', docs: { use: 'links', exclude: ['drafts/**'] } } };
    expect(resolveSlot('lint', config, never).adapter).toMatchObject({ slot: 'lint', outputFile: 'lint.json' });
    expect(resolveSlot('format', config, never).adapter).toMatchObject({ name: 'biome', slot: 'format', outputFile: 'format.json' });
    // Its options stay the tool's own, and an `outputFile` the entry gives stands.
    expect(resolveSlot('docs', config, never).adapter).toMatchObject({ slot: 'docs', outputFile: 'docs.json', options: { links: { exclude: ['drafts/**'] } } });
    expect(resolveSlot('format', { checks: { format: { use: 'biome', outputFile: 'lint-report.json' } } }, never).adapter?.outputFile).toBe('lint-report.json');
  });

  test('an unknown adapter name is skipped with a reason', () => {
    const r = resolveSlot('lint', { checks: { lint: 'no-such-linter' } }, never);
    expect(r.adapter).toBeNull();
    expect(r.skip).toContain("'no-such-linter' is not in the registry");
  });

  test('{ use } applies overrides on top of the adapter', () => {
    const r = resolveSlot(
      'test',
      { checks: { test: { use: 'vitest', changedArgs: ['--changed', 'main'] } } },
      never,
    );
    expect(r.adapter?.name).toBe('vitest');
    expect(r.adapter?.changedArgs).toEqual(['--changed', 'main']);
  });

  test('{ use } overrides exactly the provided fields, keeping the rest', () => {
    const full = resolveSlot(
      'test',
      {
        checks: {
          test: {
            use: 'vitest',
            command: 'bun', args: ['x'], outputFile: 'o.json',
            changedArgs: ['c'], fixArgs: ['f'], description: 'D',
          },
        },
      },
      never,
    );
    expect(full.adapter).toMatchObject({
      command: 'bun', args: ['x'], outputFile: 'o.json',
      changedArgs: ['c'], fixArgs: ['f'], description: 'D',
    });

    const partial = resolveSlot('test', { checks: { test: { use: 'vitest' } } }, never);
    expect(partial.adapter?.command).toBe('pnpm');
    expect(partial.adapter?.description).toBe('Vitest tests with coverage');
    expect(partial.adapter?.args).toContain('vitest');
  });

  test('{ use } carries a timeout override onto the adapter', () => {
    const r = resolveSlot('test', { checks: { test: { use: 'vitest', timeout: 30 } } }, never);
    expect(r.adapter?.timeout).toBe(30);
  });

  test('a custom check carries its timeout', () => {
    const r = resolveSlot('lint', { checks: { lint: { command: 'node', args: ['x'], timeout: 5 } } }, never);
    expect(r.adapter?.timeout).toBe(5);
  });

  test('{ command } custom check fills defaults and respects overrides', () => {
    const withDefaults = resolveSlot('lint', { checks: { lint: { command: 'node', args: ['x.mjs'] } } }, never);
    expect(withDefaults.adapter).toMatchObject({
      command: 'node', name: 'custom:lint', description: 'Custom lint check', args: ['x.mjs'], outputFile: null,
    });
    expect(withDefaults.adapter?.changedArgs).toBeUndefined();

    const over = resolveSlot(
      'lint',
      {
        checks: {
          lint: {
            command: 'node', name: 'lic', description: 'D',
            args: ['a'], outputFile: 'o.json', changedArgs: ['c'], fixArgs: ['f'],
          },
        },
      },
      never,
    );
    expect(over.adapter).toMatchObject({
      name: 'lic', description: 'D', args: ['a'], outputFile: 'o.json', changedArgs: ['c'], fixArgs: ['f'],
    });
  });

  test('exposes the config type surface', () => {
    const disabled: SlotConfig = false;
    const custom: CustomCheck = { command: 'node', args: ['check-licenses.mjs'] };
    const use: UseConfig = { use: 'vitest', changedArgs: ['--changed', 'main'] };
    expect([disabled, custom.command, use.use]).toEqual([false, 'node', 'vitest']);
  });

  test('naming an opt-in slot marks it explicit (opts it into the default run)', () => {
    const r = resolveSlot('format', { checks: { format: 'prettier' } }, never);
    expect(r.adapter?.name).toBe('prettier');
    expect(r.optIn).toBe(true);
    expect(r.explicit).toBe(true);
  });

  test('optIn:true configures an opt-in slot without opting it in (clears explicit)', () => {
    const r = resolveSlot(
      'attw',
      { checks: { attw: { use: 'attw', optIn: true } } },
      never,
    );
    expect(r.adapter?.name).toBe('attw');
    expect(r.optIn).toBe(true);
    expect(r.explicit).toBe(false);
  });

  test('optIn:false forces a named opt-in slot into the default run', () => {
    const r = resolveSlot(
      'format',
      { checks: { format: { use: 'prettier', optIn: false } } },
      never,
    );
    expect(r.optIn).toBe(false);
    expect(r.explicit).toBe(true);
  });

  test('optIn:true demotes a normally-default slot to full-sweep-only', () => {
    const r = resolveSlot('lint', { checks: { lint: { use: 'oxlint', optIn: true } } }, present('.oxlintrc.json'));
    expect(r.adapter?.name).toBe('oxlint');
    expect(r.optIn).toBe(true);
    expect(r.explicit).toBe(false);
  });

  test('a custom check with optIn:true is held out of the default run', () => {
    const resolved = resolveChecks({
      slots: SLOTS,
      adapters: ADAPTERS,
      config: { checks: { integration: { command: 'node', args: ['it.mjs'], optIn: true } } },
      fileExists: never,
    });
    const integration = resolved.find((r) => r.slot === 'integration');
    expect(integration?.adapter?.command).toBe('node');
    expect(integration?.optIn).toBe(true);
    expect(integration?.explicit).toBeFalsy();
  });

  test('a non-boolean optIn is a friendly config error', () => {
    expect(() =>
      resolveSlot('attw', { checks: { attw: { use: 'attw', optIn: 'yes' } as unknown as UseConfig } }, never),
    ).toThrow(/'attw' optIn must be a boolean/);
  });

  test('attw profile appends --profile <name> to the invocation', () => {
    const r = resolveSlot('attw', { checks: { attw: { use: 'attw', profile: 'esm-only' } } }, never);
    expect(r.adapter?.args).toEqual(['exec', 'attw', '--pack', '.', '--format', 'json', '--profile', 'esm-only']);
  });

  test('attw profile appends to overridden args too', () => {
    const r = resolveSlot(
      'attw',
      { checks: { attw: { use: 'attw', args: ['exec', 'attw', '--pack', '.'], profile: 'node16' } } },
      never,
    );
    expect(r.adapter?.args).toEqual(['exec', 'attw', '--pack', '.', '--profile', 'node16']);
  });

  test('profile is a no-op on a non-attw slot', () => {
    const r = resolveSlot('lint', { checks: { lint: { use: 'oxlint', profile: 'esm-only' } } }, present('.oxlintrc.json'));
    expect(r.adapter?.args).toEqual(['exec', 'oxlint', '--type-aware', '--format=json']);
  });

  test('a non-string profile is a friendly config error', () => {
    expect(() =>
      resolveSlot('attw', { checks: { attw: { use: 'attw', profile: 7 } as unknown as UseConfig } }, never),
    ).toThrow(/'attw' profile must be a string/);
  });

  test('prose exemplars is carried onto the adapter', () => {
    const r = resolveSlot('prose', { checks: { prose: { use: 'vale', exemplars: 'docs/voice' } } }, never);
    expect(r.adapter?.name).toBe('vale');
    expect(r.adapter?.options?.prose?.exemplars).toBe('docs/voice');
  });

  test('exemplars is a no-op on a non-prose slot', () => {
    const r = resolveSlot(
      'lint',
      { checks: { lint: { use: 'oxlint', exemplars: 'docs/voice' } } },
      present('.oxlintrc.json'),
    );
    expect(r.adapter?.options).toBeUndefined();
  });

  test('a non-string exemplars is a friendly config error', () => {
    expect(() =>
      resolveSlot('prose', { checks: { prose: { use: 'vale', exemplars: 7 } as unknown as UseConfig } }, never),
    ).toThrow(/'prose' exemplars must be a string/);
  });

  test.each(['/etc', 'C:\\Users\\voice', 'C:/Users/voice', 'C:voice', '\\\\server\\share\\voice', '\\voice'])('an absolute prose exemplars path is a config error: %s', (exemplars) => {
    expect(() => resolveSlot('prose', { checks: { prose: { use: 'vale', exemplars } } }, never)).toThrow(
      `invalid checkride.config.json: 'prose' exemplars ${JSON.stringify(exemplars)} is absolute: give it relative to the repo root`,
    );
  });

  test.each(['..', '../voice', 'docs/../../voice', 'docs\\..\\..\\voice', './../voice', 'a/b/../../../voice'])('a prose exemplars path that climbs out of the repo is a config error: %s', (exemplars) => {
    expect(() => resolveSlot('prose', { checks: { prose: { use: 'vale', exemplars } } }, never)).toThrow(
      `invalid checkride.config.json: 'prose' exemplars ${JSON.stringify(exemplars)} leaves the repository: it is read from the repo root, so name a directory inside the repo`,
    );
  });

  test.each(['docs/../voice', 'docs/voice/../voice', './docs/./voice', 'a/b/../../docs'])('a .. that stays inside the repo loads, and the read holds it to its real path: %s', (exemplars) => {
    expect(resolveSlot('prose', { checks: { prose: { use: 'vale', exemplars } } }, never).adapter?.options?.prose?.exemplars).toBe(exemplars);
  });

  test('a name with dots in it is no .. segment', () => {
    const r = resolveSlot('prose', { checks: { prose: { use: 'vale', exemplars: 'docs/voice..v2' } } }, never);
    expect(r.adapter?.options?.prose?.exemplars).toBe('docs/voice..v2');
  });

  test('links exclude and allowlist are carried onto the adapter', () => {
    const r = resolveSlot(
      'links',
      { checks: { links: { use: 'links', exclude: ['docs', '.ridgeline'], allowlist: ['^foo/'] } } },
      never,
    );
    expect(r.adapter?.options).toEqual({ links: { exclude: ['docs', '.ridgeline'], allowlist: ['^foo/'] } });
  });

  test('links exclude and allowlist are validated but not carried on a non-links slot', () => {
    const r = resolveSlot(
      'lint',
      { checks: { lint: { use: 'oxlint', exclude: ['docs'], allowlist: ['^foo/'] } } },
      present('.oxlintrc.json'),
    );
    expect(r.adapter?.options).toBeUndefined();
    expect(() =>
      resolveSlot('lint', { checks: { lint: { use: 'oxlint', allowlist: ['('] } } }, present('.oxlintrc.json')),
    ).toThrow(/'lint' allowlist entry "\(" is not a valid regular expression/);
  });

  test('a non-array links exclude is a friendly config error', () => {
    expect(() =>
      resolveSlot('links', { checks: { links: { use: 'links', exclude: 'docs' } as unknown as UseConfig } }, never),
    ).toThrow(/'links' exclude must be an array of strings/);
  });

  test('an invalid allowlist regex is a friendly config error', () => {
    expect(() =>
      resolveSlot('links', { checks: { links: { use: 'links', allowlist: ['('] } } }, never),
    ).toThrow(/allowlist entry "\(" is not a valid regular expression/);
  });

  test('a custom check on a non-catalogue name is appended', () => {
    const resolved = resolveChecks({
      slots: SLOTS,
      adapters: ADAPTERS,
      config: { checks: { licenses: { command: 'node', args: ['check-licenses.mjs'] } } },
      fileExists: never,
    });
    const licenses = resolved.find((r) => r.slot === 'licenses');
    expect(licenses?.adapter?.command).toBe('node');
    expect(licenses?.optIn).toBe(false);
  });

  test('a custom check with no order defaults to the "any" wave, not last (D2)', () => {
    const resolved = resolveChecks({
      slots: SLOTS,
      adapters: ADAPTERS,
      config: { checks: { licenses: { command: 'node', args: ['x.mjs'] } } },
      fileExists: never,
    });
    const licenses = resolved.find((r) => r.slot === 'licenses');
    expect(licenses?.order).toBe('any');
    const names = resolved.map((r) => r.slot);
    const at = names.indexOf('licenses');
    // In the 'any' group: after the plain catalogue members (for example spell), but
    // ahead of the wave-20 artifact slots and the 'single' mutation.
    expect(at).toBeGreaterThan(names.indexOf('spell'));
    expect(at).toBeLessThan(names.indexOf('publint'));
    expect(at).toBeLessThan(names.indexOf('attw'));
    expect(at).toBeLessThan(names.indexOf('mutation'));
  });

  test('order:last restores the pre-wave trailing placement', () => {
    const resolved = resolveChecks({
      slots: SLOTS,
      adapters: ADAPTERS,
      config: { checks: { licenses: { command: 'node', args: ['x.mjs'], order: 'last' } } },
      fileExists: never,
    });
    expect(resolved.at(-1)?.slot).toBe('licenses');
  });

  test('order:first runs a custom check ahead of every catalogue slot', () => {
    const resolved = resolveChecks({
      slots: SLOTS,
      adapters: ADAPTERS,
      config: { checks: { tidy: { command: 'biome', args: ['format', '--write'], order: 'first' } } },
      fileExists: never,
    });
    expect(resolved[0]?.slot).toBe('tidy');
    expect(resolved.findIndex((r) => r.slot === 'tidy'))
      .toBeLessThan(resolved.findIndex((r) => r.slot === SLOTS[0]?.name));
  });

  test('order:first leads and order:last trails, around the catalogue', () => {
    const resolved = resolveChecks({
      slots: SLOTS,
      adapters: ADAPTERS,
      config: {
        checks: {
          tidy: { command: 'biome', args: ['format', '--write'], order: 'first' },
          licenses: { command: 'node', args: ['x.mjs'], order: 'last' },
        },
      },
      fileExists: never,
    });
    const names = resolved.map((r) => r.slot);
    expect(names[0]).toBe('tidy');
    expect(names.at(-1)).toBe('licenses');
  });

  test('custom checks preserve config key order within a group', () => {
    const resolved = resolveChecks({
      slots: SLOTS,
      adapters: ADAPTERS,
      config: {
        checks: {
          tidy: { command: 'a', order: 'first' },
          notice: { command: 'b', order: 'first' },
        },
      },
      fileExists: never,
    });
    const firsts = resolved.slice(0, 2).map((r) => r.slot);
    expect(firsts).toEqual(['tidy', 'notice']);
  });

  test('a custom check with detect is skipped when no marker file is present', () => {
    const resolved = resolveChecks({
      slots: SLOTS,
      adapters: ADAPTERS,
      config: { checks: { licenses: { command: 'node', args: ['x.mjs'], detect: ['foo.config.js'] } } },
      fileExists: never,
    });
    const licenses = resolved.find((r) => r.slot === 'licenses');
    expect(licenses?.adapter).toBeNull();
    expect(licenses?.skip).toBe('no detect file present');
  });

  test('one with optIn: true stays out of the default run when its marker file is absent too', () => {
    const resolved = resolveChecks({
      slots: SLOTS,
      adapters: ADAPTERS,
      config: { checks: { licenses: { command: 'node', detect: ['foo.config.js'], optIn: true } } },
      fileExists: never,
    });
    expect(resolved.find((r) => r.slot === 'licenses')).toMatchObject({ skip: 'no detect file present', optIn: true });
  });

  test('a custom check with detect is active when a marker file is present', () => {
    const resolved = resolveChecks({
      slots: SLOTS,
      adapters: ADAPTERS,
      config: { checks: { licenses: { command: 'node', args: ['x.mjs'], detect: ['foo.config.js'] } } },
      fileExists: present('foo.config.js'),
    });
    const licenses = resolved.find((r) => r.slot === 'licenses');
    expect(licenses?.skip).toBeNull();
    expect(licenses?.adapter?.command).toBe('node');
  });

  test('detect does not gate a custom check that fills a catalogue slot', () => {
    const r = resolveSlot(
      'lint',
      { checks: { lint: { command: 'node', args: ['x'], detect: ['foo.config.js'] } } },
      never,
    );
    expect(r.skip).toBeNull();
    expect(r.adapter?.command).toBe('node');
  });
});

/**
 * oxlint's `--type-aware` runs tsgolint, which the repo installs as
 * `oxlint-tsgolint`. Where no package.json from the check up to the repo root
 * declares it, the check runs oxlint without the flag rather than fail on
 * every run (`flagDeps`).
 */
describe('flagDeps: an argument whose package nothing declares', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-flagdeps-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  /** Write `path`'s package.json declaring `devDependencies`. */
  const pkg = async (path: string, deps: Record<string, string>): Promise<void> => {
    await mkdir(join(dir, path), { recursive: true });
    await writeFile(join(dir, path, 'package.json'), JSON.stringify({ name: 'x', devDependencies: deps }));
  };
  const lint = (config: CheckrideConfig | null = null): Adapter | null | undefined =>
    resolveChecks({ slots: SLOTS, adapters: ADAPTERS, config, cwd: dir }).find((c) => c.slot === 'lint')?.adapter;

  test('a repo that declares no oxlint-tsgolint runs and fixes with plain oxlint', async () => {
    await pkg('.', { oxlint: '1.87.0' });
    expect(lint()).toMatchObject({ args: ['exec', 'oxlint', '--format=json'], fixArgs: ['exec', 'oxlint', '--fix'] });
    expect(lint({ checks: { lint: 'oxlint' } })?.args).toEqual(['exec', 'oxlint', '--format=json']);
  });

  test('declaring oxlint-tsgolint keeps --type-aware', async () => {
    await pkg('.', { oxlint: '1.87.0', 'oxlint-tsgolint': '7.0.2003' });
    expect(lint()).toMatchObject({ args: ['exec', 'oxlint', '--type-aware', '--format=json'], fixArgs: ['exec', 'oxlint', '--type-aware', '--fix'] });
  });

  test('a workspace root’s declaration counts for a target below it', async () => {
    await pkg('.', { 'oxlint-tsgolint': '7.0.2003' });
    await pkg('apps/web', { oxlint: '1.87.0' });
    const checks = resolveChecks({ slots: SLOTS, adapters: ADAPTERS, config: { targets: { web: { lang: 'ts', root: 'apps/web' } } }, cwd: dir });
    expect(checks.find((c) => c.slot === 'lint')?.adapter?.args).toEqual(['exec', 'oxlint', '--type-aware', '--format=json']);
  });

  test('an entry’s own args run as written, and the arrays it leaves to the row still drop the flag', async () => {
    await pkg('.', { oxlint: '1.87.0' });
    const args = ['exec', 'oxlint', '--type-aware', '--format=json'];
    expect(lint({ checks: { lint: { use: 'oxlint', args } } })).toMatchObject({ args, fixArgs: ['exec', 'oxlint', '--fix'] });
  });

  test('with no package.json to read, the row runs as written', async () => {
    await writeFile(join(dir, '.oxlintrc.json'), '{}');
    expect(lint()?.args).toEqual(['exec', 'oxlint', '--type-aware', '--format=json']);
  });

  test('declaring tsrs, which oxlint 1.94.0 also runs, keeps --type-aware', async () => {
    await pkg('.', { oxlint: '1.94.0', tsrs: '1.0.0' });
    expect(lint()?.args).toEqual(['exec', 'oxlint', '--type-aware', '--format=json']);
  });

  test('a check that runs without the flag says so in its description, and carries the note doctor prints', async () => {
    await pkg('.', { oxlint: '1.94.0' });
    expect(lint()).toMatchObject({ description: 'Oxlint, without type-aware rules', flagNote: expect.stringContaining('Runs without `--type-aware`') });
    // An entry's own args that leave the flag out read the same, whatever is declared.
    await pkg('.', { oxlint: '1.94.0', 'oxlint-tsgolint': '7.0.2007' });
    expect(lint({ checks: { lint: { use: 'oxlint', args: ['exec', 'oxlint', '--format=json'] } } })?.description).toBe('Oxlint, without type-aware rules');
  });

  test('a check that runs with the flag reads as the row does, an entry that names a dropped flag included', async () => {
    await pkg('.', { oxlint: '1.94.0', 'oxlint-tsgolint': '7.0.2007' });
    expect(lint()?.description).toBe('Oxlint, type-aware with oxlint-tsgolint');
    expect(lint()?.flagNote).toBeUndefined();
    await pkg('.', { oxlint: '1.94.0' });
    const named = lint({ checks: { lint: { use: 'oxlint', args: ['exec', 'oxlint', '--type-aware', '--format=json'] } } });
    expect(named?.description).toBe('Oxlint, type-aware with oxlint-tsgolint');
    expect(named?.flagNote).toBeUndefined();
  });

  test('a description the entry sets stands, and the note still rides along', async () => {
    await pkg('.', { oxlint: '1.94.0' });
    expect(lint({ checks: { lint: { use: 'oxlint', description: 'Lint' } } })).toMatchObject({ description: 'Lint', flagNote: expect.stringContaining('type-aware rules are off') });
  });
});

/**
 * fallow 4 renamed the commands two of its rows run. A check runs the names its
 * own copy answers to: the one installed, or, with nothing installed, the
 * lowest its package.json admits (`fromMajor`).
 */
describe('fromMajor: the arguments a later major of a tool takes', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-frommajor-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const V3 = ['exec', 'fallow', 'dupes', '--format', 'json', '--quiet'];
  const V4 = ['exec', 'fallow', 'duplication', '--format', 'json', '--quiet'];

  /** Write `path`'s package.json, asking for fallow at `range`. */
  const declares = async (path: string, range: string): Promise<void> => {
    await mkdir(join(dir, path), { recursive: true });
    await writeFile(join(dir, path, 'package.json'), JSON.stringify({ name: 'x', devDependencies: { fallow: range } }));
  };
  /** Install fallow at `version` under `path`. */
  const installs = async (path: string, version: string): Promise<void> => {
    const at = join(dir, path, 'node_modules', 'fallow');
    await mkdir(at, { recursive: true });
    await writeFile(join(at, 'package.json'), JSON.stringify({ name: 'fallow', version }));
  };
  const resolved = (slot: string, config: CheckrideConfig | null = { checks: { dupes: 'fallow' } }): Adapter | null | undefined =>
    resolveChecks({ slots: SLOTS, adapters: ADAPTERS, config, cwd: dir }).find((c) => c.slot === slot)?.adapter;

  test.each([
    ['3.59.1', V3],
    ['4.0.0', V4],
    ['4.1.0', V4],
    ['5.0.0', V4],
  ])('an installed fallow %s runs %j, whatever range asked for it', async (version, args) => {
    await declares('.', '*');
    await installs('.', version);
    expect(resolved('dupes')?.args).toEqual(args);
  });

  test('`dead` asks fallow 4 for its architecture analysis too, where the cycles and boundaries went, and `health` reads the same on both', async () => {
    const both: CheckrideConfig = { checks: { dead: 'fallow', health: 'fallow' } };
    await installs('.', '3.59.1');
    const before = { dead: resolved('dead', both), health: resolved('health', both) };
    expect(before.dead?.args).toEqual(['exec', 'fallow', 'dead-code', '--format', 'json', '--quiet']);
    await installs('.', '4.1.0');
    expect(resolved('dead', both)).toEqual({ ...before.dead, args: ['exec', 'fallow', '--only-analyses', 'dead-code,architecture', '--format', 'json', '--quiet'] });
    expect(resolved('health', both)).toEqual(before.health);
  });

  test.each([
    ['^4.0.0', V4],
    ['4.1.0', V4],
    ['>=3.40.0', V3],
    ['^3.59.1 || ^4.0.0', V3],
    ['catalog:', V3],
    ['latest', V3],
    ['workspace:*', V3],
  ])('with nothing installed, %s reads as the lowest release it admits, and one that names none as the row', async (range, args) => {
    await declares('.', range);
    expect(resolved('dupes')?.args).toEqual(args);
  });

  test('a repo with no package.json and nothing installed runs the row as written', () => {
    expect(resolved('dupes')?.args).toEqual(V3);
  });

  test('a target runs the copy nearest it: its own, else the one the workspace root installed', async () => {
    await declares('.', '^3.59.1');
    await installs('.', '3.59.1');
    await declares('apps/old', '^3.59.1');
    await declares('apps/new', '^4.1.0');
    await installs('apps/new', '4.1.0');
    const checksOf = { dupes: 'fallow' };
    const config: CheckrideConfig = { targets: { old: { lang: 'ts', root: 'apps/old', checks: checksOf }, new: { lang: 'ts', root: 'apps/new', checks: checksOf } } };
    const checks = resolveChecks({ slots: SLOTS, adapters: ADAPTERS, config, cwd: dir });
    const argsOf = (target: string): readonly string[] | undefined => checks.find((c) => c.slot === 'dupes' && c.target === target)?.adapter?.args;
    expect(argsOf('old')).toEqual(V3);
    expect(argsOf('new')).toEqual(V4);
  });

  test('an entry’s own args run as written on either major', async () => {
    await installs('.', '4.1.0');
    const args = ['exec', 'fallow', 'dead-code', '--format', 'json', '--quiet', '--production'];
    expect(resolved('dead', { checks: { dead: { use: 'fallow', args } } })?.args).toEqual(args);
  });
});

describe('effective order (precedence: config > adapter > slot > any)', () => {
  const orderedAdapter: Adapter = {
    name: 'tool', slot: 'lint', description: 'ordered tool', detect: [],
    command: 'x', args: [], outputFile: null, order: 7, devDeps: {},
  };

  test('omitted at every level resolves to any', () => {
    expect(resolveSlot('lint', { checks: { lint: 'oxlint' } }, never).order).toBe('any');
  });

  test('the slot default applies when nothing overrides it', () => {
    expect(resolveSlot('mutation', { checks: { mutation: 'stryker' } }, never).order).toBe('single');
    expect(resolveSlot('publint', { checks: { publint: 'publint' } }, never).order).toBe(20);
  });

  test('an adapter order beats the slot default', () => {
    // `detect: []` makes the adapter always available, so detection picks it.
    const [r] = resolveChecks({
      slots: [{ name: 'lint', order: 3 }],
      adapters: [orderedAdapter],
      config: null,
      fileExists: () => true,
    });
    expect(r?.order).toBe(7);
  });

  test('a config order beats both the adapter and the slot', () => {
    const [r] = resolveChecks({
      slots: [{ name: 'lint', order: 3 }],
      adapters: [orderedAdapter],
      config: { checks: { lint: { use: 'tool', order: 'first' } } },
      fileExists: never,
    });
    expect(r?.order).toBe('first');
  });

  test('a custom check carries its config order, else defaults to any', () => {
    expect(resolveSlot('lint', { checks: { lint: { command: 'node', order: 5 } } }, never).order).toBe(5);
    expect(resolveSlot('lint', { checks: { lint: { command: 'node' } } }, never).order).toBe('any');
  });
});

describe('group sort (D1 sequence)', () => {
  test('numeric waves sort ascending, decimals sequencing within a wave', () => {
    const resolved = resolveChecks({
      slots: SLOTS,
      adapters: ADAPTERS,
      config: {
        checks: {
          w2: { command: 'x', order: 2 },
          w1b: { command: 'x', order: 1.2 },
          w1a: { command: 'x', order: 1 },
        },
      },
      fileExists: never,
    });
    const names = resolved.map((r) => r.slot);
    expect(names.indexOf('w1a')).toBeLessThan(names.indexOf('w1b'));
    expect(names.indexOf('w1b')).toBeLessThan(names.indexOf('w2'));
  });

  test('duplicate numeric values share one wave, preserving config-key order', () => {
    const resolved = resolveChecks({
      slots: SLOTS,
      adapters: ADAPTERS,
      config: { checks: { a: { command: 'x', order: 5 }, b: { command: 'x', order: 5 } } },
      fileExists: never,
    });
    const names = resolved.map((r) => r.slot);
    // Same wave, adjacent, first-configured first: nothing sorts between them.
    expect(names.indexOf('b') - names.indexOf('a')).toBe(1);
  });

  test('the full sequence is firsts, the numeric line, singles, lasts', () => {
    const resolved = resolveChecks({
      slots: SLOTS,
      adapters: ADAPTERS,
      config: {
        checks: {
          lead: { command: 'x', order: 'first' },
          wave: { command: 'x', order: 10 },
          solo: { command: 'x', order: 'single' },
          trail: { command: 'x', order: 'last' },
        },
      },
      fileExists: never,
    });
    const names = resolved.map((r) => r.slot);
    expect(names[0]).toBe('lead');
    expect(names.indexOf('lead')).toBeLessThan(names.indexOf('wave'));
    expect(names.indexOf('wave')).toBeLessThan(names.indexOf('solo'));
    expect(names.indexOf('solo')).toBeLessThan(names.indexOf('trail'));
    expect(names.at(-1)).toBe('trail');
  });

  test("'middle' schedules in the main group, ahead of numeric waves and singles", () => {
    const resolved = resolveChecks({
      slots: SLOTS,
      adapters: ADAPTERS,
      config: { checks: { mid: { command: 'x', order: 'middle' } } },
      fileExists: never,
    });
    const names = resolved.map((r) => r.slot);
    expect(names.indexOf('mid')).toBeLessThan(names.indexOf('publint'));
    expect(names.indexOf('mid')).toBeLessThan(names.indexOf('mutation'));
  });
});

describe('order validation', () => {
  test('a non-keyword string order is a friendly config error', () => {
    expect(() =>
      resolveSlot(
        'test',
        { checks: { test: { use: 'vitest', order: 'sideways' } } } as unknown as CheckrideConfig,
        never,
      ),
    ).toThrow(/invalid checkride\.config\.json: .*order must be/);
  });

  test('a non-finite numeric order is rejected', () => {
    expect(() =>
      resolveSlot(
        'lint',
        { checks: { lint: { command: 'node', order: Number.POSITIVE_INFINITY } } },
        never,
      ),
    ).toThrow(/order must be/);
  });

  test('a non-number, non-string order is rejected', () => {
    expect(() =>
      resolveSlot(
        'lint',
        { checks: { lint: { command: 'node', order: true } } } as unknown as CheckrideConfig,
        never,
      ),
    ).toThrow(/order must be/);
  });
});

/**
 * `description` is the string a run prints beside a check; `note` is for
 * whoever reads the config next. Keeping them apart is the whole feature —
 * a note that reaches the status line is a note that will not be written.
 */
describe('note (internal documentation)', () => {
  test('never reaches the adapter, so no renderer can find it', () => {
    const resolved = resolveSlot(
      'lint',
      {
        checks: {
          lint: {
            command: 'node',
            description: 'Lint the sources',
            note: 'Pinned to node because oxlint 1.74 mis-parses our decorators; revisit after 2.0.',
          },
        },
      },
      never,
    );
    expect(resolved.adapter?.description).toBe('Lint the sources');
    expect(JSON.stringify(resolved)).not.toContain('mis-parses');
  });

  test('rides on an adapter override too, and is still dropped', () => {
    const resolved = resolveSlot(
      'test',
      { checks: { test: { use: 'vitest', note: 'why we keep the default args' } } },
      never,
    );
    expect(resolved.adapter?.name).toBe('vitest');
    expect(JSON.stringify(resolved)).not.toContain('why we keep');
  });

  test('a config-only custom check carries one as well', () => {
    const [resolved] = resolveChecks({
      slots: [],
      adapters: ADAPTERS,
      config: { checks: { licenses: { command: 'node', args: ['scripts/licenses.js'], note: 'legal asked' } } },
      fileExists: never,
    });
    expect(resolved?.slot).toBe('licenses');
    expect(JSON.stringify(resolved)).not.toContain('legal asked');
  });

  /** Never read is not never checked: a typo here should surface, not vanish. */
  test('a non-string note is a friendly config error naming the check', () => {
    expect(() =>
      resolveSlot('lint', { checks: { lint: { command: 'node', note: 42 } } } as unknown as CheckrideConfig, never),
    ).toThrow(/invalid checkride\.config\.json: 'lint' note must be a string/);
  });
});

/** Resolve one config-only custom check named `licenses` from a raw (possibly invalid) entry. */
function resolveCustom(entry: unknown) {
  return resolveChecks({
    slots: [],
    adapters: ADAPTERS,
    config: { checks: { licenses: entry } } as unknown as CheckrideConfig,
    fileExists: never,
  })[0];
}

describe('skipExitCode (a custom check skipping itself)', () => {
  test('a config-only custom check carries its skipExitCode onto the resolved check', () => {
    expect(resolveCustom({ command: 'node', skipExitCode: 77 })?.skipExitCode).toBe(77);
  });

  test('a custom check filling a catalogue slot carries it too', () => {
    expect(resolveSlot('test', { checks: { test: { command: 'node', skipExitCode: 77 } } }, never).skipExitCode).toBe(77);
  });

  test('absent stays absent, on custom checks and adapter-backed slots alike', () => {
    expect(resolveCustom({ command: 'node' })).not.toHaveProperty('skipExitCode');
    expect(resolveSlot('lint', null, present('.oxlintrc.json'))).not.toHaveProperty('skipExitCode');
  });

  test('accepts the ends of the range', () => {
    expect(resolveCustom({ command: 'node', skipExitCode: 1 })?.skipExitCode).toBe(1);
    expect(resolveCustom({ command: 'node', skipExitCode: 255 })?.skipExitCode).toBe(255);
  });

  test('rejects 0, out-of-range values and non-integers with a friendly error naming the check', () => {
    for (const bad of [0, 256, -1, 1.5, '77', null]) {
      expect(() => resolveCustom({ command: 'node', skipExitCode: bad })).toThrow(
        /invalid checkride\.config\.json: 'licenses' skipExitCode must be an integer from 1 to 255/,
      );
    }
  });

  test('an outputFile that leads out of the output directory is refused, on a custom check and on a { use } entry', () => {
    for (const bad of ['../package.json', '../../outside/precious.txt', '/etc/passwd', 'a/../../b.json', 'C:\\x.json', 'a\\b.json', '', './x.json', 'a//b.json', 7]) {
      expect(() => resolveCustom({ command: 'node', outputFile: bad })).toThrow(
        /invalid checkride\.config\.json: 'licenses' outputFile must/,
      );
    }
    expect(() => resolveSlot('lint', { checks: { lint: { use: 'oxlint', outputFile: '../lint.json' } } }, present('.oxlintrc.json'))).toThrow(/'lint' outputFile must name a file inside the output directory/);
  });

  test('an outputFile inside the output directory stands, nested or not, and null turns it off', () => {
    expect(resolveCustom({ command: 'node', outputFile: 'licenses.json' })?.adapter?.outputFile).toBe('licenses.json');
    expect(resolveCustom({ command: 'node', outputFile: 'reports/licenses.json' })?.adapter?.outputFile).toBe('reports/licenses.json');
    expect(resolveCustom({ command: 'node', outputFile: null })?.adapter?.outputFile).toBeNull();
  });

  test('a bad value surfaces even when the check stands down for a missing detect file', () => {
    expect(() => resolveCustom({ command: 'node', detect: ['absent.json'], skipExitCode: 0 })).toThrow(
      /'licenses' skipExitCode must be an integer/,
    );
  });

  test('a { use } entry rejects it: only a custom check can skip itself', () => {
    expect(() =>
      resolveSlot('test', { checks: { test: { use: 'vitest', skipExitCode: 77 } } }, never),
    ).toThrow(/'test' skipExitCode applies only to a custom check/);
  });
});

function sink(): { write: (text: string) => boolean; text: () => string } {
  const lines: string[] = [];
  return { write: (text: string) => { lines.push(text); return true; }, text: () => lines.join('') };
}

describe('targets and packs (the R2.3 rules, S3)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'checkride-targets-'));
    for (const sub of ['apps/web/admin', 'apps/webapp', 'apps/api', 'scripts']) await mkdir(join(dir, sub), { recursive: true });
    await writeFile(join(dir, 'README.md'), '# fixture\n');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const write = (config: unknown, file = 'checkride.config.json'): Promise<void> =>
    writeFile(join(dir, file), JSON.stringify(config));
  const web = { lang: 'ts', root: 'apps/web' };
  const problem = (config: Record<string, unknown>): string | null => configProblem(config, { cwd: dir, layer: 'repo' });
  const defaults = (config: Record<string, unknown>): string | null => configProblem(config, { cwd: dir, layer: 'defaults' });

  /**
   * For each rule the loader holds, a config that breaks it and nothing else,
   * and the words its message carries. V11 reads a defaults file, which no
   * command loads yet, so its case calls the rules directly below.
   */
  const RULES: readonly {
    rule: string;
    config: Record<string, unknown>;
    base?: Record<string, unknown>;
    message: RegExp;
  }[] = [
    { rule: 'V1', config: { targets: { Web: web } }, message: /target name "Web" must start with a lowercase letter/ },
    { rule: 'V2', config: { targets: { lint: web } }, message: /target name 'lint' is reserved: it's a slot's name/ },
    {
      rule: 'V3',
      config: { targets: { web: { lang: 'ts', root: 'apps/nope' } } },
      message: /targets\.web\.root "apps\/nope" doesn't exist in the repo/,
    },
    {
      rule: 'V4',
      config: { targets: { web, admin: { lang: 'ts', root: 'apps/web/admin' } } },
      message: /ts target 'admin' sits inside 'web' \('apps\/web\/admin' is under 'apps\/web'\)/,
    },
    {
      rule: 'V5',
      config: { targets: { web: { ...web, include: ['**/*.ts'] } } },
      message: /targets\.web sets include, but ts checks its root rather than a list of files/,
    },
    {
      rule: 'V6',
      config: { targets: { web }, checks: { lint: 'biome' } },
      message: /checks\.lint names "biome", but once targets are declared .*: move it to packs\.ts\.checks\.lint \(targets web\)/,
    },
    {
      rule: 'V7',
      base: { targets: { web } },
      config: { extends: './base.json' },
      message: /extends "\.\/base\.json" declares targets \(in checkride\.config\.json\): a preset can't know/,
    },
    {
      rule: 'V8',
      config: { schemas: [{ files: ['data/*.json'], schema: 'https://example.com/s.json' }] },
      message: /schemas\[0\]\.schema "https:\/\/example\.com\/s\.json" is a URL, and a check never fetches/,
    },
    { rule: 'V9', config: { targets: {} }, message: /targets is empty: declare at least one target/ },
    {
      rule: 'V10',
      config: { packs: { java: { checks: { lint: 'checkstyle' } } } },
      message: /packs has 'java', which isn't a pack \(packs: ts, bash, go, rust, python, terraform, odin\)/,
    },
    {
      rule: 'V12',
      config: { checks: { licenses: { command: 'node', static: true } } },
      message: /'licenses' sets static, which only a defaults file may set/,
    },
  ];

  async function writeCase(c: (typeof RULES)[number]): Promise<void> {
    if (c.base) await write(c.base, 'base.json');
    await write(c.config);
  }

  test.each(RULES)('$rule: the loader names the problem', async (c) => {
    await writeCase(c);
    expect(() => loadConfig(dir)).toThrow(c.message);
  });

  test.each(RULES)('$rule: a run exits 2 with that message before anything runs', async (c) => {
    await writeCase(c);
    const err = sink();
    expect(await runCli(['--only', 'links'], { cwd: dir, stdout: sink(), stderr: err })).toBe(2);
    expect(err.text()).toMatch(/^checkride: invalid checkride\.config\.json: /);
    expect(err.text()).toMatch(c.message);
    expect(existsSync(join(dir, '.check'))).toBe(false);
  });

  test("V11: a defaults file can't declare targets, though a repo's config can", () => {
    expect(defaults({ targets: { web } })).toMatch(/^a defaults file can't declare targets/);
    expect(problem({ targets: { web } })).toBeNull();
  });

  test('V1 to V12 each have their own message', async () => {
    const messages: string[] = [];
    for (const c of RULES) {
      await writeCase(c);
      try {
        loadConfig(dir);
      } catch (err) {
        messages.push(err instanceof Error ? err.message : String(err));
      }
    }
    messages.push(defaults({ targets: { web } }) ?? '');
    expect(messages).toHaveLength(12);
    expect(new Set(messages).size).toBe(12);
  });

  test('a config declaring targets, packs and their companion keys loads as written', async () => {
    const config = {
      changedBase: 'origin/develop',
      requirePins: true,
      unclaimed: { ignore: ['vendor-tools/**'] },
      targets: {
        web: { lang: 'ts', root: './apps/web/', note: 'the storefront', checks: { lint: 'biome', e2e: { command: 'node' } } },
        api: { lang: 'ts', root: 'apps/api', checks: { test: { use: 'jest', timeout: 0 } } },
      },
      packs: { ts: { note: 'every ts target', checks: { types: 'tsc', format: false, audit: { command: 'node', skipExitCode: 77 } } } },
      checks: { lint: { optIn: false, timeout: 120, order: 'first', note: 'tuned' }, test: false, spell: 'cspell', licenses: { command: 'node' } },
    };
    await write(config);
    expect(loadConfig(dir)).toEqual(config);
  });

  test('a top-level entry for a target-scope slot is unrestricted without targets', async () => {
    await write({ checks: { lint: 'biome', test: { use: 'vitest', args: ['run'] } }, packs: { ts: { checks: { lint: 'oxlint' } } } });
    expect(loadConfig(dir)?.checks?.['lint']).toBe('biome');
  });

  test('V2 reserves schema and unclaimed before either slot exists, and every custom check name', () => {
    expect(problem({ targets: { schema: web } })).toMatch(/target name 'schema' is reserved/);
    expect(problem({ targets: { unclaimed: web } })).toMatch(/target name 'unclaimed' is reserved/);
    expect(problem({ targets: { licenses: web }, checks: { licenses: { command: 'node' } } })).toMatch(
      /target name 'licenses' is taken by the custom check checks\.licenses/,
    );
  });

  test('V2 reserves doc-snippets, the directory the snippets check keeps its scratch in', () => {
    expect(problem({ targets: { 'doc-snippets': web } })).toMatch(
      /target name 'doc-snippets' is reserved: the snippets check keeps its scratch files in \.check\/doc-snippets\/, where this target's artifacts would land/,
    );
  });

  test('V2 reserves suites, the directory named suites write under', () => {
    expect(problem({ targets: { suites: web } })).toMatch(
      /target name 'suites' is reserved: named suites write their artifacts in \.check\/suites\/, where this target's artifacts would land/,
    );
    // Only the one name: a target may still be named for what it holds.
    expect(problem({ targets: { 'test-suites': web } })).toBeNull();
  });

  test("V2 holds a target's name apart from every custom check, a target's or a pack's included", () => {
    const api = { lang: 'ts', root: 'apps/api' };
    expect(problem({ targets: { web, api: { ...api, checks: { web: { command: 'node' } } } } })).toMatch(
      /target name 'web' is taken by the custom check targets\.api\.checks\.web, and a token like --only web has to mean one thing/,
    );
    expect(problem({ targets: { web: { ...web, checks: { web: { command: 'node' } } } } })).toMatch(
      /taken by the custom check targets\.web\.checks\.web/,
    );
    expect(problem({ targets: { web }, packs: { ts: { checks: { web: { command: 'node' } } } } })).toMatch(
      /target name 'web' is taken by the custom check packs\.ts\.checks\.web/,
    );
    expect(problem({ targets: { web, api: { ...api, checks: { e2e: { command: 'node' } } } } })).toBeNull();
  });

  test('V1 holds names to a lowercase word of 32 characters at most', () => {
    expect(problem({ targets: { 'web-2': web } })).toBeNull();
    expect(problem({ targets: { [`a${'b'.repeat(31)}`]: web } })).toBeNull();
    for (const name of [`a${'b'.repeat(32)}`, '2web', '-web', 'web_2', 'wéb', '']) {
      expect(problem({ targets: { [name]: web } }), name).toMatch(/must start with a lowercase letter/);
    }
  });

  test('V3 normalizes a root, and rejects one that is absolute, climbs out, is missing or is a file', () => {
    for (const root of ['.', './', 'apps/web/', './apps//web', 'apps/web/admin']) {
      expect(problem({ targets: { web: { lang: 'ts', root } } }), root).toBeNull();
    }
    const at = (root: unknown): string | null => problem({ targets: { web: { lang: 'ts', root } } });
    expect(at('/etc')).toMatch(/targets\.web\.root "\/etc" is absolute/);
    expect(at('apps/../apps/web')).toMatch(/has a '\.\.' segment/);
    expect(at('..')).toMatch(/has a '\.\.' segment/);
    // Absolute in any system's spelling, and a `..` under either separator: a config travels between machines.
    for (const root of ['C:\\repo\\apps', 'C:/repo/apps', 'c:apps', '\\\\server\\share\\apps', '\\apps']) {
      expect(at(root), root).toContain(`targets.web.root ${JSON.stringify(root)} is absolute`);
    }
    expect(at('apps\\..\\..\\elsewhere')).toMatch(/has a '\.\.' segment/);
    expect(at('README.md')).toMatch(/targets\.web\.root "README\.md" is a file, not a directory/);
    expect(at('')).toMatch(/targets\.web\.root must be a directory relative to the repo root \(got ""\)/);
    expect(at(7)).toMatch(/\(got 7\)/);
    expect(problem({ targets: { web: { lang: 'ts' } } })).toMatch(/targets\.web has no root/);
  });

  test('V4 rejects two targets of one pack on one root, and one at the repo root over another', () => {
    expect(problem({ targets: { web, site: { lang: 'ts', root: './apps/web/' } } })).toMatch(
      /ts targets 'web' and 'site' share the root 'apps\/web'/,
    );
    expect(problem({ targets: { web, root: { lang: 'ts', root: '.' } } })).toMatch(/ts target 'web' sits inside 'root'/);
    // Siblings with a shared prefix don't nest.
    expect(problem({ targets: { web, webapp: { lang: 'ts', root: 'apps/webapp' } } })).toBeNull();
  });

  /** A Terraform root module below another is one no module call reads, so it takes a target of its own (#20). */
  test('V4 lets terraform targets nest, and still not share a root', () => {
    const outer = { lang: 'terraform', root: 'apps/web' };
    expect(problem({ targets: { outer, inner: { lang: 'terraform', root: 'apps/web/admin' } } })).toBeNull();
    expect(problem({ targets: { outer, again: { lang: 'terraform', root: 'apps/web' } } })).toMatch(/terraform targets 'outer' and 'again' share the root 'apps\/web'/);
    expect(problem({ targets: { web, admin: { lang: 'ts', root: 'apps/web/admin' } } })).toMatch(/two targets of one pack can't nest/);
  });

  /** A pack that checks a file list, the way R11.2 says a bash pack will. */
  const shell: { name: string; adapters: Adapter[] } = {
    name: 'sh',
    adapters: [
      {
        name: 'shellcheck',
        slot: 'lint',
        description: 'ShellCheck',
        detect: [],
        command: 'shellcheck',
        args: ['{files}'],
        outputFile: null,
        devDeps: {},
      },
    ],
  };
  const withShell = (config: Record<string, unknown>): string | null =>
    configProblem(config, { cwd: dir, layer: 'repo', packs: [...Object.values(PACKS), shell] });

  test('V4 lets targets of different packs nest', () => {
    expect(withShell({ targets: { web, tools: { lang: 'sh', root: 'apps' } } })).toBeNull();
    expect(withShell({ targets: { web, tools: { lang: 'sh', root: 'apps/web' } } })).toBeNull();
  });

  test('V5 lets a file-list pack take include and exclude, as globs', () => {
    expect(withShell({ targets: { tools: { lang: 'sh', root: 'scripts', include: ['**/*.sh'], exclude: ['vendor/**'] } } })).toBeNull();
    expect(withShell({ targets: { tools: { lang: 'sh', root: 'scripts', exclude: '**/*.sh' } } })).toMatch(
      /targets\.tools\.exclude must be an array of globs/,
    );
    expect(problem({ targets: { web: { ...web, exclude: ['x'] } } })).toMatch(/targets\.web sets exclude, but ts checks its root/);
  });

  test('V6 allows false and scheduling keys at the top level, and names every pack that fills the slot', () => {
    expect(problem({ targets: { web }, checks: { lint: false, test: { optIn: true, timeout: 0, order: 3, note: 'n' } } })).toBeNull();
    expect(problem({ targets: { web }, checks: { links: 'links', licenses: { command: 'node' } } })).toBeNull();
    expect(problem({ targets: { web }, checks: { test: { use: 'vitest', timeout: 0 } } })).toMatch(
      /checks\.test sets use, but once targets are declared a top-level target-scope slot may set only optIn, timeout, order, note/,
    );
    expect(problem({ targets: { web }, checks: { types: { command: 'node', args: ['x'] } } })).toMatch(/checks\.types sets command, args/);
    expect(
      withShell({ targets: { web, api: { lang: 'ts', root: 'apps/api' }, tools: { lang: 'sh', root: 'scripts' } }, checks: { lint: 'biome' } }),
    ).toMatch(/move it to packs\.ts\.checks\.lint \(targets web, api\) or packs\.sh\.checks\.lint \(targets tools\), or into one target's checks/);
  });

  test('V7 catches targets in a preset of a preset, naming the file that extends it', async () => {
    await write({ targets: { web } }, 'grandparent.json');
    await write({ extends: './grandparent.json' }, 'parent.json');
    await write({ extends: './parent.json' });
    expect(() => loadConfig(dir)).toThrow(/extends "\.\/grandparent\.json" declares targets \(in \S*parent\.json\)/);
  });

  test('V7 leaves packs in a preset alone', async () => {
    await write({ packs: { ts: { checks: { lint: 'biome' } } } }, 'base.json');
    await write({ extends: './base.json', targets: { web } });
    expect(loadConfig(dir)?.packs).toEqual({ ts: { checks: { lint: 'biome' } } });
  });

  test('V8 takes a bundled id or a repo-relative path, and nothing fetched or absolute', () => {
    expect(held({ schemas: [{ files: ['a.json'], schema: 'checkride:agent-skill' }, { files: ['b.yml'], schema: 'schemas/b.json' }] })).toBeNull();
    expect(held({ schemas: [{ files: ['a.json'], schema: 'HTTP://example.com/s.json' }] })).toMatch(/is a URL/);
    expect(held({ schemas: [{ files: ['a.json'], schema: '/etc/s.json' }] })).toMatch(/schemas\[0\]\.schema "\/etc\/s\.json" is absolute/);
    expect(held({ schemas: [{ files: ['a.json'] }] })).toMatch(/schemas\[0\]\.schema must name a bundled checkride:<id> schema/);
    expect(held({ schemas: { files: ['a.json'] } })).toMatch(/schemas must be an array of rules/);
    // Without them handed in, the key goes unread there.
    expect(problem({ schemas: { files: ['a.json'] } })).toBeNull();
  });

  test('V10 holds each packs block and each target to its own pack’s adapters', () => {
    expect(problem({ packs: { ts: { checks: { lint: 'golangci-lint' } } } })).toMatch(
      /packs\.ts\.checks\.lint names 'golangci-lint', which isn't a ts adapter \(ts fills lint with oxlint, biome, eslint\)/,
    );
    expect(problem({ packs: { ts: { checks: { test: { use: 'pytest' } } } } })).toMatch(/packs\.ts\.checks\.test names 'pytest'/);
    expect(problem({ targets: { web: { ...web, checks: { lint: 'shellcheck' } } } })).toMatch(
      /targets\.web\.checks\.lint names 'shellcheck', which isn't a ts adapter/,
    );
    expect(problem({ packs: { ts: { checks: { links: false } } } })).toMatch(
      /packs\.ts\.checks\.links configures links, a repo-scope slot that runs once for the whole repo/,
    );
    expect(problem({ targets: { web: { ...web, checks: { unclaimed: false } } } })).toMatch(/configures unclaimed, a repo-scope slot/);
    expect(problem({ packs: { repo: {} } })).toMatch(/packs has 'repo', which isn't a pack/);
    expect(problem({ packs: { ts: { check: {} } } })).toMatch(/packs\.ts has an unknown key 'check' \(expected checks, note\)/);
  });

  test('V12 lets a defaults file vouch with static, and holds skipExitCode to command entries everywhere', () => {
    expect(defaults({ checks: { licenses: { command: 'node', static: true }, lint: { use: 'oxlint', static: false } } })).toBeNull();
    expect(defaults({ checks: { licenses: { command: 'node', static: 'yes' } } })).toMatch(/'licenses' static must be true or false/);
    expect(problem({ packs: { ts: { checks: { lint: { use: 'oxlint', static: true } } } } })).toMatch(
      /'packs\.ts\.checks\.lint' sets static/,
    );
    expect(problem({ targets: { web: { ...web, checks: { gen: { command: 'node', skipExitCode: 0 } } } } })).toMatch(
      /'targets\.web\.checks\.gen' skipExitCode must be an integer from 1 to 255 \(got 0\)/,
    );
    expect(problem({ checks: { lint: { optIn: true, skipExitCode: 77 } } })).toMatch(
      /'lint' skipExitCode applies only to a custom check \(\{ command \}\)$/,
    );
  });

  test('a timeout is a number of seconds, 0 or more, wherever it sits', () => {
    for (const bad of ['30s', '30', -1, null, true]) {
      const reason = `timeout must be a number of seconds, 0 or more (got ${JSON.stringify(bad)})`;
      expect(problem({ timeout: bad })).toBe(reason);
      expect(problem({ checks: { slow: { command: 'node', timeout: bad } } })).toBe(`'slow' ${reason}`);
      expect(problem({ checks: { lint: { timeout: bad } } })).toBe(`'lint' ${reason}`);
      expect(problem({ packs: { ts: { checks: { lint: { use: 'oxlint', timeout: bad } } } } })).toBe(`'packs.ts.checks.lint' ${reason}`);
      expect(problem({ targets: { web: { ...web, checks: { gen: { command: 'node', timeout: bad } } } } })).toBe(`'targets.web.checks.gen' ${reason}`);
      expect(configProblem({ timeout: bad }, { cwd: dir, layer: 'defaults' })).toBe(reason);
    }
    for (const good of [0, 0.5, 600]) expect(problem({ timeout: good, checks: { slow: { command: 'node', timeout: good } } })).toBeNull();
  });

  test('a key whose value is of another kind is refused by name, wherever the check sits, before anything runs it', () => {
    const wrong: [Record<string, unknown>, string][] = [
      [{ use: 5 }, 'use must be a string (got 5)'],
      [{ command: 5 }, 'command must be a program to run (got 5)'],
      [{ command: null }, 'command must be a program to run (got null)'],
      [{ command: ' ' }, 'command must be a program to run (got " ")'],
      [{ command: 'node', args: '-e 0' }, 'args must be a list of strings (got "-e 0")'],
      [{ command: 'node', args: ['-e', 0] }, 'args must be a list of strings (got ["-e",0])'],
      [{ command: 'node', changedArgs: {} }, 'changedArgs must be a list of strings (got {})'],
      [{ command: 'node', fixArgs: 'x' }, 'fixArgs must be a list of strings (got "x")'],
      [{ command: 'node', detect: 'x.json' }, 'detect must be a list of strings (got "x.json")'],
    ];
    for (const [entry, reason] of wrong) {
      expect(problem({ checks: { gen: entry } })).toBe(`'gen' ${reason}`);
      expect(defaults({ checks: { gen: entry } })).toBe(`'gen' ${reason}`);
      if (!('use' in entry)) expect(problem({ targets: { web: { ...web, checks: { gen: entry } } } })).toBe(`'targets.web.checks.gen' ${reason}`);
    }
    for (const checks of [[], 'lint', null]) expect(problem({ checks })).toBe(`checks must be an object of check entries (got ${JSON.stringify(checks)})`);
    expect(problem({ note: 5 })).toBe('note must be a string (got 5)');
    expect(problem({ note: 'why', checks: { gen: { command: 'node', args: [], changedArgs: [], fixArgs: [], detect: [] } } })).toBeNull();
  });

  test('a check named out of its artifact directory is refused, in every block, and one that names a folder stands', () => {
    const check = { command: 'node' };
    for (const name of ['../notes', 'a/../../notes', '..\\notes', '..']) {
      expect(problem({ checks: { [name]: check } })).toMatch(/^checks has a check named "[^"]+", and its files, .* outside the output directory/);
      expect(problem({ packs: { ts: { checks: { [name]: check } } } })).toMatch(/^packs\.ts\.checks has a check named/);
      expect(problem({ targets: { web: { ...web, checks: { [name]: false } } } })).toMatch(/^targets\.web\.checks has a check named/);
    }
    for (const name of ['db/lint', 'a..b', '...']) expect(problem({ checks: { [name]: check } })).toBeNull();
  });

  test('a target names a pack, holds only known keys, and its note is a string', () => {
    expect(problem({ targets: { web: { root: 'apps/web' } } })).toMatch(/targets\.web has no lang: name its pack \(packs: ts, bash, go, rust, python, terraform, odin\)/);
    expect(problem({ targets: { web: { lang: 'cobol', root: 'apps/web' } } })).toMatch(/targets\.web\.lang "cobol" isn't a pack/);
    expect(problem({ targets: { web: { lang: 'repo', root: 'apps/web' } } })).toMatch(/targets\.web\.lang "repo" isn't a pack/);
    expect(problem({ targets: { web: { ...web, rot: '.' } } })).toMatch(/targets\.web has an unknown key 'rot'/);
    expect(problem({ targets: { web: { ...web, note: 3 } } })).toMatch(/'targets\.web' note must be a string/);
    expect(problem({ targets: { web: 'apps/web' } })).toMatch(/targets\.web must be an object with lang and root/);
    expect(problem({ targets: ['web'] })).toMatch(/targets must be an object of named targets/);
  });

  test('requirePins is a boolean, and unclaimed holds only an ignore list', () => {
    expect(problem({ requirePins: 'yes' })).toMatch(/requirePins must be true or false \(got "yes"\)/);
    expect(problem({ unclaimed: ['x'] })).toMatch(/unclaimed must be an object/);
    expect(problem({ unclaimed: { ignore: 'x' } })).toMatch(/unclaimed\.ignore must be an array of globs/);
    expect(problem({ unclaimed: { ignored: ['x'] } })).toMatch(/unclaimed has an unknown key 'ignored' \(expected ignore\)/);
  });

  test('gate holds only its own keys: lists of check names, a boolean, a preflight path and a note', () => {
    expect(problem({ gate: { only: ['types'], skip: [], changed: true, preflight: 'gate.sh', note: 'fast' } })).toBeNull();
    expect(problem({ gate: 'fast' })).toMatch(/gate must be an object \(got "fast"\)/);
    expect(problem({ gate: { only: 'lint' } })).toMatch(/gate\.only must be a list of check names \(got "lint"\)/);
    expect(problem({ gate: { skip: [1] } })).toMatch(/gate\.skip must be a list of check names \(got \[1\]\)/);
    expect(problem({ gate: { changed: 'true' } })).toMatch(/gate\.changed must be true or false \(got "true"\)/);
    expect(problem({ gate: { preflight: ['gate.sh'] } })).toMatch(/gate\.preflight must be a path \(got \["gate\.sh"\]\)/);
    expect(problem({ gate: { note: 3 } })).toMatch(/'gate' note must be a string/);
    expect(problem({ gate: { onlyy: ['lint'] } })).toMatch(/gate has an unknown key 'onlyy' \(expected only, skip, changed, preflight, note\)/);
  });

  test('--config reads target roots against the repo, not the config file’s directory', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'checkride-outside-'));
    try {
      const path = join(outside, 'review.json');
      await writeFile(path, JSON.stringify({ targets: { web } }));
      expect(loadConfigFile(path, dir).targets).toEqual({ web });
      expect(() => loadConfigFile(path, outside)).toThrow(/targets\.web\.root "apps\/web" doesn't exist in the repo/);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  test('configuredSlots reads what a validated config names, and stays null on a broken one', async () => {
    await write({ targets: { web }, checks: { spell: false, lint: false, licenses: { command: 'node' } } });
    expect(configuredSlots(dir)).toEqual(['licenses']);
    await write({ targets: {} });
    expect(configuredSlots(dir)).toBeNull();
  });

  test('configuredSlots counts a pack’s entries only where the repo has that language', async () => {
    const packs = { ts: { checks: { dead: 'fallow', dupes: 'fallow' } }, go: { checks: { security: 'govulncheck' } } };
    await write({ packs, checks: { spell: 'cspell' } });
    expect(configuredSlots(dir)).toEqual(['dead', 'dupes', 'spell']);
    await writeFile(join(dir, 'go.mod'), 'module example.com/x\n');
    expect(configuredSlots(dir)).toEqual(['security', 'spell']);
    await write({ packs, targets: { web }, checks: { spell: 'cspell' } });
    expect(configuredSlots(dir)).toEqual(['dead', 'dupes', 'spell']);
  });

  test('configuredSlots counts what a local target’s own file names', async () => {
    await writeFile(join(dir, web.root, 'checkride.config.json'), JSON.stringify({ lang: 'ts', checks: { health: 'fallow' } }));
    await write({ targets: { web: { root: web.root, local: true } } });
    expect(configuredSlots(dir)).toEqual(['health']);
  });
});

describe('published JSON Schema', () => {
  const schemaPath = join(
    dirname(fileURLToPath(import.meta.url)),
    '..',
    '..',
    'schema',
    'checkride.config.schema.json',
  );
  // ajv is CJS whose runtime `module.exports` is the constructor, but its ESM
  // `.d.ts` declares a default export that NodeNext + verbatimModuleSyntax types
  // as the module namespace (not constructable). Vitest's interop hands us the
  // real constructor at runtime; cast through a minimal structural type so tsc
  // agrees on the surface we actually use.
  type Validator = (data: unknown) => boolean;
  type AjvCtor = new (opts?: { strict?: boolean; allErrors?: boolean }) => {
    compile: (schema: unknown) => Validator;
  };
  const schema: unknown = JSON.parse(readFileSync(schemaPath, 'utf8'));
  const validate = new (Ajv as unknown as AjvCtor)({ strict: false, allErrors: true }).compile(schema);

  test('the top-level keys checkride reads are exactly the schema root’s', () => {
    const root = schema as { properties: Record<string, unknown> };
    expect([...CONFIG_KEYS].toSorted()).toEqual(Object.keys(root.properties).toSorted());
  });

  test('validates a representative config exercising every branch', () => {
    const config: CheckrideConfig = {
      $schema: configSchemaUrl('0.1.6'),
      note: 'Presets live in @acme/checkride-preset; this file only holds the deviations.',
      timeout: 600,
      checks: {
        lint: 'biome', // string: pick an alternate adapter
        spell: false, // false: disable a slot
        test: { use: 'vitest', timeout: 0, changedArgs: ['--changed', 'origin/master'] },
        format: 'prettier', // opt-in slot enabled by naming it
        attw: { use: 'attw', profile: 'esm-only', optIn: true }, // configure without opting in
        links: { use: 'links', exclude: ['docs', '.ridgeline'], allowlist: ['^foo/'] },
        tidy: { command: 'pnpm', args: ['exec', 'biome', 'format', '--write'], order: 'first' },
        licenses: { command: 'node', args: ['scripts/check-licenses.mjs'], optIn: true },
        docs: { use: 'markdownlint-cli2', description: 'Markdown lint', note: 'why, for maintainers' },
      },
    };
    expect(validate(config)).toBe(true);
  });

  test('rejects a non-string note, at the root and on a check', () => {
    expect(validate({ note: 42 })).toBe(false);
    expect(validate({ checks: { lint: { use: 'oxlint', note: ['a', 'b'] } } })).toBe(false);
    expect(validate({ checks: { lint: { command: 'node', note: null } } })).toBe(false);
  });

  test('rejects a non-boolean optIn', () => {
    expect(validate({ checks: { attw: { use: 'attw', optIn: 'yes' } } })).toBe(false);
  });

  test('rejects a links exclude that is not an array of strings', () => {
    expect(validate({ checks: { links: { use: 'links', exclude: 'docs' } } })).toBe(false);
  });

  test('the empty config is valid', () => {
    expect(validate({})).toBe(true);
  });

  test('rejects a non-string/object/false slot value', () => {
    expect(validate({ checks: { lint: 123 } })).toBe(false);
  });

  test('rejects an unknown top-level key', () => {
    expect(validate({ nonsense: true })).toBe(false);
  });

  test('rejects an unknown field inside a { use } override', () => {
    expect(validate({ checks: { test: { use: 'vitest', bogus: 1 } } })).toBe(false);
  });

  test('accepts an entry that only tunes a detected slot, and nothing more without use or command', () => {
    expect(validate({ checks: { lint: { optIn: true, timeout: 60, order: 'first', note: 'why' } } })).toBe(true);
    expect(validate({ checks: { lint: { timeout: 60, args: ['--quiet'] } } })).toBe(false);
  });

  test('rejects a custom check with no command', () => {
    expect(validate({ checks: { licenses: { args: ['x'] } } })).toBe(false);
  });

  test('accepts a custom check with a detect list', () => {
    expect(validate({ checks: { licenses: { command: 'node', detect: ['foo.config.js'] } } })).toBe(
      true,
    );
  });

  test('rejects a detect that is not an array of strings', () => {
    expect(validate({ checks: { licenses: { command: 'node', detect: 'foo.config.js' } } })).toBe(
      false,
    );
  });

  test('accepts order keywords and numbers on a custom check', () => {
    expect(validate({ checks: { a: { command: 'node', order: 'middle' } } })).toBe(true);
    expect(validate({ checks: { a: { command: 'node', order: 'single' } } })).toBe(true);
    expect(validate({ checks: { a: { command: 'node', order: 20 } } })).toBe(true);
    expect(validate({ checks: { a: { command: 'node', order: 1.5 } } })).toBe(true);
  });

  test('accepts order on a { use } override', () => {
    expect(validate({ checks: { test: { use: 'vitest', order: 'first' } } })).toBe(true);
    expect(validate({ checks: { test: { use: 'vitest', order: 20 } } })).toBe(true);
  });

  test('rejects an unknown order keyword', () => {
    expect(validate({ checks: { a: { command: 'node', order: 'sideways' } } })).toBe(false);
  });

  test('accepts a custom check skipExitCode from 1 to 255', () => {
    for (const code of [1, 77, 255]) {
      expect(validate({ checks: { a: { command: 'node', skipExitCode: code } } })).toBe(true);
    }
  });

  test('rejects a skipExitCode of 0, out of range, or not an integer', () => {
    for (const code of [0, 256, -1, 1.5, '77']) {
      expect(validate({ checks: { a: { command: 'node', skipExitCode: code } } })).toBe(false);
    }
  });

  test('rejects skipExitCode on a { use } override', () => {
    expect(validate({ checks: { test: { use: 'vitest', skipExitCode: 77 } } })).toBe(false);
  });

  test('accepts extends as a string and as an array of strings', () => {
    expect(validate({ extends: './base.json' })).toBe(true);
    expect(validate({ extends: ['@acme/preset', './base.json'] })).toBe(true);
  });

  test('rejects a non-string/array extends', () => {
    expect(validate({ extends: 123 })).toBe(false);
    expect(validate({ extends: [1, 2] })).toBe(false);
  });

  test('accepts targets, packs, requirePins and unclaimed', () => {
    const config: CheckrideConfig = {
      requirePins: false,
      unclaimed: { ignore: ['tools/legacy/**'] },
      targets: {
        web: { lang: 'ts', root: 'apps/web', note: 'storefront', checks: { lint: 'biome', e2e: { command: 'node' } } },
        'api-2': { lang: 'ts', root: '.' },
      },
      packs: { ts: { note: 'all ts', checks: { test: { use: 'vitest', timeout: 0 }, format: false } } },
      checks: { lint: { optIn: true, timeout: 60 } },
    };
    expect(validate(config)).toBe(true);
  });

  test('rejects what V1, V2, V3 and V9 rule out, where a schema can say it', () => {
    const at = (name: string, root = 'apps/web'): boolean => validate({ targets: { [name]: { lang: 'ts', root } } });
    expect(at('Web')).toBe(false);
    expect(at(`a${'b'.repeat(32)}`)).toBe(false);
    for (const slot of ['lint', 'links', 'schema', 'unclaimed']) expect(at(slot), slot).toBe(false);
    for (const root of ['/abs', '..', '../x', 'a/../b', 'a/..', '']) expect(at('web', root), root).toBe(false);
    for (const root of ['.', 'a..b', 'apps/web', './apps']) expect(at('web', root), root).toBe(true);
    expect(validate({ targets: {} })).toBe(false);
  });

  test('rejects an unknown pack, a target missing lang or root, and unknown keys in the new blocks', () => {
    expect(validate({ targets: { web: { lang: 'cobol', root: '.' } } })).toBe(false);
    expect(validate({ targets: { web: { root: '.' } } })).toBe(false);
    expect(validate({ targets: { web: { lang: 'ts' } } })).toBe(false);
    expect(validate({ targets: { web: { lang: 'ts', root: '.', rot: '.' } } })).toBe(false);
    expect(validate({ packs: { java: {} } })).toBe(false);
    expect(validate({ packs: { ts: { check: {} } } })).toBe(false);
    expect(validate({ requirePins: 'yes' })).toBe(false);
    expect(validate({ unclaimed: { ignore: 'x' } })).toBe(false);
    expect(validate({ unclaimed: { ignored: [] } })).toBe(false);
  });

  test('accepts an override of part of a check a preset declares, which the loader deep-merges onto it', () => {
    // examples/shared-preset: the repo rewords an inherited check and keeps its command.
    expect(validate({ extends: '@acme/preset', checks: { 'no-todos': { description: 'waived for src/legacy' } } })).toBe(true);
    expect(validate({ extends: './base.json', checks: { test: { args: ['run', '--coverage'], timeout: 300 }, licenses: { detect: ['LICENSE'] } } })).toBe(true);
    // With no preset beneath it there is nothing to inherit, so the same entry names no tool.
    expect(validate({ checks: { 'no-todos': { description: 'waived for src/legacy' } } })).toBe(false);
    // Under a preset, a key nothing reads is still refused, and so is a value of the wrong type.
    expect(validate({ extends: './base.json', checks: { 'no-todos': { summary: 'no such key' } } })).toBe(false);
    expect(validate({ extends: './base.json', checks: { 'no-todos': { description: 3 } } })).toBe(false);
    expect(validate({ extends: './base.json', checks: { lint: { timeout: 5 }, links: false, test: 'vitest' } })).toBe(true);
  });

  test('accepts the schemas rules the loader accepts, and rejects what V8 rules out', () => {
    const rules: CheckrideConfig['schemas'] = [
      { files: ['skills/*/SKILL.md'], schema: 'checkride:agent-skill', format: 'frontmatter', note: 'why' },
      { files: ['data/*.json'], schema: 'schemas/data.json' },
    ];
    expect(validate({ schemas: rules })).toBe(true);
    expect(validate({ schemas: [] })).toBe(true);
    for (const ref of ['https://example.com/s.json', 'HTTP://example.com/s.json', '/etc/s.json', '']) {
      expect(validate({ schemas: [{ files: ['a.json'], schema: ref }] }), ref).toBe(false);
    }
    expect(validate({ schemas: [{ files: ['a.json'] }] })).toBe(false);
    expect(validate({ schemas: [{ files: ['a.json'], schema: 'a.json', format: 'toml' }] })).toBe(false);
  });

  test("holds a target's root to the same forms: a Windows drive, a UNC share and a backslashed .. are refused", () => {
    for (const root of ['C:\\repo\\apps', 'C:/repo/apps', 'c:apps', '\\\\server\\share\\apps', '\\apps', 'apps\\..\\x', '/etc', 'a/../b']) {
      expect(validate({ targets: { web: { lang: 'ts', root } } }), root).toBe(false);
    }
    for (const root of ['.', 'apps/web', 'apps/a..b']) expect(validate({ targets: { web: { lang: 'ts', root } } }), root).toBe(true);
  });

  test('holds a schema path inside the repo exactly where the loader does: no .. segment, and absolute in no system', () => {
    const refs = [
      '../s.json', 'schemas/../../s.json', 'schemas\\..\\s.json', '..',
      '/etc/passwd', 'C:\\s.json', 'C:/s.json', 'c:s.json', '\\\\server\\share\\s.json', '\\s.json',
      'schemas/s.json', 'schemas/a..b.json', '.schemas/s.json', 'checkride:agent-skill', 'checkride:checkride-config', 'checkride:checkride-local',
    ];
    for (const ref of refs) expect(validate({ schemas: [{ files: ['a.json'], schema: ref }] }), ref).toBe(loads(ref));
    expect(refs.filter(loads)).toEqual(['schemas/s.json', 'schemas/a..b.json', '.schemas/s.json', 'checkride:agent-skill', 'checkride:checkride-config', 'checkride:checkride-local']);
    expect(validate({ schemas: { files: ['a.json'], schema: 'a.json' } })).toBe(false);
  });

  /** A definition's `enum`, read out of the schema file. */
  const definitionEnum = (path: readonly string[]): unknown => {
    let node: unknown = schema;
    for (const key of ['definitions', ...path]) node = isRecord(node) ? node[key] : undefined;
    return isRecord(node) ? node['enum'] : undefined;
  };

  test('the pack names it accepts are the language packs PACKS holds', () => {
    const languagePacks = Object.keys(PACKS).filter((name) => name !== 'repo');
    expect(definitionEnum(['packName'])).toEqual(languagePacks);
  });

  test('the target names it reserves are every slot name, unclaimed and schema included, plus doc-snippets and suites', () => {
    expect(definitionEnum(['targetName', 'not'])).toEqual([...SLOTS.map((s) => s.name), 'doc-snippets', 'suites']);
  });
});

describe('loadConfig', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'checkride-cfg-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test('returns null when no config file exists', () => {
    expect(loadConfig(dir)).toBeNull();
  });

  test('an unknown top-level key warns, naming the file that holds it, the repo’s or a preset’s, and the config still loads', async () => {
    await writeFile(join(dir, 'base.json'), JSON.stringify({ timeout: 60, gaet: { only: ['lint'] } }));
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ extends: './base.json', check: { lint: false } }));
    const warned: string[] = [];
    expect(loadConfig(dir, (message) => warned.push(message))).toMatchObject({ timeout: 60 });
    expect(warned).toHaveLength(2);
    expect(warned[0]).toBe(
      'checkride: checkride.config.json has an unknown top-level key "check", which nothing reads (the keys are $schema, note, extends, timeout, changedBase, requirePins, unclaimed, schemas, targets, include, packs, gate, checks)',
    );
    expect(warned[1]).toMatch(/^checkride: \S*base\.json has an unknown top-level key "gaet", which nothing reads/);
    // Without a hook it stays silent, as every caller but a run, fix and doctor wants.
    expect(() => loadConfig(dir)).not.toThrow();
  });

  test('a check that gives nothing to run warns, by its name, and the config still loads', async () => {
    const run = { command: 'node' };
    const targets = { web: { lang: 'ts', root: '.', checks: { tuned: { timeout: 5 }, typo: { comand: 'node' } } } };
    const checks = { licences: { comand: 'node', args: [] }, lnt: 'oxlint', own: { use: 'oxlint' }, noted: { note: 'later' }, off: false, unset: null, whole: run };
    const packs = { ts: { checks: { tuned: run, lint: 'oxlint' } } };
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ checks, packs, targets }));
    const warned: string[] = [];
    expect(loadConfig(dir, (message) => warned.push(message))).toMatchObject({ checks });
    expect(warned.map((line) => /has a check "([^"]+)" that gives no command, so it never runs/.exec(line)?.[1])).toEqual(['licences', 'lnt', 'own', 'noted', 'typo']);
    expect(warned[0]).toMatch(/^checkride: checkride\.config\.json has a check "licences" .* needs a "command"; the slots are .*\blint, /);
  });

  test('a check a local target’s file, an included file or a preset gives nothing to run warns too, and one a preset completes doesn’t', async () => {
    const put = async (file: string, body: unknown): Promise<void> => {
      await mkdir(dirname(join(dir, file)), { recursive: true });
      await writeFile(join(dir, file), JSON.stringify(body));
    };
    await put('base.json', { checks: { shared: { command: 'node' }, stale: { arg: 1 } } });
    await put('web/checkride.config.json', { lang: 'ts', checks: { local: { comand: 'node' } } });
    await put('services/checkride.config.json', { targets: { api: { lang: 'go', root: 'api', checks: { gen: { comand: 'go' } } } } });
    await mkdir(join(dir, 'services', 'api'));
    await put('checkride.config.json', { extends: './base.json', checks: { shared: { timeout: 9 } }, include: ['services'], targets: { web: { root: 'web', local: true } } });
    const warned: string[] = [];
    loadConfig(dir, (message) => warned.push(message));
    expect(new Set(warned.map((line) => /has a check "([^"]+)"/.exec(line)?.[1]))).toEqual(new Set(['gen', 'local', 'stale']));
    expect(warned).toHaveLength(3);
  });

  test('a --config file’s unknown key names that file', async () => {
    const path = join(dir, 'review.json');
    await writeFile(path, JSON.stringify({ check: {} }));
    const warned: string[] = [];
    loadConfigFile(path, dir, (message) => warned.push(message));
    expect(warned).toEqual([expect.stringMatching(new RegExp(`^checkride: ${path.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')} has an unknown top-level key "check"`))]);
  });

  test('reads and parses checkride.config.json', async () => {
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ checks: { spell: false } }));
    expect(loadConfig(dir)).toEqual({ checks: { spell: false } });
  });

  test('reads one that opens with a byte order mark, and a base that does', async () => {
    await writeFile(join(dir, 'base.json'), `\uFEFF${JSON.stringify({ timeout: 60 })}`);
    await writeFile(join(dir, 'checkride.config.json'), `\uFEFF${JSON.stringify({ extends: './base.json', checks: { spell: false } })}`);
    expect(loadConfig(dir)).toEqual({ timeout: 60, checks: { spell: false } });
  });

  test('throws a friendly error on malformed JSON', async () => {
    await writeFile(join(dir, 'checkride.config.json'), '{ not valid json');
    expect(() => loadConfig(dir)).toThrow('invalid checkride.config.json');
  });

  test('extends a base by relative path, local keys winning', async () => {
    await writeFile(
      join(dir, 'base.json'),
      JSON.stringify({ timeout: 600, checks: { lint: 'eslint', spell: 'cspell' } }),
    );
    await writeFile(
      join(dir, 'checkride.config.json'),
      JSON.stringify({ extends: './base.json', checks: { lint: 'biome' } }),
    );
    // local `lint` overrides the base; base `spell`/`timeout` are inherited; `extends` is folded away.
    expect(loadConfig(dir)).toEqual({
      timeout: 600,
      checks: { lint: 'biome', spell: 'cspell' },
    });
  });

  test('deep-merges a slot entry, replacing arrays rather than concatenating', async () => {
    await writeFile(
      join(dir, 'base.json'),
      JSON.stringify({ checks: { test: { use: 'vitest', changedArgs: ['--changed', 'main'] } } }),
    );
    await writeFile(
      join(dir, 'checkride.config.json'),
      JSON.stringify({ extends: './base.json', checks: { test: { changedArgs: ['--changed', 'dev'] } } }),
    );
    // `use` survives from the base; the child's `changedArgs` array replaces (not concatenates).
    expect(loadConfig(dir)).toEqual({
      checks: { test: { use: 'vitest', changedArgs: ['--changed', 'dev'] } },
    });
  });

  test('resolves extends from an installed package (main entry)', async () => {
    const pkgDir = join(dir, 'node_modules', '@acme', 'preset');
    await mkdir(pkgDir, { recursive: true });
    await writeFile(
      join(pkgDir, 'package.json'),
      JSON.stringify({ name: '@acme/preset', version: '1.0.0', main: 'checkride.config.json' }),
    );
    await writeFile(join(pkgDir, 'checkride.config.json'), JSON.stringify({ checks: { spell: false } }));
    await writeFile(
      join(dir, 'checkride.config.json'),
      JSON.stringify({ extends: '@acme/preset', checks: { lint: 'biome' } }),
    );
    expect(loadConfig(dir)).toEqual({ checks: { spell: false, lint: 'biome' } });
  });

  test('a config that links to a file elsewhere in the repo finds its presets beside the link', async () => {
    const put = async (file: string, config: unknown): Promise<void> => {
      await mkdir(dirname(join(dir, file)), { recursive: true });
      await writeFile(join(dir, file), JSON.stringify(config));
    };
    await put('.git/HEAD', {});
    await put('shared/config.json', { extends: ['./base.json', 'preset'] });
    await put('shared/base.json', { checks: { lint: 'eslint' } });
    await put('web/base.json', { checks: { lint: 'biome' } });
    await put('web/node_modules/preset/package.json', { main: 'index.json' });
    await put('web/node_modules/preset/index.json', { checks: { spell: false } });
    await symlink('../shared/config.json', join(dir, 'web/checkride.config.json'));
    const found = { checks: { lint: 'biome', spell: false } };
    expect(loadConfig(join(dir, 'web'))).toEqual(found);
    expect(loadConfigFile(join(dir, 'web/checkride.config.json'), dir)).toEqual(found);
    expect(holdsLocalFile(join(dir, 'web'))).toBe(false);
  });

  test('merges an extends array left-to-right, local winning last', async () => {
    await writeFile(join(dir, 'a.json'), JSON.stringify({ checks: { lint: 'eslint', spell: 'cspell' } }));
    await writeFile(join(dir, 'b.json'), JSON.stringify({ checks: { lint: 'oxlint', docs: false } }));
    await writeFile(
      join(dir, 'checkride.config.json'),
      JSON.stringify({ extends: ['./a.json', './b.json'], checks: { lint: 'biome' } }),
    );
    // b beats a (oxlint over eslint), then local beats both (biome); other keys accumulate.
    expect(loadConfig(dir)).toEqual({
      checks: { lint: 'biome', spell: 'cspell', docs: false },
    });
  });

  test('a base may itself extend another base', async () => {
    await writeFile(join(dir, 'grandparent.json'), JSON.stringify({ timeout: 300, checks: { spell: 'cspell' } }));
    await writeFile(
      join(dir, 'parent.json'),
      JSON.stringify({ extends: './grandparent.json', checks: { lint: 'eslint' } }),
    );
    await writeFile(
      join(dir, 'checkride.config.json'),
      JSON.stringify({ extends: './parent.json', checks: { lint: 'biome' } }),
    );
    expect(loadConfig(dir)).toEqual({
      timeout: 300,
      checks: { spell: 'cspell', lint: 'biome' },
    });
  });

  test('throws a friendly error when an extends target is missing', async () => {
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ extends: './nope.json' }));
    expect(() => loadConfig(dir)).toThrow('invalid checkride.config.json');
  });

  /** The tool each lint and test check resolves to, by check name, for the repo at `dir`. */
  const toolsOf = (config: CheckrideConfig | null): Record<string, string | null> =>
    Object.fromEntries(
      resolveChecks({ slots: SLOTS, adapters: ADAPTERS, config, cwd: dir })
        .filter((c) => c.slot === 'lint' || c.slot === 'test')
        .map((c) => [c.target === undefined ? c.slot : `${c.target}:${c.slot}`, c.adapter?.name ?? null]),
    );

  test('a preset’s pick the root’s pack has no adapter for moves to the pack that has one, leaving the root its own tool', async () => {
    await writeFile(join(dir, 'go.mod'), 'module example.com/app\n\ngo 1.24\n');
    await writeFile(join(dir, '.golangci.yml'), 'version: "2"\n');
    await writeFile(join(dir, 'preset.json'), JSON.stringify({ checks: { lint: 'oxlint', spell: false } }));
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ extends: './preset.json' }));
    const config = loadConfig(dir);
    // The repo-scope entry stays at the top level; the ts pick lands on ts checks alone.
    expect(config).toEqual({ checks: { spell: false }, packs: { ts: { checks: { lint: 'oxlint' } } } });
    expect(toolsOf(config)).toMatchObject({ lint: 'golangci-lint', test: 'go-test' });
  });

  test('a preset’s pick for another pack leaves a ts root’s own tool alone', async () => {
    await writeFile(join(dir, 'package.json'), '{}');
    await writeFile(join(dir, '.oxlintrc.json'), '{}');
    await writeFile(join(dir, 'preset.json'), JSON.stringify({ checks: { lint: 'golangci-lint' } }));
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ extends: './preset.json' }));
    const config = loadConfig(dir);
    expect(config).toEqual({ checks: {}, packs: { go: { checks: { lint: 'golangci-lint' } } } });
    expect(toolsOf(config)).toMatchObject({ lint: 'oxlint' });
  });

  test('with targets, a preset’s top-level picks land on each pack’s targets instead of breaking V6', async () => {
    await mkdir(join(dir, 'web'));
    await writeFile(join(dir, 'web', 'package.json'), '{}');
    await mkdir(join(dir, 'api'));
    await writeFile(join(dir, 'api', 'go.mod'), 'module example.com/api\n\ngo 1.24\n');
    await writeFile(join(dir, 'api', '.golangci.yml'), 'version: "2"\n');
    await writeFile(
      join(dir, 'preset.json'),
      JSON.stringify({ checks: { lint: 'oxlint', test: { use: 'vitest', timeout: 0 } }, packs: { ts: { checks: { test: 'jest' } } } }),
    );
    const targets = { web: { lang: 'ts', root: 'web' }, api: { lang: 'go', root: 'api' } };
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ extends: './preset.json', targets }));
    const config = loadConfig(dir);
    // The preset's own pack block beats a pick moved into it.
    expect(config?.packs).toEqual({ ts: { checks: { lint: 'oxlint', test: 'jest' } } });
    expect(toolsOf(config)).toMatchObject({ 'web:lint': 'oxlint', 'api:lint': 'golangci-lint', 'web:test': 'jest', 'api:test': 'go-test' });
  });

  /** Each target's `lint` check, for a repo with a ts target `web` and a go one `api`, given its presets by file name and the repo's own keys. */
  const lints = async (presets: Record<string, unknown>, own: Record<string, unknown>): Promise<Record<string, { name: string | null; timeout?: number | undefined }>> => {
    for (const [file, value] of Object.entries({ ...presets, 'web/package.json': {}, 'api/go.mod': {} })) {
      await mkdir(dirname(join(dir, file)), { recursive: true });
      await writeFile(join(dir, file), JSON.stringify(value));
    }
    const targets = { web: { lang: 'ts', root: 'web' }, api: { lang: 'go', root: 'api' } };
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ extends: Object.keys(presets).map((file) => `./${file}`), targets, ...own }));
    const checks = resolveChecks({ slots: SLOTS, adapters: ADAPTERS, config: loadConfig(dir), cwd: dir }).filter((c) => c.slot === 'lint');
    return Object.fromEntries(checks.map((c) => [c.target ?? '', { name: c.adapter?.name ?? null, ...(c.adapter?.timeout === undefined ? {} : { timeout: c.adapter.timeout }) }]));
  };

  describe('what a later file says of a slot whose pick moved to its pack', () => {
    test('the repo’s own false drops the check, and its tuning beats the preset’s', async () => {
      expect((await lints({ 'a.json': picks('oxlint') }, picks(false)))['web']).toEqual({ name: null });
      expect((await lints({ 'a.json': picks({ use: 'oxlint', timeout: 60 }) }, picks({ timeout: 1 })))['web']).toEqual({ name: 'oxlint', timeout: 1 });
      expect((await lints({ 'a.json': picks('oxlint') }, picks({ timeout: 1 })))['web']).toEqual({ name: 'oxlint', timeout: 1 });
    });

    test('false reaches the pick of every pack', async () => {
      const both = { 'ts.json': picks('oxlint'), 'go.json': picks('staticcheck') };
      expect(await lints(both, {})).toEqual({ web: { name: 'oxlint' }, api: { name: 'staticcheck' } });
      expect(await lints(both, picks(false))).toEqual({ web: { name: null }, api: { name: null } });
    });

    test('a later preset beats an earlier one’s pick, its false and its own pack block included', async () => {
      expect((await lints({ 'a.json': picks('eslint'), 'b.json': picks('oxlint') }, {}))['web']).toEqual({ name: 'oxlint' });
      expect((await lints({ 'a.json': picks('eslint'), 'b.json': picks(false) }, {}))['web']).toEqual({ name: null });
      expect((await lints({ 'a.json': { packs: { ts: picks('eslint') } }, 'b.json': picks('oxlint') }, {}))['web']).toEqual({ name: 'oxlint' });
    });

    test('a preset beats the one it extends', async () => {
      await writeFile(join(dir, 'base.json'), JSON.stringify(picks('eslint')));
      expect((await lints({ 'strict.json': { extends: './base.json', ...picks('oxlint') } }, {}))['web']).toEqual({ name: 'oxlint' });
      expect((await lints({ 'strict.json': { extends: './base.json', ...picks(false) } }, {}))['web']).toEqual({ name: null });
    });

    test.each([
      ['false', false, 'oxlint', { name: 'oxlint' }],
      ['a command', { command: 'true' }, 'oxlint', { name: 'oxlint' }],
      ['tuning', { timeout: 7 }, 'oxlint', { name: 'oxlint' }],
      ['tuning, where the pick is an object that takes it along', { timeout: 7 }, { use: 'oxlint' }, { name: 'oxlint', timeout: 7 }],
    ])('a preset’s pick replaces what the preset it extends says of the slot, for every pack: %s', async (_, below, pick, web) => {
      await writeFile(join(dir, 'base.json'), JSON.stringify(picks(below)));
      await mkdir(join(dir, 'api'));
      await writeFile(join(dir, 'api', '.golangci.yml'), 'version: "2"\n');
      expect(await lints({ 'strict.json': { extends: './base.json', ...picks(pick) } }, {})).toEqual({ web, api: { name: 'golangci-lint' } });
    });

    test('an entry in the pack’s own block stands over the top level, as it does in one file', async () => {
      expect((await lints({ 'a.json': picks('oxlint') }, { packs: { ts: picks('eslint') }, ...picks(false) }))['web']).toEqual({ name: 'eslint' });
    });
  });

  test('a preset’s pick moves to its pack where only an included file declares targets', async () => {
    await mkdir(join(dir, 'services', 'web'), { recursive: true });
    await writeFile(join(dir, 'preset.json'), JSON.stringify({ checks: { lint: 'oxlint' } }));
    await writeFile(join(dir, 'services', 'checkride.config.json'), JSON.stringify({ targets: { web: { lang: 'ts', root: 'web' } } }));
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ extends: './preset.json', include: ['services'] }));
    expect(toolsOf(loadConfig(dir))).toMatchObject({ 'web:lint': 'oxlint' });
  });

  test('the repo’s own top-level pick keeps the rules it always has, once targets are declared', async () => {
    await mkdir(join(dir, 'web'));
    await writeFile(join(dir, 'web', 'package.json'), '{}');
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ checks: { lint: 'oxlint' }, targets: { web: { lang: 'ts', root: 'web' } } }));
    expect(() => loadConfig(dir)).toThrow(/checks\.lint names "oxlint", but once targets are declared/);
  });

  test('throws a friendly error on a circular extends chain', async () => {
    await writeFile(join(dir, 'a.json'), JSON.stringify({ extends: './b.json' }));
    await writeFile(join(dir, 'b.json'), JSON.stringify({ extends: './a.json' }));
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ extends: './a.json' }));
    expect(() => loadConfig(dir)).toThrow(/invalid checkride\.config\.json: circular extends/);
  });
});
