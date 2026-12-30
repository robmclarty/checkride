/**
 * Stryker mutation testing config.
 *
 * Invoked by the opt-in `mutation` slot (and directly via `pnpm mutation`).
 * Mutates the source modules and runs the unit tests through
 * vitest.stryker.config.ts (the default vitest config less the tests that read
 * this repo's git state; the e2e suite is excluded there too, so Stryker does
 * not run it). Incremental mode keeps re-runs cheap.
 */
import { delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';

const SANDBOXES = '.stryker-tmp';

// mise refuses a `mise.toml` it wasn't told to trust, and each sandbox holds a
// copy of this repo's. Where the `node` on PATH is a mise shim, every test that
// spawns a package manager there would fail the first run, before any mutant.
process.env.MISE_TRUSTED_CONFIG_PATHS = [fileURLToPath(new URL(SANDBOXES, import.meta.url)), process.env.MISE_TRUSTED_CONFIG_PATHS]
  .filter(Boolean)
  .join(delimiter);

export default {
  packageManager: 'pnpm',
  testRunner: 'vitest',
  plugins: ['@stryker-mutator/vitest-runner'],
  // The sandbox is a gitignored copy with no git state of its own, so a test
  // that runs `git ls-files` there sees nothing and fails the dry run.
  vitest: { configFile: 'vitest.stryker.config.ts' },
  reporters: ['clear-text', 'json'],
  jsonReporter: { fileName: '.check/mutation.json' },
  mutate: [
    'src/**/*.ts',
    '!src/**/*.test.ts',
    '!src/index.ts',
    // adapters.ts is the data registry (descriptions, detect globs, pinned
    // versions); mutating data strings is noise, not a test-quality signal.
    '!src/adapters.ts',
    // The two bundled-plugin bins. Each is three lines that read argv, call the
    // module, and print — and each does that work at module top level, which is
    // correct for a bin and unreachable from the unit runner Stryker drives
    // (the e2e suite is excluded from the default vitest config). They are
    // covered, by `test/e2e/plugin-readers.e2e.test.ts` spawning them as
    // processes; left in here they would report a permanent 0% that no test
    // could ever move, which is worse than absent. If either grows logic
    // beyond wiring, that logic belongs in the module and stays mutated there.
    '!src/qa/cli.ts',
    '!src/triage/cli.ts',
  ],
  // Mutation testing here targets control flow, not the exact wording of
  // human-readable messages, install hints, and generated file content (license
  // text, README, AGENTS stanza). Those are data; asserting them character by
  // character is brittle and not a behavior test. StringLiteral mutations on
  // that content are expected survivors, so they are excluded from the metric.
  mutator: { excludedMutations: ['StringLiteral'] },
  coverageAnalysis: 'perTest',
  // Only the mutated sources. Stryker 10's default scan also reaches
  // site/index.html, fails to parse it, and warns on every run.
  disableTypeChecks: 'src/**/*.ts',
  incremental: true,
  incrementalFile: 'stryker.incremental.json',
  // `break` is the gate; `high`/`low` only colour the report. The last full
  // run scored 83.13%, so break sits well under it rather than right beneath:
  // a mutant's `Timeout` status depends on machine load (554 of that run's
  // results were load-dependent timeouts), so a threshold within a point or two
  // of the real score fails on a busy laptop and passes on an idle one. Ratchet
  // it up as the score climbs, deliberately, since a quality floor pins it at
  // 68 — never down to make a run pass.
  thresholds: { high: 85, low: 70, break: 68 },
  tempDirName: SANDBOXES,
  cleanTempDir: true,
};
