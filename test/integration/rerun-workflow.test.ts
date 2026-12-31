/**
 * `.github/workflows/rerun.yaml` asks again for the jobs GitHub had no runner
 * for. GitHub runs only the default branch's copy, so a mistake in it would
 * first show after a merge, on a red run it re-ran wrongly or left alone. Its
 * script runs here instead, against a `gh` that answers with the jobs of a run
 * and records what it was asked to do.
 *
 * The script reads JSON with `jq`, which GitHub's runners all carry. A machine
 * without it skips those cases and says so; CI never does.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { parse } from 'yaml';

const WORKFLOWS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '.github', 'workflows');

type Step = { name?: string; uses?: string; run?: string };
type Workflow = {
  name: string;
  on: { workflow_run?: { workflows: string[] } };
  permissions: Record<string, string>;
  jobs: Record<string, { permissions?: Record<string, string>; steps: Step[] }>;
};

const workflow = (file: string): Workflow => parse(readFileSync(join(WORKFLOWS, file), 'utf8')) as Workflow;

const rerun = workflow('rerun.yaml');
const steps = rerun.jobs['rerun']?.steps ?? [];
const script = steps[0]?.run ?? '';

type Job = { name: string; conclusion: string; runner_name: string; steps: { name: string; conclusion: string }[] };

const passed = (name: string): Job => ({ name, conclusion: 'success', runner_name: 'GitHub Actions 1', steps: [{ name: 'Set up job', conclusion: 'success' }] });
const failedAt = (name: string, step: string): Job => ({ name, conclusion: 'failure', runner_name: 'GitHub Actions 2', steps: [{ name: 'Set up job', conclusion: 'success' }, { name: step, conclusion: 'failure' }] });
/** What GitHub's API says of a job no runner took. */
const noRunner = (name: string): Job => ({ name, conclusion: 'cancelled', runner_name: '', steps: [] });

const MISSING_TARGET = 'Fail if a target is missing';
const RUN_ID = '100';

describe('the re-run workflow', () => {
  test('watches CI and Release by the names they go by', () => {
    expect(rerun.on.workflow_run?.workflows).toEqual([workflow('ci.yml').name, workflow('release.yaml').name]);
  });

  test('holds a token that reaches workflow runs alone, and runs nothing but its own script', () => {
    expect(rerun.permissions).toEqual({});
    expect(Object.values(rerun.jobs).map((job) => job.permissions)).toEqual([{ actions: 'write' }]);
    expect(steps).toHaveLength(1);
    expect(steps[0]?.uses).toBeUndefined();
  });

  test('forgives one failed step by name, and Release still has it', () => {
    expect(script).toContain(`["${MISSING_TARGET}"]`);
    for (const job of ['attest', 'upload']) expect(workflow('release.yaml').jobs[job]?.steps.map((step) => step.name)).toContain(MISSING_TARGET);
  });
});

const hasJq = spawnSync('jq', ['--version']).status === 0;
const skip = !hasJq && process.env['CI'] === undefined;
if (skip) console.warn('skipping the re-run workflow’s script cases: jq not found');

describe.skipIf(skip)('the re-run workflow’s script', () => {
  let dir: string;

  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'checkride-rerun-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  /** Runs the script on attempt 2 of a run, and says whether it asked for another. */
  function decide(jobs: Job[], newest = RUN_ID): { asked: boolean; stdout: string } {
    writeFileSync(join(dir, 'jobs.json'), JSON.stringify({ jobs }));
    writeFileSync(join(dir, 'runs.json'), JSON.stringify({ workflow_runs: [{ id: Number(newest) }] }));
    writeFileSync(join(dir, 'gh'), [
      '#!/bin/sh',
      `echo "$*" >> '${dir}/calls'`,
      'case "$*" in',
      `  "api repos/o/r/actions/runs/${RUN_ID}/attempts/2/jobs?per_page=100") cat '${dir}/jobs.json' ;;`,
      `  "api --method GET repos/o/r/actions/workflows/7/runs -f branch=main -f event=push -F per_page=1") cat '${dir}/runs.json' ;;`,
      `  "api --method POST repos/o/r/actions/runs/${RUN_ID}/rerun-failed-jobs") ;;`,
      '  *) echo "unexpected: gh $*" >&2; exit 1 ;;',
      'esac',
      '',
    ].join('\n'), { mode: 0o755 });
    // A home of its own: Node's pipes are sockets, which bash takes for a
    // remote login, so it would read the machine's ~/.bashrc.
    const run = spawnSync('bash', ['-ec', script], {
      encoding: 'utf8',
      env: { HOME: dir, PATH: `${dir}${delimiter}${process.env['PATH'] ?? ''}`, REPO: 'o/r', RUN_ID, ATTEMPT: '2', WORKFLOW_ID: '7', BRANCH: 'main', EVENT: 'push' },
    });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    return { asked: readFileSync(join(dir, 'calls'), 'utf8').includes('rerun-failed-jobs'), stdout: run.stdout };
  }

  test('asks again when the only red jobs got no runner, as in CI for v0.27.5', () => {
    const { asked, stdout } = decide([passed('macos 22'), noRunner('macos 24'), passed('linux 24'), noRunner('macos 26')]);
    expect(asked).toBe(true);
    expect(stdout).toBe('Asked for attempt 3, since no runner came for:\nmacos 24\nmacos 26\n');
  });

  test('asks again when Release is also red for the tarball that job left missing, as in v0.27.5', () => {
    expect(decide([passed('release'), noRunner('binary (darwin-arm64)'), passed('binary (linux-x64)'), failedAt('attest (darwin-arm64)', MISSING_TARGET), failedAt('attach', MISSING_TARGET)]).asked).toBe(true);
  });

  test('leaves a failed attestation red even when another platform got no runner', () => {
    expect(decide([noRunner('binary (darwin-arm64)'), failedAt('attest (linux-x64)', 'Attest build provenance'), failedAt('attach', MISSING_TARGET)]).asked).toBe(false);
  });

  test('leaves a run alone when a job that ran has failed, even beside one that got no runner', () => {
    const { asked, stdout } = decide([noRunner('macos 26'), failedAt('linux 24', 'pnpm test:e2e')]);
    expect(asked).toBe(false);
    expect(stdout).toBe('Left alone, since these jobs ran and failed:\nlinux 24\n');
  });

  test('leaves Release alone when a binary’s own build failed', () => {
    expect(decide([failedAt('binary (linux-x64)', 'Binary e2e'), failedAt('attach', MISSING_TARGET)]).asked).toBe(false);
  });

  test('leaves Release alone when attaching failed at any other step', () => {
    expect(decide([noRunner('binary (darwin-arm64)'), failedAt('attach', 'Verify and attach the tarballs and their checksums')]).asked).toBe(false);
  });

  test('leaves Release alone when a tarball is missing though every job got a runner', () => {
    const { asked, stdout } = decide([passed('binary (darwin-arm64)'), failedAt('attach', MISSING_TARGET)]);
    expect(asked).toBe(false);
    expect(stdout).toBe('Left alone, since every job got a runner.\n');
  });

  test('leaves an older commit’s run alone once the branch has a newer one', () => {
    const { asked, stdout } = decide([noRunner('macos 26')], '101');
    expect(asked).toBe(false);
    expect(stdout).toBe('Left alone, since run 101 is newer on the same branch.\n');
  });
});
