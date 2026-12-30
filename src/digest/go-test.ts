/**
 * What a `go test -json` run says about its tests, for the reader of a red
 * check: which tests failed, with the last lines each printed, which were
 * still running when the run stopped, and which packages failed without a
 * failing test, a build failure or a panic outside any test among them.
 *
 * The raw `test.jsonl` holds every event, often megabytes of them, and its last
 * lines are package summaries that name no test, so a tail of it never says
 * which test failed. This reads the events instead. It is a reader's view, not
 * a parser the baseline keys with: a test's verdict is its run's, and tests are
 * never grandfathered.
 *
 * A test that failed because a subtest did is left out, as is a test still
 * running only because a subtest is: the leaf names what to look at. A test
 * paused to wait for its parallel siblings isn't running, so it's not listed
 * either. One that ran and never finished, when the check's timeout killed
 * the run, is listed as running.
 */

import { parseJson } from '../artifacts/index.js';
import { isRecord } from '../json.js';

/** One test, or one package that failed outside any test, with the last lines it printed. */
export type GoTestCase = { pkg: string; test: string | null; output: string[] };

/** The tests a run failed, the ones it left running, and the packages that failed with no failing test. */
export type GoTestReport = { failed: GoTestCase[]; running: GoTestCase[] };

/** How many of a test's output lines the report keeps: its last ones, where `go test` prints why it failed. */
const OUTPUT_LINES = 5;

/** One `go test -json` event, the fields this reads. */
type GoTestEvent = { action: string; pkg: string; test: string | null; output: string | null; failedBuild: string | null };

/** A test's state so far: its last action and its last output lines, and, for a package a failed build failed, whose build that was. */
type TestState = { pkg: string; test: string | null; action: string; output: string[]; failedBuild: string | null };

/** The actions that say something of a test without changing what it's doing: the metadata `t.Attr` and `t.ArtifactDir` report. */
const METADATA: ReadonlySet<string> = new Set(['attr', 'artifacts']);

/** A field of an event as a string, or `null` when it carries none. */
function textOf(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/** One line of `go test -json` as an event, or `null` for a line that isn't one. */
function eventOf(line: string): GoTestEvent | null {
  const parsed = parseJson(line);
  if (!isRecord(parsed) || typeof parsed['Action'] !== 'string') return null;
  const failedBuild = textOf(parsed['FailedBuild']);
  return {
    // A build's output is the package's, as `go test` reports a failed build.
    action: parsed['Action'] === 'build-output' ? 'output' : parsed['Action'],
    pkg: textOf(parsed['Package']) ?? builtPackage(textOf(parsed['ImportPath']) ?? ''),
    test: textOf(parsed['Test']),
    output: textOf(parsed['Output']),
    failedBuild: failedBuild === null ? null : builtPackage(failedBuild),
  };
}

/**
 * The package a build event is about. Go 1.24 and later report a build apart,
 * under its `ImportPath`: `example.com/c [example.com/c.test]` is a build of
 * `example.com/c`.
 */
function builtPackage(importPath: string): string {
  return importPath.replace(/ \[.*\]$/, '');
}

/** Whether an output line says something a reader wants: not `go test`'s own `=== RUN` bookkeeping. */
function meaningful(line: string): boolean {
  return line.trim() !== '' && !/^=== (RUN|PAUSE|CONT|NAME|ATTR|ARTIFACTS)\s/.test(line);
}

/** The id a package's state, or a test's in it, is held under. */
function idOf(pkg: string, test: string | null): string {
  return `${pkg}\u0000${test ?? ''}`;
}

/** Fold one event into the states, by package and test. */
function record(states: Map<string, TestState>, event: GoTestEvent): void {
  const id = idOf(event.pkg, event.test);
  const state = states.get(id) ?? { pkg: event.pkg, test: event.test, action: event.action, output: [], failedBuild: null };
  if (event.action === 'output') {
    const line = (event.output ?? '').replace(/\n$/, '');
    if (meaningful(line)) state.output = [...state.output, line].slice(-OUTPUT_LINES);
  } else if (!METADATA.has(event.action)) {
    state.action = event.action;
    state.failedBuild = event.failedBuild;
  }
  states.set(id, state);
}

/**
 * `state`, a package that failed, with what the build that failed it printed
 * in place of its own output: a package whose dependency doesn't compile
 * says only `[build failed]` itself.
 */
function withBuildOutput(state: TestState, states: ReadonlyMap<string, TestState>): TestState {
  const build = state.failedBuild === null || state.failedBuild === state.pkg ? undefined : states.get(idOf(state.failedBuild, null));
  return build === undefined || build.output.length === 0 ? state : { ...state, output: build.output };
}

/** Whether `state` names a test another state names a subtest of, so the leaf says more. */
function hasSubtestIn(state: TestState, others: readonly TestState[]): boolean {
  return others.some((o) => o.pkg === state.pkg && o.test !== null && state.test !== null && o.test.startsWith(`${state.test}/`));
}

/** The cases a report lists from states in one condition: tests only the leaves of, packages as they are. */
function leaves(states: readonly TestState[]): GoTestCase[] {
  return states.filter((s) => !hasSubtestIn(s, states)).map(({ pkg, test, output }) => ({ pkg, test, output }));
}

/**
 * The report a `go test -json` run's stdout makes, or `null` when no line of
 * it is an event, as when a build failed before any test ran and `go` printed
 * text. A package lands in `failed` only when it failed with no failing test.
 */
export function goTestReport(stdout: string): GoTestReport | null {
  const states = new Map<string, TestState>();
  for (const line of stdout.split('\n')) {
    const event = eventOf(line);
    if (event !== null) record(states, event);
  }
  if (states.size === 0) return null;
  const all = [...states.values()];
  const failedTests = all.filter((s) => s.test !== null && s.action === 'fail');
  const failedPackages = all
    .filter((s) => s.test === null && s.action === 'fail' && !failedTests.some((t) => t.pkg === s.pkg))
    .map((s) => withBuildOutput(s, states));
  const running = all.filter((s) => s.test !== null && (s.action === 'run' || s.action === 'cont'));
  return { failed: [...leaves(failedTests), ...leaves(failedPackages)], running: leaves(running) };
}

/** How a case names itself: its package and test, or its package alone. */
export function caseName(c: GoTestCase): string {
  return c.test === null ? `${c.pkg} (package)` : `${c.pkg} ${c.test}`;
}
