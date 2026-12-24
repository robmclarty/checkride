/**
 * checkride with one fault put into it, so that the conformance suite can be
 * seen to fail (`test/e2e/conformance-canary.e2e.test.ts`). It takes the name
 * of a fault and then checkride's own arguments, runs the real executable on
 * those, breaks one promise in what came back, and hands on the rest:
 *
 *   node test/conformance/broken.ts 'a red run exits 0' --only lint
 *
 * Each fault is one a rewrite could make without a word, and names the test
 * that has to go red on it. A name that isn't in the table breaks nothing.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(import.meta.url);
const CLI = join(dirname(HERE), '..', '..', 'dist', 'cli.js');
const OUT = '.check';
const SUMMARY = join(OUT, 'summary.json');

/** What a run came to, as whoever started it sees it. */
type Outcome = { code: number; stdout: string; stderr: string };

/** What a run was given: its arguments, and the text of each file its output directory held as it started. */
type Given = { args: readonly string[]; before: ReadonlyMap<string, string> };

/** One broken promise: the test that holds it, by the file it's in and by its name as vitest prints it, and what the fault does. */
export type Fault = { file: string; test: string; spoil: (ran: Outcome, given: Given) => Outcome };

/** A check's entry, as far as a fault changes one. */
type Entry = { name: string; skipped?: boolean; exit_code: number | null; reason?: string; output_file: string | null };
type Summary = { checks: Entry[]; checks_run?: number; suite?: string | null };

/** `ran` with the summary changed by `edit`, in its file and in what `--json` printed. */
function withSummary(ran: Outcome, edit: (summary: Summary) => void): Outcome {
  if (!existsSync(SUMMARY)) return ran;
  const summary: Summary = JSON.parse(readFileSync(SUMMARY, 'utf8'));
  edit(summary);
  const text = `${JSON.stringify(summary, null, 2)}\n`;
  writeFileSync(SUMMARY, text);
  return { ...ran, stdout: ran.stdout === '' ? '' : text };
}

/** The text of each file in the output directory, by name. */
function filesNow(): Map<string, string> {
  if (!existsSync(OUT)) return new Map();
  const files = readdirSync(OUT, { withFileTypes: true }).filter((entry) => entry.isFile());
  return new Map(files.map(({ name }) => [name, readFileSync(join(OUT, name), 'utf8')]));
}

export const FAULTS: Readonly<Record<string, Fault>> = {
  'a red run exits 0': {
    file: 'exit-codes',
    test: 'the exit code > is 1 when a check failed, whatever code the check failed with',
    spoil: (ran) => ({ ...ran, code: ran.code === 1 ? 0 : ran.code }),
  },
  'a mistake on the command line exits 1': {
    file: 'exit-codes',
    test: 'the exit code > is 2 for a flag there is none of',
    spoil: (ran) => ({ ...ran, code: ran.code === 2 ? 1 : ran.code }),
  },
  'a strict run passes on no checks': {
    file: 'exit-codes',
    test: 'the exit code > is 2 under --strict when no check ran, so a gate never passes on nothing',
    spoil: (ran, { args }) => ({ ...ran, code: args.includes('--strict') ? 0 : ran.code }),
  },
  'the report goes to stdout': {
    file: 'streams',
    test: 'stdout > stays empty without --json, on a green run and a red one',
    spoil: (ran) => ({ ...ran, stdout: `${ran.stdout}${ran.stderr}`, stderr: '' }),
  },
  '--json prints the summary on one line': {
    file: 'streams',
    test: 'stdout > is the summary under --json, byte for byte what summary.json holds',
    spoil: (ran, { args }) => ({ ...ran, stdout: args.includes('--json') ? `${JSON.stringify(JSON.parse(ran.stdout))}\n` : ran.stdout }),
  },
  'a red run says that all checks passed': {
    file: 'streams',
    test: 'stderr > says "one or more checks failed" on a red run, and never that all passed',
    spoil: (ran) => ({ ...ran, stderr: ran.stderr.replace('✘ one or more checks failed', '✔ all checks passed') }),
  },
  'the summary has lost checks_run': {
    file: 'summary',
    test: 'the summary > keeps to the schema checkride publishes, with every kind of check in one run',
    spoil: (ran) => withSummary(ran, (summary) => { delete summary.checks_run; }),
  },
  'a field that has no value is null': {
    file: 'summary',
    test: "the summary > leaves out what doesn't apply, and never writes it as null or false",
    spoil: (ran) => withSummary(ran, (summary) => { summary.suite ??= null; }),
  },
  'a skipped check is written down as passed': {
    file: 'verdicts',
    test: 'a check that exits its skipExitCode > is skipped and not counted as run, with its last line on stderr as the reason',
    spoil: (ran) => withSummary(ran, (summary) => {
      for (const entry of summary.checks.filter(({ skipped }) => skipped === true)) {
        delete entry.skipped;
        delete entry.reason;
        entry.exit_code = 0;
      }
    }),
  },
  'a check out of time gives no reason': {
    file: 'verdicts',
    test: "a check that doesn't finish > has failed once its time is up, and the reason says how long it had",
    spoil: (ran) => withSummary(ran, (summary) => {
      for (const entry of summary.checks.filter(({ exit_code: code }) => code === -1)) delete entry.reason;
    }),
  },
  'checks are listed as they ended': {
    file: 'order',
    test: "the order checks are listed in > is the config's within a wave, whichever ended first",
    spoil: (ran) => withSummary(ran, (summary) => { summary.checks = summary.checks.toReversed(); }),
  },
  'a raw file is tidied up': {
    file: 'files',
    test: "the raw files > keep a check's stdout byte for byte, blank lines and tabs included",
    spoil: (ran) => {
      for (const [name, text] of filesNow()) if (name.endsWith('.stdout.txt')) writeFileSync(join(OUT, name), `${text.trim()}\n`);
      return ran;
    },
  },
  'a raw file of an earlier run stays': {
    file: 'files',
    test: 'the raw files > of the run before are gone when the check has nothing to say any more',
    spoil: (ran, { before }) => {
      const now = filesNow();
      for (const [name, text] of before) if (!now.has(name)) writeFileSync(join(OUT, name), text);
      return ran;
    },
  },
  'output_file names a file nobody wrote': {
    file: 'files',
    test: "a check's outputFile > isn't written when the check printed something else, which is kept as text and named by nothing",
    spoil: (ran) => withSummary(ran, (summary) => {
      for (const entry of summary.checks) entry.output_file ??= `${entry.name}.json`;
    }),
  },
  'a run leaves a log beside its directory': {
    file: 'files',
    test: 'the output directory > takes everything a run writes, and the rest of the project stays as it was',
    spoil: (ran) => {
      writeFileSync('checkride.log', ran.stderr);
      return ran;
    },
  },
  'a narrowed run shrinks the baseline': {
    file: 'baseline',
    test: 'a baseline shrinks > by nothing under --only, --skip, or a config or directory from outside the repository',
    spoil: (ran, { args }) => {
      if (args.includes('--only')) writeFileSync('checkride.baseline.json', '{ "schema_version": 1, "slots": { "words": [] } }\n');
      return ran;
    },
  },
  'a name there is none of is passed over': {
    file: 'flags',
    test: 'a list of checks > is refused when it has a name there is none of, with the names there are, and nothing runs',
    spoil: (ran) => (ran.stderr.includes('unknown token') ? { code: 0, stdout: '', stderr: '' } : ran),
  },
  'a run in a GitHub job annotates unasked': {
    file: 'github',
    test: '--annotate github > writes nothing on a green run, and nothing unasked, not even in a GitHub job',
    spoil: (ran) => (process.env['GITHUB_ACTIONS'] === 'true' ? { ...ran, stderr: `${ran.stderr}::error title=broken::why\n` } : ran),
  },
};

/** Run the real executable, and come to the end the fault gives it. */
function main([fault = '', ...args]: readonly string[]): void {
  const before = filesNow();
  const { status, stdout, stderr } = spawnSync(process.execPath, [CLI, ...args], { stdio: ['inherit', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 2 ** 30 });
  const ran = { code: status ?? 1, stdout, stderr };
  const spoilt = FAULTS[fault]?.spoil(ran, { args, before }) ?? ran;
  process.stdout.write(spoilt.stdout);
  process.stderr.write(spoilt.stderr);
  process.exitCode = spoilt.code;
}

// Imported, it's the table alone.
if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === HERE) main(process.argv.slice(2));
