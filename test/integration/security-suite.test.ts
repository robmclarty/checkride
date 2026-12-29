/**
 * The two scripts of the `security` suite (`checkride.security.config.json`),
 * run as its checks run them. Each asks a service about versions, so each case
 * answers for the service: a `mise` on `PATH` that prints a report, and a
 * server on this machine that `GITHUB_API_URL` names, as GitHub's own runners
 * set it. No case needs mise or the network. What matters most is a run that
 * looked nothing up, which has to fail and never read as clean.
 */

import { execFile } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'build', 'security');

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'checkride-security-suite-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** Run one of the scripts in `dir`: its exit code and what it printed. */
function run(script: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<{ code: unknown; stdout: string }> {
  return new Promise((done) => {
    execFile(process.execPath, [join(SCRIPTS, script), ...args], { cwd: dir, env: { ...process.env, ...env } }, (error, stdout) => { done({ code: error?.code ?? 0, stdout }); });
  });
}

/** Run `tools.mjs` over a `mise audit` that prints `stdout`, and `stderr` beside it, and exits `code`. */
function audited(waiting: readonly string[], stdout: string, code = 1, stderr = ''): Promise<{ code: unknown; stdout: string }> {
  writeFileSync(join(dir, 'stdout'), stdout);
  writeFileSync(join(dir, 'stderr'), stderr);
  writeFileSync(join(dir, 'mise'), `#!/bin/sh\n[ "$*" = 'audit --no-global --json' ] || exit 9\ncat '${dir}/stdout'\ncat '${dir}/stderr' >&2\nexit ${code}\n`);
  chmodSync(join(dir, 'mise'), 0o755);
  return run('tools.mjs', waiting, { PATH: `${dir}${delimiter}${process.env['PATH']}` });
}

/** What `mise audit --json` prints. */
function report(vulnerabilities: readonly unknown[], unchecked: readonly unknown[] = []): string {
  return JSON.stringify({ vulnerabilities, unchecked });
}

describe('tools.mjs, the advisories on what mise.toml pins', () => {
  const python = { id: 'PSF-2026-54', tool: 'python', version: '3.14.11', severity: null, fixed: [], summary: 'Two lengths, one kept.', url: 'https://osv.dev/PSF-2026-54' };
  const go = { id: 'GO-2026-1', tool: 'go', version: '1.27.2', severity: 'high', fixed: ['1.27.5', '1.26.9'], summary: 'A loop.', url: 'https://osv.dev/GO-2026-1' };
  const rust = { tool: 'rust', version: '1.99.0' };

  test('passes on a report that finds nothing, and on one that finds only what can wait', async () => {
    expect(await audited([], report([]), 0)).toEqual({ code: 0, stdout: 'nothing on the pinned tools but what can wait: none\n' });
    expect(await audited(['PSF-2026-54', 'rust'], report([python], [rust]))).toEqual({ code: 0, stdout: 'nothing on the pinned tools but what can wait: PSF-2026-54, rust\n' });
  });

  test('fails on each advisory and each tool nobody looked up, naming the fix where there is one', async () => {
    expect(await audited(['PSF-2026-54'], report([python, go], [rust]))).toEqual({
      code: 1,
      stdout: "go 1.27.2: GO-2026-1, high, fixed in 1.27.5, 1.26.9. A loop. https://osv.dev/GO-2026-1\nrust 1.99.0: OSV.dev doesn't cover it, so nothing was looked up\n",
    });
    expect((await audited([], report([python]))).stdout).toBe('python 3.14.11: PSF-2026-54, unrated. Two lengths, one kept. https://osv.dev/PSF-2026-54\n');
  });

  test('fails on something waiting that no longer applies, so the list stays true', async () => {
    expect(await audited(['PSF-2026-54'], report([]), 0)).toEqual({ code: 1, stdout: 'PSF-2026-54 no longer applies: take it off the list in checkride.security.config.json\n' });
  });

  test('fails when mise gives no report, as with no network, and says why', async () => {
    const stderr = 'mise WARN  attempt 1 failed (transient): error sending request; retrying\nmise ERROR looking up packages on OSV.dev\nmise ERROR Connection refused\n';
    expect(await audited(['PSF-2026-54'], '', 1, stderr)).toEqual({ code: 1, stdout: 'mise audit gave no report, so nothing was looked up: mise ERROR looking up packages on OSV.dev\n' });
    expect((await run('tools.mjs', [], { PATH: join(dir, 'empty') })).stdout).toBe('mise audit gave no report, so nothing was looked up: spawnSync mise ENOENT\n');
  });
});

/** An advisory `id` of GitHub's about the Action `name`, one version range for each of `fixed`. */
function advisory(id: string, name: string, fixed: readonly (string | null)[], withdrawn_at: string | null = null): object {
  const vulnerabilities = fixed.map((first_patched_version) => ({ package: { name }, first_patched_version }));
  return { ghsa_id: id, severity: 'high', summary: 'Writes where it likes.', html_url: `https://github.com/advisories/${id}`, withdrawn_at, vulnerabilities };
}

describe('actions.mjs, the advisories on what the workflows use', () => {
  const SHA = '3d3c42e5aac5ba805825da76410c181273ba90b1';
  /** What GitHub answers about the release the script asks after to know that an answer is a real one. */
  const canary = advisory('GHSA-canary', 'tj-actions/changed-files', ['46.0.1']);

  let server: Server;
  let asked: { affects: string | null; authorization: string | undefined }[];
  let answer: { status: number; body: unknown };
  beforeEach(async () => {
    asked = [];
    answer = { status: 200, body: [canary] };
    server = createServer((request, response) => {
      const { pathname, searchParams } = new URL(request.url ?? '', 'http://localhost');
      if (pathname === '/advisories' && searchParams.get('ecosystem') === 'actions') asked.push({ affects: searchParams.get('affects'), authorization: request.headers.authorization });
      response.writeHead(answer.status, { 'content-type': 'application/json' }).end(JSON.stringify(answer.body));
    });
    await new Promise<void>((listening) => { server.listen(0, '127.0.0.1', listening); });
  });
  afterEach(async () => { await new Promise((closed) => { server.close(closed); }); });

  /** Run it over a workflow whose steps use `pins`, against the server. */
  function looked(pins: readonly string[], env: NodeJS.ProcessEnv = {}): Promise<{ code: unknown; stdout: string }> {
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(dir, '.github', 'workflows', 'ci.yml'), `jobs:\n  a:\n    steps:\n${pins.map((pin) => `      - uses: ${pin}\n`).join('')}      # - uses: left/out@v1\n`);
    return run('actions.mjs', [], { GITHUB_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, GITHUB_TOKEN: '', ...env });
  }

  test("asks once about the version each pin's comment names, and passes when none has an advisory", async () => {
    writeFileSync(join(dir, 'action.yml'), 'uses: outside/github@v1\n');
    const pins = [`actions/checkout@${SHA} # v7.0.1`, `actions/checkout@${SHA} # v7.0.1`, `github/codeql-action/init@${SHA} # 3.28.2 (held)`, './.github/actions/own'];
    expect(await looked(pins)).toEqual({ code: 0, stdout: 'no advisory on any of the 2 Actions in use\n' });
    expect(asked).toEqual([{ affects: 'actions/checkout@7.0.1,github/codeql-action@3.28.2,tj-actions/changed-files@45.0.7', authorization: undefined }]);
  });

  test("sends the job's token where there is one", async () => {
    await looked([`actions/checkout@${SHA} # v7.0.1`], { GITHUB_TOKEN: 'job-token' });
    expect(asked).toMatchObject([{ authorization: 'Bearer job-token' }]);
  });

  test('fails on an advisory, once however many ranges it names, and not on one GitHub withdrew', async () => {
    answer.body = [canary, advisory('GHSA-1', 'Actions/Cache', ['4.1.3', null, '3.2.1']), advisory('GHSA-2', 'actions/cache', [null]), advisory('GHSA-3', 'actions/cache', ['5.0.0'], '2026-01-01T00:00:00Z')];
    expect(await looked([`actions/cache@${SHA} # v4.1.2`, `actions/cache/save@${SHA} # v3.2.0`])).toEqual({
      code: 1,
      stdout: 'actions/cache 4.1.2, 3.2.0: GHSA-1, high, fixed in 4.1.3, 3.2.1. Writes where it likes. https://github.com/advisories/GHSA-1\nactions/cache 4.1.2, 3.2.0: GHSA-2, high. Writes where it likes. https://github.com/advisories/GHSA-2\n',
    });
  });

  test.each(['actions/cache@v4', `actions/cache@${SHA}`, `actions/cache@${SHA} # v4`, 'docker://alpine:3.20'])('fails on `%s`, which names no version to look up', async (pin) => {
    expect(await looked([`actions/checkout@${SHA} # v7.0.1`, pin])).toEqual({ code: 1, stdout: `.github/workflows/ci.yml: \`${pin}\` names no version to look up. Pin it as owner/repo@<commit> # v1.2.3\n` });
  });

  test('fails when nothing was looked up: no Action, no answer, or an answer that leaves out what has an advisory', async () => {
    expect(await looked([])).toEqual({ code: 1, stdout: 'no Action found under .github, so nothing was looked up\n' });
    expect(asked).toEqual([]);
    const pins = [`actions/checkout@${SHA} # v7.0.1`];
    answer = { status: 403, body: { message: 'API rate limit exceeded' } };
    expect(await looked(pins)).toEqual({ code: 1, stdout: "GitHub's advisory database gave no answer, so nothing was looked up: 403 {\"message\":\"API rate limit exceeded\"}\n" });
    answer = { status: 200, body: [] };
    expect(await looked(pins)).toEqual({ code: 1, stdout: "GitHub's answer leaves out tj-actions/changed-files 45.0.7, which has an advisory, so it can't be trusted\n" });
  });
});
