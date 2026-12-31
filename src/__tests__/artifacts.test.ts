import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, test } from 'vitest';

import { SCHEMA_VERSION } from '../adapters.js';
import {
  classifyFreshness,
  formatBytes,
  formatDuration,
  isInside,
  listArtifacts,
  namedOut,
  outLabel,
  parseSummary,
  prepareScratch,
  pruneDroppedTargets as prune,
  readSummary,
  resolveRawOutput,
  runWindowStart,
  statArtifact,
  SUPPORTED_SCHEMA_VERSION,
  tail,
} from '../artifacts/index.js';
import type { Summary } from '../orchestrator/index.js';

const RUN_END_ISO = '2026-07-24T02:15:16.214Z';
const RUN_DURATION_MS = 90_000;
const WINDOW_START = Date.parse(RUN_END_ISO) - RUN_DURATION_MS;

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A temp repo with a `.check/` holding `files` (name → contents), each stamped `mtimeMs`. */
async function fixture(
  files: Record<string, string>,
  mtimeMs = WINDOW_START + 1000,
): Promise<{ root: string; check: string }> {
  const root = await mkdtemp(join(tmpdir(), 'checkride-artifacts-'));
  dirs.push(root);
  const check = join(root, '.check');
  await mkdir(check, { recursive: true });
  const stamp = new Date(mtimeMs);
  await Promise.all(
    Object.entries(files).map(async ([name, contents]) => {
      const path = join(check, name);
      await writeFile(path, contents);
      await utimes(path, stamp, stamp);
    }),
  );
  return { root, check };
}

function summaryJson(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema_version: 1,
    timestamp: RUN_END_ISO,
    ok: true,
    checks_run: 1,
    total_duration_ms: RUN_DURATION_MS,
    checks: [
      { name: 'lint', adapter: 'oxlint', description: 'Lint', ok: true, exit_code: 0, duration_ms: 12, output_file: 'lint.json' },
    ],
    ...over,
  });
}

describe('schema pin', () => {
  // D7: the readers pin to schema 1 deliberately. If the engine bumps its
  // SCHEMA_VERSION, this test is the thing that has to be looked at — the
  // readers must be updated on purpose, never follow a bump silently.
  test('the pinned version matches the engine, so an engine bump is a deliberate update', () => {
    expect(SUPPORTED_SCHEMA_VERSION).toBe(SCHEMA_VERSION);
  });
});

describe('parseSummary', () => {
  test('reads a well-formed summary', () => {
    const read = parseSummary(summaryJson(), '/tmp/summary.json', 5);
    expect(read.state).toBe('ok');
    if (read.state !== 'ok') return;
    expect(read.summary.checks).toHaveLength(1);
    expect(read.mtimeMs).toBe(5);
  });

  test('a bumped schema_version stops the reader rather than being guessed at', () => {
    const read = parseSummary(summaryJson({ schema_version: 2 }), '/tmp/summary.json', 5);
    expect(read.state).toBe('schema-mismatch');
    if (read.state !== 'schema-mismatch') return;
    expect(read.found).toBe(2);
  });

  // An absent `schema_version` is not a version problem at all — it is evidence
  // the file was written by something that is not checkride. Repos with a
  // homegrown `check` script that happens to write `.check/` hit this, and
  // telling them "STOP, unknown schema version" points at the wrong thing.
  test('an absent schema_version is foreign — not written by checkride — not a mismatch', () => {
    const read = parseSummary(JSON.stringify({ ok: true }), '/tmp/summary.json', 5);
    expect(read.state).toBe('foreign');
  });

  test('an explicitly null schema_version stays a mismatch: checkride wrote it, malformed', () => {
    const read = parseSummary(summaryJson({ schema_version: null }), '/tmp/summary.json', 5);
    expect(read.state).toBe('schema-mismatch');
    if (read.state !== 'schema-mismatch') return;
    expect(read.found).toBeNull();
  });

  test('the version check precedes the shape check', () => {
    // A v2 summary may legitimately have a shape this reader cannot narrow;
    // reporting that as "unreadable" would hide the real reason.
    const read = parseSummary(JSON.stringify({ schema_version: 2, checks: 'not an array' }), '/tmp/summary.json', 5);
    expect(read.state).toBe('schema-mismatch');
  });

  test.each([
    ['not valid JSON', 'not json at all'],
    ['not a JSON object', '[1, 2, 3]'],
  ])('%s is unreadable, never a crash', (_label, raw) => {
    expect(parseSummary(raw, '/tmp/summary.json', 5).state).toBe('unreadable');
  });

  test.each([
    ['a mistyped top-level field', summaryJson({ checks_run: 'three' })],
    ['a checks[] entry missing exit_code', summaryJson({ checks: [{ name: 'lint', adapter: null, description: 'x', ok: false, duration_ms: 1, output_file: null }] })],
    ['a non-object checks[] entry', summaryJson({ checks: ['lint'] })],
  ])('%s is unreadable', (_label, raw) => {
    expect(parseSummary(raw, '/tmp/summary.json', 5).state).toBe('unreadable');
  });
});

describe('readSummary', () => {
  test('an absent summary is reported, not thrown', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'checkride-artifacts-'));
    dirs.push(dir);
    const read = await readSummary(join(dir, '.check'));
    expect(read.state).toBe('missing');
    expect(read.path).toContain(join('.check', 'summary.json'));
  });

  test('reads from disk with the file mtime attached', async () => {
    const { check } = await fixture({ 'summary.json': summaryJson() }, WINDOW_START + 2000);
    const read = await readSummary(check);
    expect(read.state).toBe('ok');
    if (read.state !== 'ok') return;
    expect(read.mtimeMs).toBeCloseTo(WINDOW_START + 2000, -1);
  });
});

describe('runWindowStart', () => {
  const base: Summary = {
    schema_version: 1,
    timestamp: RUN_END_ISO,
    ok: true,
    checks_run: 1,
    total_duration_ms: RUN_DURATION_MS,
    run: { partial: false },
    checks: [],
  };

  test('is the run START — timestamp is stamped when the summary is BUILT', () => {
    // Comparing artifacts against `timestamp` alone would call a whole healthy
    // run stale, since every artifact it wrote is older than the summary.
    expect(runWindowStart(base)).toBe(Date.parse(RUN_END_ISO) - RUN_DURATION_MS);
  });

  test('an unparseable timestamp yields no window rather than a wrong one', () => {
    expect(runWindowStart({ ...base, timestamp: 'yesterday' })).toBeNull();
  });
});

describe('classifyFreshness', () => {
  test('a file written during the run is fresh', () => {
    expect(classifyFreshness(WINDOW_START + 500, WINDOW_START)).toEqual({ state: 'fresh', ageMs: null });
  });

  test('a file at exactly the window start is fresh', () => {
    expect(classifyFreshness(WINDOW_START, WINDOW_START).state).toBe('fresh');
  });

  test('an older file is stale and carries its age', () => {
    const fourDays = 4 * 86_400_000;
    expect(classifyFreshness(WINDOW_START - fourDays, WINDOW_START)).toEqual({ state: 'stale', ageMs: fourDays });
  });

  test('no window means unknown, never a guess in either direction', () => {
    expect(classifyFreshness(WINDOW_START, null)).toEqual({ state: 'unknown', ageMs: null });
  });
});

describe('resolveRawOutput', () => {
  test('uses output_file when the summary names one', async () => {
    const { check } = await fixture({ 'lint.json': '{}' });
    const raw = await resolveRawOutput(check, 'lint', 'lint.json', WINDOW_START);
    expect(raw?.chosen.file).toBe('lint.json');
    expect(raw?.chosen.bytes).toBe(2);
  });

  test('falls back to <slot>.stdout.txt when the summary names nothing', async () => {
    // The common case, not the edge: on a full run of this repo, 8 of 17
    // checks carry `output_file: null` while their .stdout.txt sits in .check/.
    const { check } = await fixture({ 'test.stdout.txt': 'FAIL src/x.test.ts' });
    const raw = await resolveRawOutput(check, 'test', null, WINDOW_START);
    expect(raw?.chosen.file).toBe('test.stdout.txt');
  });

  test('falls back to <slot>.json before the streams', async () => {
    const { check } = await fixture({ 'dead.json': '{"a":1}', 'dead.stdout.txt': 'much longer text than the json' });
    const raw = await resolveRawOutput(check, 'dead', null, WINDOW_START);
    expect(raw?.chosen.file).toBe('dead.json');
    expect(raw?.candidates.map((c) => c.file)).toEqual(['dead.json', 'dead.stdout.txt']);
  });

  test('prefers a smaller text sibling over a large JSON file', async () => {
    const { check } = await fixture({ 'test.json': JSON.stringify({ pad: 'y'.repeat(5000) }), 'test.stdout.txt': 'FAILED 1 test' });
    const raw = await resolveRawOutput(check, 'test', 'test.json', WINDOW_START);
    expect(raw?.chosen.file).toBe('test.stdout.txt');
    expect(raw?.candidates).toHaveLength(2);
  });

  test('keeps stderr behind stdout when stdout is already the choice', async () => {
    const { check } = await fixture({ 'build.stdout.txt': 'a long build log here', 'build.stderr.txt': 'oops' });
    const raw = await resolveRawOutput(check, 'build', null, WINDOW_START);
    expect(raw?.chosen.file).toBe('build.stdout.txt');
  });

  test('labels a stale candidate rather than dropping it', async () => {
    const { check } = await fixture({ 'mutation.json': '{}' }, WINDOW_START - 86_400_000);
    const raw = await resolveRawOutput(check, 'mutation', null, WINDOW_START);
    expect(raw?.chosen.freshness.state).toBe('stale');
  });

  test('returns null only when the slot genuinely wrote nothing', async () => {
    const { check } = await fixture({});
    expect(await resolveRawOutput(check, 'spell', null, WINDOW_START)).toBeNull();
  });
});

describe('statArtifact', () => {
  test('neither an output name nor a link can direct a measurement elsewhere', async () => {
    const { root, check } = await fixture({ 'lint.json': 'measured' });
    await writeFile(join(root, 'outside.txt'), 'ignored');
    await symlink(root, join(check, 'linked'));
    await symlink(join(root, 'outside.txt'), join(check, 'file.txt'));
    for (const file of ['../outside.txt', 'linked/outside.txt', 'file.txt', 'other/../lint.json', '/lint.json', 'D:lint.json', '..\\outside.txt']) {
      expect(await statArtifact(check, file, null), file).toBeNull();
    }
    expect((await listArtifacts(check, null)).map((f) => f.file)).toEqual(['lint.json']);
    expect(await listArtifacts(join(check, 'linked'), null)).toEqual([]);
    expect(await resolveRawOutput(check, 'linked/outside', '../outside.txt', null)).toBeNull();
  });

  test('measures a file without opening it', async () => {
    const { check } = await fixture({ 'digest.md': '# failures\n' });
    const file = await statArtifact(check, 'digest.md', WINDOW_START);
    expect(file?.bytes).toBe(11);
    expect(file?.freshness.state).toBe('fresh');
  });

  test('an absent file is null, not a throw', async () => {
    const { check } = await fixture({});
    expect(await statArtifact(check, 'digest.md', WINDOW_START)).toBeNull();
  });

  test('a directory is not an artifact', async () => {
    const { check } = await fixture({});
    await mkdir(join(check, 'coverage'), { recursive: true });
    expect(await statArtifact(check, 'coverage', WINDOW_START)).toBeNull();
  });
});

describe('formatting', () => {
  test.each([
    [0, '0 B'],
    [483, '483 B'],
    [5120, '5.0 KB'],
    [2_411_724, '2.3 MB'],
    [2 * 1024 ** 3, '2.0 GB'],
  ])('formatBytes(%i) is %s', (bytes, expected) => {
    expect(formatBytes(bytes)).toBe(expected);
  });

  test.each([
    [340, '340ms'],
    [1370, '1.4s'],
    [90_000, '1.5m'],
    [4 * 86_400_000, '4.0d'],
  ])('formatDuration(%i) is %s', (ms, expected) => {
    expect(formatDuration(ms)).toBe(expected);
  });

  test('tail keeps the end and says what it dropped', () => {
    const excerpt = tail('a\n\nb\nc\nd\n', 2, 1000);
    expect(excerpt.text).toBe('c\nd');
    expect(excerpt.omittedLines).toBe(2);
    expect(excerpt.totalBytes).toBe(9);
  });

  test('tail trims further to fit the byte budget', () => {
    const excerpt = tail(['1111', '2222', '3333', ''].join('\n'), 10, 6);
    expect(excerpt.text).toBe('3333');
    expect(excerpt.omittedLines).toBe(2);
  });

  test('one line past the byte budget keeps its end, marked, and never splits a character', () => {
    const line = `${'é'.repeat(5000)}the end`;
    const excerpt = tail(`first\n${line}`, 10, 100);
    expect(Buffer.byteLength(excerpt.text, 'utf8')).toBeLessThanOrEqual(100);
    expect(excerpt.text).toMatch(/^…é+the end$/);
    expect(excerpt.omittedLines).toBe(1);
  });

  test('tail of nothing is nothing', () => {
    expect(tail('   \n\n', 10, 100).text).toBe('');
  });
});

describe('the output directory', () => {
  test('namedOut takes --out, then CHECKRIDE_OUT, resolved against the working directory', () => {
    expect(namedOut('/repo', 'out-a', {})).toBe('/repo/out-a');
    expect(namedOut('/repo', undefined, { CHECKRIDE_OUT: '/tmp/b' })).toBe('/tmp/b');
    expect(namedOut('/repo', 'out-a', { CHECKRIDE_OUT: '/tmp/b' })).toBe('/repo/out-a');
  });

  test('namedOut is null when neither names one, and an empty variable counts as unset', () => {
    expect(namedOut('/repo', undefined, {})).toBeNull();
    expect(namedOut('/repo', undefined, { CHECKRIDE_OUT: '' })).toBeNull();
  });

  test('--out with no directory is a usage error, never the default', () => {
    expect(() => namedOut('/repo', '', {})).toThrow('--out was passed with no directory');
  });

  test('outLabel is relative inside the working directory and absolute outside it', () => {
    expect(outLabel('/repo', '/repo/.check')).toBe('.check');
    expect(outLabel('/repo', '/repo/build/artifacts')).toBe(join('build', 'artifacts'));
    expect(outLabel('/repo', '/repo')).toBe('.');
    expect(outLabel('/repo', '/elsewhere/out')).toBe('/elsewhere/out');
    expect(outLabel('/repo', '/repo-two/out')).toBe('/repo-two/out');
  });

  test('isInside compares real paths, so a symlinked root and a missing child still agree', async () => {
    const root = await mkdtemp(join(tmpdir(), 'checkride-out-'));
    dirs.push(root);
    await mkdir(join(root, 'repo'));
    await symlink(join(root, 'repo'), join(root, 'link'));
    expect(isInside(join(root, 'link'), join(root, 'repo', 'not-yet', 'out'))).toBe(true);
    expect(isInside(join(root, 'link'), join(root, 'other'))).toBe(false);
    expect(outLabel(join(root, 'link'), join(root, 'repo', 'out'))).toBe('out');
  });
});

/** A root user writes through any mode bits, so read-only fixtures prove nothing there. */
const asRoot = process.getuid?.() === 0;

describe('prepareScratch', () => {
  test('creates <root>/.check and reports nothing to stop on', async () => {
    const root = await mkdtemp(join(tmpdir(), 'checkride-scratch-'));
    dirs.push(root);
    expect(await prepareScratch(root)).toBeNull();
    expect(await prepareScratch(root)).toBeNull();
  });

  test.skipIf(asRoot)('a read-only .check is the scratch skip reason (F29)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'checkride-scratch-'));
    dirs.push(root);
    await mkdir(join(root, '.check'), { mode: 0o555 });
    try {
      expect(await prepareScratch(root)).toBe('needs a writable ./.check for scratch files');
    } finally {
      await chmod(join(root, '.check'), 0o755);
    }
  });
});

/** Write a summary checkride could have written into `dir`, listing `targets` and `checks`. */
async function writeSummary(dir: string, targets: unknown, checks: readonly unknown[] = []): Promise<void> {
  const summary = { schema_version: SCHEMA_VERSION, timestamp: RUN_END_ISO, ok: true, checks_run: 0, total_duration_ms: 1, run: { partial: false }, targets, checks };
  await writeFile(join(dir, 'summary.json'), JSON.stringify(summary));
}

/** The summary entry of target `target`'s lint check, which wrote `<target>/lint.json`; `over` replaces any field. */
function lintCheck(target: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: `${target}:lint`,
    target,
    slot: 'lint',
    adapter: 'oxlint',
    description: 'Oxlint',
    ok: true,
    exit_code: 0,
    duration_ms: 1,
    output_file: `${target}/lint.json`,
    ...over,
  };
}

/**
 * A repo at `<tmp>/repo` whose output directory `<tmp>/out` holds a summary
 * listing `targets`, with a lint check for each name in `made`, and the
 * files that check wrote in that target's directory.
 */
async function outWith(targets: unknown, made: readonly string[]): Promise<{ repo: string; out: string }> {
  const tmp = await mkdtemp(join(tmpdir(), 'checkride-prune-'));
  dirs.push(tmp);
  const repo = join(tmp, 'repo');
  const out = join(tmp, 'out');
  await mkdir(repo);
  await mkdir(out);
  await writeSummary(out, targets, made.map((name) => lintCheck(name)));
  for (const name of made) {
    await mkdir(join(out, name), { recursive: true });
    await writeFile(join(out, name, 'lint.json'), '{}');
    await writeFile(join(out, name, 'lint.stderr.txt'), 'note\n');
  }
  return { repo, out };
}

const listed = (...names: string[]): unknown[] => names.map((name) => ({ name, pack: 'ts', root: `apps/${name}` }));

/** Only a suite's own directory can use a previous summary alone for cleanup. */
async function pruneDroppedTargets(out: string, repo: string, kept: readonly string[]): Promise<void> {
  await prune(out, repo, kept, { read: await readSummary(out), owned: null });
}

describe('pruneDroppedTargets (R9, D57)', () => {
  test('a hand-edited target name cannot clear another suite or generated snippets', async () => {
    const names = ['suites', 'doc-snippets'];
    const { repo, out } = await outWith(listed(...names), names);
    await pruneDroppedTargets(out, repo, []);
    for (const name of names) expect(existsSync(join(out, name, 'lint.json'))).toBe(true);
  });

  test('clears the listed targets the config dropped, files and folder, and keeps the ones it still has', async () => {
    const { repo, out } = await outWith(listed('web', 'old'), ['web', 'old']);
    await pruneDroppedTargets(out, repo, ['web']);
    expect(await statArtifact(join(out, 'web'), 'lint.json', null)).not.toBeNull();
    expect(existsSync(join(out, 'old'))).toBe(false);
  });

  test("a dropped target's folder loses only the files its checks wrote, and stays while anything else is in it", async () => {
    const { repo, out } = await outWith(listed('old'), ['old']);
    await writeFile(join(out, 'old', 'notes.md'), 'mine\n');
    await mkdir(join(out, 'old', 'drafts'));
    await pruneDroppedTargets(out, repo, []);
    expect(await statArtifact(join(out, 'old'), 'lint.json', null)).toBeNull();
    expect(await statArtifact(join(out, 'old'), 'lint.stderr.txt', null)).toBeNull();
    expect(await statArtifact(join(out, 'old'), 'notes.md', null)).not.toBeNull();
    expect(existsSync(join(out, 'old', 'drafts'))).toBe(true);
  });

  test('a crafted slot or output_file never names a file outside the directory', async () => {
    const { repo, out } = await outWith(listed('old'), []);
    const crafted = [
      lintCheck('old', { slot: '../escape', output_file: 'old/../escape.json' }),
      lintCheck('old', { slot: 'probe', output_file: 'other/lint.json' }),
    ];
    await writeSummary(out, listed('old'), crafted);
    await mkdir(join(out, 'old'));
    await mkdir(join(out, 'other'));
    for (const file of ['escape.stdout.txt', 'escape.json', 'other/lint.json', 'old/probe.json']) await writeFile(join(out, file), '{}');
    await pruneDroppedTargets(out, repo, []);
    for (const file of ['escape.stdout.txt', 'escape.json', 'other/lint.json']) expect(existsSync(join(out, file)), file).toBe(true);
    expect(existsSync(join(out, 'old'))).toBe(false);
  });

  test("takes a file in a folder with it, a check's own or its outputFile, and the folders that leaves empty", async () => {
    const { repo, out } = await outWith(listed('old'), []);
    await writeSummary(out, listed('old'), [lintCheck('old', { slot: 'db/lint', output_file: 'old/reports/deep/lint.json' })]);
    await mkdir(join(out, 'old', 'db'), { recursive: true });
    await mkdir(join(out, 'old', 'reports', 'deep'), { recursive: true });
    for (const file of ['db/lint.stderr.txt', 'reports/deep/lint.json', 'reports/mine.md']) await writeFile(join(out, 'old', file), '{}');
    await pruneDroppedTargets(out, repo, []);
    expect(existsSync(join(out, 'old', 'db'))).toBe(false);
    expect(await readdir(join(out, 'old', 'reports'))).toEqual(['mine.md']);
    await rm(join(out, 'old', 'reports', 'mine.md'));
    await mkdir(join(out, 'old', 'reports', 'deep'));
    await writeFile(join(out, 'old', 'reports', 'deep', 'lint.json'), '{}');
    await pruneDroppedTargets(out, repo, []);
    expect(existsSync(join(out, 'old'))).toBe(false);
  });

  test('deletes nothing behind a folder that is a link, out of the directory or within it', async () => {
    const { repo, out } = await outWith(listed('old'), []);
    const checks = [lintCheck('old', { slot: 'a/lint', output_file: 'old/b/deep/lint.json' }), lintCheck('old', { slot: 'c/lint' })];
    await writeSummary(out, listed('old'), checks);
    await mkdir(join(repo, 'src', 'deep'), { recursive: true });
    await mkdir(join(out, 'old', 'kept'), { recursive: true });
    const beyond = [join(repo, 'src', 'lint.json'), join(repo, 'src', 'deep', 'lint.json'), join(out, 'old', 'kept', 'lint.json')];
    for (const file of beyond) await writeFile(file, 'mine\n');
    await symlink(join(repo, 'src'), join(out, 'old', 'a'));
    await symlink(join(repo, 'src'), join(out, 'old', 'b'));
    await symlink('kept', join(out, 'old', 'c'));
    await pruneDroppedTargets(out, repo, []);
    for (const file of beyond) expect(existsSync(file), file).toBe(true);
    await rm(join(repo, 'src', 'deep', 'lint.json'));
    await pruneDroppedTargets(out, repo, []);
    expect(existsSync(join(repo, 'src', 'deep')), 'an empty folder behind a link').toBe(true);
  });

  test('deletes nothing when no summary checkride wrote is there to list targets', async () => {
    const { repo, out } = await outWith(listed('old'), ['old']);
    await writeFile(join(out, 'summary.json'), JSON.stringify({ targets: listed('old'), checks: [lintCheck('old')] }));
    await pruneDroppedTargets(out, repo, []);
    expect(await statArtifact(join(out, 'old'), 'lint.json', null)).not.toBeNull();
    await rm(join(out, 'summary.json'));
    await pruneDroppedTargets(out, repo, []);
    expect(await statArtifact(join(out, 'old'), 'lint.json', null)).not.toBeNull();
  });

  test('never follows a name that is not a target name out of the directory', async () => {
    const { repo, out } = await outWith([{ name: '../repo' }, { name: '.git' }, { name: 'Old' }, { name: 7 }], ['.git', 'Old']);
    await writeFile(join(repo, 'lint.json'), 'mine\n');
    await pruneDroppedTargets(out, repo, []);
    expect(await statArtifact(repo, 'lint.json', null)).not.toBeNull();
    expect(await statArtifact(join(out, '.git'), 'lint.json', null)).not.toBeNull();
    expect(await statArtifact(join(out, 'Old'), 'lint.json', null)).not.toBeNull();
  });

  test('leaves a symlink, a file, and a directory that holds the repo where they are', async () => {
    const { repo, out } = await outWith(listed('linked', 'file'), []);
    await writeSummary(out, listed('linked', 'file'), [lintCheck('linked'), lintCheck('file')]);
    await mkdir(join(repo, 'elsewhere'));
    await writeFile(join(repo, 'elsewhere', 'lint.json'), 'mine\n');
    await symlink(join(repo, 'elsewhere'), join(out, 'linked'));
    await writeFile(join(out, 'file'), 'not a directory\n');
    await pruneDroppedTargets(out, repo, []);
    expect(existsSync(join(out, 'linked', 'lint.json'))).toBe(true);
    expect(await statArtifact(join(out, 'linked'), 'lint.json', null)).toBeNull();
    expect(await statArtifact(out, 'file', null)).not.toBeNull();
    // An output directory one level above the repo puts `<out>/repo` on the repo itself.
    const above = join(repo, '..');
    await writeFile(join(repo, 'lint.json'), 'mine too\n');
    await writeSummary(above, listed('repo'), [lintCheck('repo')]);
    await pruneDroppedTargets(above, repo, []);
    expect(await statArtifact(repo, 'lint.json', null)).not.toBeNull();
    expect(await statArtifact(join(repo, 'elsewhere'), 'lint.json', null)).not.toBeNull();
  });
});
