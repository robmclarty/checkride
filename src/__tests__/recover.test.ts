import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import type { Baseline } from '../baseline/index.js';
import { historicalHint, readShards, recoverShards, shardMap } from '../baseline/index.js';
import type { GitResult, GitRunner } from '../git.js';
import type { Out } from '../orchestrator/index.js';
import { runRecover } from '../recover.js';

function sink(): { out: Out; text: () => string } {
  const lines: string[] = [];
  return { out: { write: (t: string) => { lines.push(t); return true; } }, text: () => lines.join('') };
}

const base = (slots: Record<string, string[]>): Baseline => ({ schema_version: 1, slots });
const blob = (slots: Record<string, string[]>): string => JSON.stringify(base(slots));

type FakeRepo = { log?: { sha: string; blob?: string }[]; dirty?: boolean };

function answerShow(opts: FakeRepo, spec: string): GitResult {
  const sha = spec.split(':')[0] ?? '';
  const rev = (opts.log ?? []).find((r) => r.sha === sha);
  if (rev?.blob === undefined) return { ok: false, error: 'failed', detail: 'path does not exist' };
  return { ok: true, stdout: rev.blob };
}

function answer(opts: FakeRepo, args: readonly string[]): GitResult {
  const sub = args[0] ?? '';
  if (sub === 'rev-parse') return { ok: true, stdout: '/repo\n\nfalse\n' };
  if (sub === 'log') {
    const records = (opts.log ?? []).map(
      (r) => `${r.sha}\x1f${r.sha.slice(0, 7)}\x1f2026-07-30T12:00:00-04:00\x1fAda L.\x1fa commit\x1e`,
    );
    return { ok: true, stdout: records.join('\n') };
  }
  if (sub === 'show') return answerShow(opts, args[1] ?? '');
  if (sub === 'status') return { ok: true, stdout: opts.dirty ? ' M checkride.baseline.json\n' : '' };
  return { ok: false, error: 'failed', detail: `unexpected: ${sub}` };
}

/** A scripted git for unit tests: one snapshot history plus a status answer. */
function fakeGit(opts: FakeRepo): GitRunner {
  return (args: readonly string[]): Promise<GitResult> => Promise.resolve(answer(opts, args));
}

const SHA = 'f'.padEnd(40, '0');

describe('runRecover (unit, injected git)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-recover-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const baselinePath = (): string => join(dir, 'checkride.baseline.json');
  const readWritten = async (): Promise<Baseline> => JSON.parse(await readFile(baselinePath(), 'utf8')) as Baseline;

  test('list mode renders the candidate table on stdout only, exit 0', async () => {
    await writeFile(baselinePath(), blob({ lint: ['a'] }));
    const out = sink();
    const err = sink();
    const result = await runRecover({
      cwd: dir, git: fakeGit({ log: [{ sha: SHA, blob: blob({ lint: ['a', 'b', 'c'] }) }] }),
      stdout: out.out, stderr: err.out,
    });
    expect(result.exitCode).toBe(0);
    const text = out.text();
    expect(text).toContain('present, 1 key(s) across 1 slot(s)');
    expect(text).toContain('| 1 | union (1 snapshot(s) + current) |');
    expect(text).toContain(`| 2 | snapshot | ${SHA.slice(0, 7)} | 2026-07-30 | Ada L. | 3 | +2 / −0 |`);
    expect(err.text()).toBe('');
  });

  test('a concurrent edit during the history scan survives an apply', async () => {
    const history = fakeGit({ log: [{ sha: SHA, blob: blob({ lint: ['was'] }) }] });
    const newer = blob({ lint: ['incoming'] });
    const git: GitRunner = async (args) => {
      if (args[0] === 'log') await writeFile(baselinePath(), newer);
      return history(args);
    };
    await expect(runRecover({ cwd: dir, git, pick: 'union', stdout: sink().out, stderr: sink().out }))
      .rejects.toThrow(/checkride.baseline.json changed while preparing the baseline/);
    expect(await readFile(baselinePath(), 'utf8')).toBe(newer);
  });

  test('a dirty working-tree baseline is said in the listing header', async () => {
    await writeFile(baselinePath(), blob({ lint: ['a'] }));
    const out = sink();
    await runRecover({ cwd: dir, git: fakeGit({ log: [], dirty: true }), stdout: out.out, stderr: sink().out });
    expect(out.text()).toContain('with uncommitted changes');
  });

  test('an unparseable current file is named in the listing, and recovery still works', async () => {
    await writeFile(baselinePath(), '<<<<<<< HEAD\n{ mangled\n');
    const out = sink();
    await runRecover({
      cwd: dir, git: fakeGit({ log: [{ sha: SHA, blob: blob({ lint: ['a'] }) }] }),
      stdout: out.out, stderr: sink().out,
    });
    expect(out.text()).toContain('present but unparseable');
    expect(out.text()).toContain('snapshot');
  });

  test('never-committed file: list says so at exit 0; --pick is exit-2 material', async () => {
    const out = sink();
    const result = await runRecover({ cwd: dir, git: fakeGit({ log: [] }), stdout: out.out, stderr: sink().out });
    expect(result.exitCode).toBe(0);
    expect(out.text()).toContain('No committed history');
    await expect(
      runRecover({ cwd: dir, git: fakeGit({ log: [] }), pick: '1', stdout: sink().out, stderr: sink().out }),
    ).rejects.toThrow('nothing to pick');
  });

  test('the default apply is a union: uncommitted current keys survive', async () => {
    await writeFile(baselinePath(), blob({ lint: ['mine'] }));
    const err = sink();
    const out = sink();
    await runRecover({
      cwd: dir, git: fakeGit({ log: [{ sha: SHA, blob: blob({ lint: ['old-a', 'old-b'] }) }], dirty: true }),
      pick: SHA.slice(0, 8), stdout: out.out, stderr: err.out,
    });
    expect((await readWritten()).slots['lint']).toEqual(['mine', 'old-a', 'old-b']);
    expect(err.text()).toContain('+2 key(s) restored');
    expect(err.text()).toContain('review with `git diff` and commit');
    expect(out.text()).toBe(''); // apply is stderr prose; stdout stays machine-clean
  });

  test('--exact writes the snapshot verbatim on a clean tree', async () => {
    await writeFile(baselinePath(), blob({ lint: ['mine'] }));
    await runRecover({
      cwd: dir, git: fakeGit({ log: [{ sha: SHA, blob: blob({ lint: ['old'] }) }] }),
      pick: SHA.slice(0, 8), exact: true, stdout: sink().out, stderr: sink().out,
    });
    expect((await readWritten()).slots).toEqual({ lint: ['old'] });
  });

  test('--exact refuses a dirty baseline and leaves the file untouched', async () => {
    await writeFile(baselinePath(), blob({ lint: ['mine'] }));
    await expect(
      runRecover({
        cwd: dir, git: fakeGit({ log: [{ sha: SHA, blob: blob({ lint: ['old'] }) }], dirty: true }),
        pick: '1', exact: true, stdout: sink().out, stderr: sink().out,
      }),
    ).rejects.toThrow('uncommitted changes');
    expect((await readWritten()).slots).toEqual({ lint: ['mine'] });
  });

  test('--exact without --pick is a usage error', async () => {
    await expect(
      runRecover({ cwd: dir, git: fakeGit({ log: [] }), exact: true, stdout: sink().out, stderr: sink().out }),
    ).rejects.toThrow('--exact requires --pick');
  });

  test('--dry-run previews the per-slot delta with the elision cap and writes nothing', async () => {
    const keys = Array.from({ length: 25 }, (_, i) => `k${String(i).padStart(2, '0')}`);
    const out = sink();
    await runRecover({
      cwd: dir, git: fakeGit({ log: [{ sha: SHA, blob: blob({ lint: keys }) }] }),
      pick: '1', dryRun: true, stdout: out.out, stderr: sink().out,
    });
    expect(existsSync(baselinePath())).toBe(false);
    const text = out.text();
    expect(text).toContain('lint — 25 restored');
    expect(text).toContain('… and 5 more');
    expect(text).not.toContain('k24'); // beyond the cap
  });

  test('a pick that changes nothing writes nothing and says so', async () => {
    await writeFile(baselinePath(), blob({ lint: ['a', 'b'] }));
    const err = sink();
    const written = await readFile(baselinePath(), 'utf8');
    await runRecover({
      cwd: dir, git: fakeGit({ log: [{ sha: SHA, blob: blob({ lint: ['a'] }) }] }),
      pick: '1', stdout: sink().out, stderr: err.out,
    });
    expect(err.text()).toContain('nothing to write');
    expect(await readFile(baselinePath(), 'utf8')).toBe(written); // untouched
  });

  test('--pick resolves by index, sha prefix, and the union keyword; rejects the rest', async () => {
    await writeFile(baselinePath(), blob({ lint: ['mine'] }));
    const git = (): GitRunner => fakeGit({ log: [{ sha: SHA, blob: blob({ lint: ['old'] }) }] });
    await expect(
      runRecover({ cwd: dir, git: git(), pick: '9', stdout: sink().out, stderr: sink().out }),
    ).rejects.toThrow('out of range');
    await expect(
      runRecover({ cwd: dir, git: git(), pick: 'not-hex', stdout: sink().out, stderr: sink().out }),
    ).rejects.toThrow('sha prefix');
    await expect(
      runRecover({ cwd: dir, git: git(), pick: 'abcd', stdout: sink().out, stderr: sink().out }),
    ).rejects.toThrow('matches none');
    await runRecover({ cwd: dir, git: git(), pick: 'union', stdout: sink().out, stderr: sink().out });
    expect((await readWritten()).slots['lint']).toEqual(['mine', 'old']);
  });

  test('a sha prefix of digits alone is a sha, and three digits or fewer are a listing number', async () => {
    const digits = '1234567'.padEnd(40, '0');
    const git = (): GitRunner => fakeGit({ log: [{ sha: digits, blob: blob({ lint: ['old'] }) }] });
    await expect(runRecover({ cwd: dir, git: git(), pick: '123', stdout: sink().out, stderr: sink().out })).rejects.toThrow('--pick 123 is out of range');
    await runRecover({ cwd: dir, git: git(), pick: '1234567', stdout: sink().out, stderr: sink().out });
    expect((await readWritten()).slots['lint']).toEqual(['old']);
  });

  test("history whose every copy can't be read says so, not that the file matches it", async () => {
    await writeFile(baselinePath(), blob({ lint: ['a'] }));
    const out = sink();
    await runRecover({ cwd: dir, git: fakeGit({ log: [{ sha: SHA, blob: '<<<<<<< HEAD\n{ mangled' }] }), stdout: out.out, stderr: sink().out });
    expect(out.text()).toContain(`skipped 1 unreadable snapshot(s): ${SHA.slice(0, 7)}`);
    expect(out.text()).toContain('None of those commits holds a baseline that can be read — nothing to recover.');
    // A copy that reads, and matches, still says it matches.
    const matching = sink();
    await runRecover({ cwd: dir, git: fakeGit({ log: [{ sha: SHA, blob: blob({ lint: ['a'] }) }] }), stdout: matching.out, stderr: sink().out });
    expect(matching.text()).toContain('The current file matches every recent committed state — nothing to recover.');
  });

  test('a preview prints a control character in a key or a check name escaped', async () => {
    const out = sink();
    await runRecover({
      cwd: dir, git: fakeGit({ log: [{ sha: SHA, blob: blob({ 'li\u0007nt': ['src/\u001b[31ma.ts:x:m'] }) }] }),
      pick: '1', dryRun: true, stdout: out.out, stderr: sink().out,
    });
    expect(out.text()).toContain('## li\\u0007nt — 1 restored');
    expect(out.text()).toContain('- src/\\u001b[31ma.ts:x:m');
    expect(out.text()).not.toContain('\u001b');
  });

  test('recovers when the baseline file itself was deleted', async () => {
    const err = sink();
    await runRecover({
      cwd: dir, git: fakeGit({ log: [{ sha: SHA, blob: blob({ lint: ['a', 'b'] }) }] }),
      pick: '1', stdout: sink().out, stderr: err.out,
    });
    expect((await readWritten()).slots['lint']).toEqual(['a', 'b']);
    expect(err.text()).toContain('+2 key(s) restored');
  });

  test('--json emits the machine listing on stdout', async () => {
    await writeFile(baselinePath(), blob({ lint: ['a'] }));
    const out = sink();
    await runRecover({
      cwd: dir, git: fakeGit({ log: [{ sha: SHA, blob: blob({ lint: ['a', 'b'] }) }] }),
      json: true, stdout: out.out, stderr: sink().out,
    });
    const listing = JSON.parse(out.text()) as {
      schema_version: number;
      file: { state: string; keys: number; dirty: boolean };
      candidates: { kind: string; index: number; restored: number; sha?: string }[];
    };
    expect(listing.schema_version).toBe(1);
    expect(listing.file).toEqual({ state: 'ok', keys: 1, dirty: false });
    expect(listing.candidates.map((c) => c.kind)).toEqual(['union', 'snapshot']);
    expect(listing.candidates[1]?.sha).toBe(SHA);
  });
});

/** Is a real git usable here? Collected once; the integration suite skips without it. */
const gitAvailable = ((): boolean => {
  try {
    execFileSync('git', ['--version'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
})();

const git = (cwd: string, ...args: string[]): string =>
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=T', ...args], { cwd, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });

/** The incident, in miniature: a rich committed baseline, then a mutilating commit. */
async function seedIncident(cwd: string): Promise<string> {
  git(cwd, 'init', '-q');
  const keys = Array.from({ length: 12 }, (_, i) => `src/a.ts:rule-${i}:message ${i}`);
  await writeFile(join(cwd, 'checkride.baseline.json'), `${JSON.stringify(base({ lint: keys, spell: ['s1'] }), null, 2)}\n`);
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-q', '-m', 'adopt checkride with a baseline');
  const richSha = git(cwd, 'rev-parse', 'HEAD').trim();
  await writeFile(join(cwd, 'checkride.baseline.json'), `${JSON.stringify(base({ lint: ['src/a.ts:rule-0:message 0'] }), null, 2)}\n`);
  git(cwd, 'add', '.');
  git(cwd, 'commit', '-q', '-m', 'merge develop (entries silently dropped)');
  return richSha;
}

describe.skipIf(!gitAvailable)('runRecover (integration, real git)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-recover-git-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  test('lists the pre-damage state and restores it additively', async () => {
    const richSha = await seedIncident(dir);
    const out = sink();
    const list = await runRecover({ cwd: dir, stdout: out.out, stderr: sink().out });
    expect(list.exitCode).toBe(0);
    expect(out.text()).toContain(richSha.slice(0, 7));
    expect(out.text()).toContain('+12 / −0'); // union row: 11 lint keys + spell back

    const err = sink();
    await runRecover({ cwd: dir, pick: richSha, stdout: sink().out, stderr: err.out });
    expect(err.text()).toContain('+12 key(s) restored');
    const restored = JSON.parse(await readFile(join(dir, 'checkride.baseline.json'), 'utf8')) as Baseline;
    expect(restored.slots['lint']).toHaveLength(12);
    expect(restored.slots['spell']).toEqual(['s1']);
    // Additions-only in substance: the surviving key was never removed. At the
    // line level JSON allows one casualty — the last array entry gains a
    // trailing comma — so the removed-line count is at most that.
    expect(restored.slots['lint']).toContain('src/a.ts:rule-0:message 0');
    const [added = '0', removed = '0'] = git(dir, 'diff', '--numstat').trim().split('\t');
    expect(Number(added)).toBeGreaterThanOrEqual(12);
    expect(Number(removed)).toBeLessThanOrEqual(1);
  });

  test('finds the history of a checkride root below the git root', async () => {
    const app = join(dir, 'packages', 'app');
    await mkdir(app, { recursive: true });
    git(dir, 'init', '-q');
    await writeFile(join(app, 'checkride.baseline.json'), blob({ lint: ['a', 'b'] }));
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'adopt a baseline');
    await writeFile(join(app, 'checkride.baseline.json'), blob({ lint: ['a'] }));
    const out = sink();
    await runRecover({ cwd: app, stdout: out.out, stderr: sink().out });
    expect(out.text()).toContain('- walked: 1 commit(s)');
    await runRecover({ cwd: app, pick: '1', stdout: sink().out, stderr: sink().out });
    expect((JSON.parse(await readFile(join(app, 'checkride.baseline.json'), 'utf8')) as Baseline).slots['lint']).toEqual(['a', 'b']);
  });

  test('finds the side of a merge that the merge dropped', async () => {
    const file = join(dir, 'checkride.baseline.json');
    const commit = async (slots: Record<string, string[]>, message: string): Promise<void> => {
      await writeFile(file, blob(slots));
      git(dir, 'add', '.');
      git(dir, 'commit', '-q', '-m', message);
    };
    git(dir, 'init', '-q', '-b', 'main');
    await commit({ lint: ['a'] }, 'adopt a baseline');
    git(dir, 'checkout', '-q', '-b', 'theirs');
    await commit({ lint: ['a', 'from-theirs'] }, 'theirs');
    git(dir, 'checkout', '-q', 'main');
    await commit({ lint: ['a', 'from-ours'] }, 'ours');
    git(dir, 'merge', '-q', '-s', 'ours', '-m', 'merge theirs, keeping ours whole', 'theirs');
    expect(await historicalHint(dir, ['from-theirs'])).toMatchObject({ matched: 1, total: 1 });
    await runRecover({ cwd: dir, pick: 'union', stdout: sink().out, stderr: sink().out });
    expect((JSON.parse(await readFile(file, 'utf8')) as Baseline).slots['lint']).toEqual(['a', 'from-ours', 'from-theirs']);
  });

  test('merges that change no baseline use up none of the walk', async () => {
    const file = join(dir, 'checkride.baseline.json');
    git(dir, 'init', '-q', '-b', 'main');
    await writeFile(file, blob({ lint: ['a', 'b'] }));
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'adopt a baseline');
    const adopted = git(dir, 'rev-parse', '--short', 'HEAD').trim();
    const branches = ['one', 'two', 'three', 'four', 'five', 'six'];
    for (const branch of branches) {
      git(dir, 'checkout', '-q', '-b', branch, 'main');
      git(dir, 'commit', '-q', '--allow-empty', '-m', branch);
    }
    git(dir, 'checkout', '-q', 'main');
    await writeFile(file, blob({ lint: ['a'] }));
    git(dir, 'commit', '-q', '-a', '-m', 'drop an entry');
    for (const branch of branches) git(dir, 'merge', '-q', '--no-ff', '-m', `merge ${branch}`, branch);

    expect(await historicalHint(dir, ['b'])).toEqual({ matched: 1, total: 1, shortSha: adopted });
    const out = sink();
    await runRecover({ cwd: dir, depth: 2, stdout: out.out, stderr: sink().out });
    expect(out.text()).toContain('- walked: 2 commit(s)');
    expect(out.text()).toContain('+1 / −0');
  });

  test('--exact refuses to write over a baseline never committed, whatever status.showUntrackedFiles says', async () => {
    const file = join(dir, 'checkride.baseline.json');
    await seedIncident(dir);
    git(dir, 'rm', '-q', '--cached', 'checkride.baseline.json');
    git(dir, 'commit', '-q', '-m', 'untrack the baseline');
    git(dir, 'config', 'status.showUntrackedFiles', 'no');
    const mine = blob({ lint: ['mine alone'] });
    await writeFile(file, mine);
    await expect(runRecover({ cwd: dir, pick: '2', exact: true, stdout: sink().out, stderr: sink().out })).rejects.toThrow('--exact would discard them');
    expect(await readFile(file, 'utf8')).toBe(mine);
  });

  test.each(['modified', 'untracked', 'ignored', 'clean'])('--exact checks a linked baseline’s %s destination', async (state) => {
    const pick = await seedIncident(dir);
    const link = join(dir, 'checkride.baseline.json');
    const file = join(dir, 'debt[1].json');
    await rm(link);
    await symlink('debt[1].json', link);
    if (state === 'clean' || state === 'modified') await writeFile(file, blob({ lint: ['committed'] }));
    if (state === 'ignored') await writeFile(join(dir, '.gitignore'), 'debt*.json\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'link the baseline');
    const mine = blob({ lint: ['new'] });
    if (state !== 'clean') await writeFile(file, mine);
    const recovery = runRecover({ cwd: dir, pick, exact: true, stdout: sink().out, stderr: sink().out });
    if (state === 'clean') {
      await expect(recovery).resolves.toMatchObject({ exitCode: 0 });
      expect(await readFile(file, 'utf8')).toContain('rule-11');
    } else {
      await expect(recovery).rejects.toThrow('--exact would discard them');
      expect(await readFile(file, 'utf8')).toBe(mine);
    }
  });

  test('--dry-run leaves the working tree byte-identical', async () => {
    const richSha = await seedIncident(dir);
    const before = await readFile(join(dir, 'checkride.baseline.json'), 'utf8');
    await runRecover({ cwd: dir, pick: richSha, dryRun: true, stdout: sink().out, stderr: sink().out });
    expect(await readFile(join(dir, 'checkride.baseline.json'), 'utf8')).toBe(before);
    expect(git(dir, 'status', '--porcelain').trim()).toBe('');
  });

  test('a non-repo directory is an environment error, not a crash', async () => {
    await expect(runRecover({ cwd: dir, stdout: sink().out, stderr: sink().out })).rejects.toThrow('not inside a git repository');
  });

  test('a shallow clone lists with the truncation note', async () => {
    await seedIncident(dir);
    const clone = await mkdtemp(join(tmpdir(), 'checkride-recover-shallow-'));
    try {
      execFileSync('git', ['clone', '-q', '--depth', '1', `file://${dir}`, 'work'], { cwd: clone, stdio: 'pipe' });
      const out = sink();
      await runRecover({ cwd: join(clone, 'work'), stdout: out.out, stderr: sink().out });
      expect(out.text()).toContain('history is shallow');
    } finally {
      await rm(clone, { recursive: true, force: true });
    }
  });
});

describe('recoverShards', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-recover-shards-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const FILE = 'checkride.baseline.json';
  const WEB = 'web/checkride.baseline.json';
  const API = 'api/checkride.baseline.json';
  const map = shardMap(FILE, { web: { root: 'web', local: true }, api: { root: 'api', local: true } });
  const target = base({ spell: ['s'], 'web:lint': ['w1', 'w2'], 'api:lint': ['a'] });

  async function put(file: string, content: Baseline | string): Promise<void> {
    await mkdir(join(dir, file, '..'), { recursive: true });
    await writeFile(join(dir, file), typeof content === 'string' ? content : JSON.stringify(content));
  }

  const changed = (): [string, Record<string, string[]> | undefined][] => recoverShards(readShards(dir, map), target).map((c) => [c.file, c.baseline?.slots]);

  test('writes each key to the file that owns its check, and leaves out a file that already holds its own', async () => {
    await put(FILE, base({ spell: ['s'] }));
    await put(WEB, base({ 'web:lint': ['w1'] }));
    await put(API, base({ 'api:lint': ['a'] }));
    expect(changed()).toEqual([[WEB, { 'web:lint': ['w1', 'w2'] }]]);
  });

  test("writes over a file that can't be parsed, and makes one that is missing", async () => {
    await put(FILE, base({ spell: ['s'] }));
    await put(WEB, '<<<<<<< HEAD\n{ mangled\n');
    expect(changed()).toEqual([[WEB, { 'web:lint': ['w1', 'w2'] }], [API, { 'api:lint': ['a'] }]]);
  });

  test('never writes a file that resolves outside the repository, and leaves its keys where they are', async () => {
    const elsewhere = await mkdtemp(join(tmpdir(), 'checkride-recover-outside-'));
    try {
      await writeFile(join(elsewhere, 'b.json'), '{}');
      await mkdir(join(dir, 'web'));
      await symlink(join(elsewhere, 'b.json'), join(dir, WEB));
      await put(FILE, base({ spell: ['s'], 'web:lint': ['w1'] }));
      await put(API, base({ 'api:lint': ['a'] }));
      expect(changed()).toEqual([]);
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });
});
