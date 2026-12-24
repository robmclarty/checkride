/**
 * The conformance suite can fail.
 *
 * A suite that has only ever met an executable that works proves nothing by
 * being green. Each fault in `test/conformance/broken.ts` breaks one promise
 * the way a rewrite could: here the suite runs against checkride with that one
 * fault in it, and the test that holds the promise has to go red. The same
 * tests first run through the same wrapper with no fault in it and have to
 * pass, so a wrapper that can't start is never taken for a fault that was
 * caught. A test that was renamed and left behind in the table runs nowhere,
 * and fails here too.
 */

import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import type { Fault } from '../conformance/broken.js';
import { FAULTS } from '../conformance/broken.js';

const execFileP = promisify(execFile);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const VITEST = join(ROOT, 'node_modules', 'vitest', 'vitest.mjs');
const BROKEN = join(ROOT, 'test', 'conformance', 'broken.ts');

/** How many runs of the suite go at once, each a vitest of its own. */
const AT_ONCE = 3;

/** What vitest's JSON reporter writes, as far as it's read here. */
type Report = { testResults: { assertionResults: { ancestorTitles: string[]; title: string; status: string }[] }[] };

describe('the conformance suite', () => {
  let dir: string;
  const verdicts = new Map<string, Record<string, string>>();

  /** Run the tests of `faults` against checkride with the fault `name` in it: each test that ran, and how it ended. */
  async function verdictsOn(name: string, faults: readonly Fault[]): Promise<Record<string, string>> {
    const home = await mkdtemp(join(dir, 'fault-'));
    const bin = join(home, 'checkride');
    const report = join(home, 'report.json');
    await writeFile(bin, `#!/bin/sh\nexec '${process.execPath}' '${BROKEN}' '${name}' "$@"\n`, { mode: 0o755 });
    const files = [...new Set(faults.map(({ file }) => `test/conformance/${file}.test.ts`))];
    const names = faults.map((fault) => fault.test.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`));
    const args = ['run', '--config', 'vitest.conformance.config.ts', '--maxWorkers', String(AT_ONCE), '--testNamePattern', `^(${names.join('|')})$`, '--reporter=json', `--outputFile=${report}`, ...files];
    // A red suite exits 1, which is the answer looked for. The report says which test it was.
    await execFileP(process.execPath, [VITEST, ...args], { cwd: ROOT, env: { ...process.env, CHECKRIDE_BIN: bin } }).catch(() => {});
    const { testResults }: Report = JSON.parse(await readFile(report, 'utf8'));
    const ran = testResults.flatMap(({ assertionResults }) => assertionResults).filter(({ status }) => status !== 'skipped');
    return Object.fromEntries(ran.map(({ ancestorTitles, title, status }) => [[...ancestorTitles, title].join(' > '), status]));
  }

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'checkride-conformance-canary-'));
    verdicts.set('none', await verdictsOn('none', Object.values(FAULTS)));
    const waiting = Object.entries(FAULTS);
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      for (let next = waiting.shift(); next !== undefined; next = waiting.shift()) {
        const [name, fault] = next;
        verdicts.set(name, await verdictsOn(name, [fault]));
      }
    }));
  });

  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

  test('passes on checkride behind a wrapper that breaks nothing', () => {
    expect(verdicts.get('none')).toEqual(Object.fromEntries(Object.values(FAULTS).map((fault) => [fault.test, 'passed'])));
  });

  test.each(Object.entries(FAULTS))('goes red when %s', (name, fault) => {
    expect(verdicts.get(name)).toEqual({ [fault.test]: 'failed' });
  });
});
