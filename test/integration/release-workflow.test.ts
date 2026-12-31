/**
 * The dry run on a pull request stops at the build. Run the scripts that
 * release a binary here, with a local directory standing in for GitHub.
 * The fake gh accepts a tarball only if its bytes and the requested signing
 * policy match. No token, network request or release is involved.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { parse } from 'yaml';

type Step = { name?: string; id?: string; run?: string; uses?: string; with?: Record<string, unknown>; 'continue-on-error'?: boolean };
type Job = { if?: string; needs?: string[]; permissions: Record<string, string>; steps: Step[] };
type Jobs = Record<'release' | 'binaries' | 'attest' | 'upload', Job>;

const workflow = readFileSync(new URL('../../.github/workflows/release.yaml', import.meta.url), 'utf8');
const { release, binaries, attest, upload } = (parse(workflow) as { jobs: Jobs }).jobs;
const TAG = 'v1.2.3';
const COMMIT = 'a'.repeat(40);
const MISSING = 'Fail if a target is missing';
const DARWIN = 'checkride-1.2.3-darwin-arm64.tar.gz';
const LINUX = 'checkride-1.2.3-linux-x64.tar.gz';
const HASH = createHash('sha256').update('signed').digest('hex');

const gh = `#!/bin/sh
set -eu
case "$*" in
  "api repos/o/r/commits/refs/tags/v1.2.3 --jq .sha") echo "$LIVE_COMMIT" ;;
  "release view v1.2.3 --json assets")
    printf '{"assets":['
    sep=
    for path in "$HOME"/release/*; do
      if [ ! -f "$path" ]; then continue; fi
      if [ -s "$path" ]; then state=uploaded; size=1; else state=starter; size=0; fi
      printf '%s{"name":"%s","state":"%s","size":%s}' "$sep" "\${path##*/}" "$state" "$size"
      sep=,
    done
    echo ']}' ;;
  "release upload v1.2.3 "*)
    name="\${4##*/}"
    dest="$HOME/release/$name"
    if [ "$4" != SHA256SUMS ]; then
      test ! -e "$dest"
      test -f "$HOME/verified-$name"
    elif [ -e "$dest" ]; then
      test "$5" = --clobber
      touch "$HOME/replaced"
    fi
    if [ "$name" = "$FAIL_UPLOAD" ]; then
      : > "$dest"
      exit 1
    fi
    cp "$4" "$dest" ;;
  "release download v1.2.3 --pattern "*)
    mkdir -p "$7"
    cp "$HOME/release/$5" "$7/" ;;
  "attestation verify "*)
    test "$*" = "attestation verify $3 --repo o/r --signer-workflow o/r/.github/workflows/release.yaml --source-ref refs/tags/v1.2.3 --source-digest ${COMMIT} --format json"
    test "$(cat "$3")" = signed
    name="\${3##*/}"
    : > "$HOME/verified-$name"
    if [ "$name" = "$WRONG_SUBJECT" ]; then
      # Two subjects. One matches only the name and the other only the digest.
      echo '[{"verificationResult":{"statement":{"subject":[{"name":"${LINUX}","digest":{"sha256":"${HASH}"}},{"name":"${DARWIN}","digest":{"sha256":"wrong"}}]}}}]'
    else
      printf '[{"verificationResult":{"statement":{"subject":[{"name":"%s","digest":{"sha256":"${HASH}"}}]}}}]' "$name"
    fi ;;
  *) echo "unexpected: gh $*" >&2; exit 1 ;;
esac
`;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'checkride-release-'));
  for (const folder of ['assets', 'release', 'tarball']) mkdirSync(join(dir, folder));
  writeFileSync(join(dir, 'gh'), gh, { mode: 0o755 });
  // macOS ships shasum. The job itself runs on Linux.
  if (process.platform === 'darwin') writeFileSync(join(dir, 'sha256sum'), '#!/bin/sh\nexec shasum -a 256 "$@"\n', { mode: 0o755 });
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function run(job: Job, step: string, vars: NodeJS.ProcessEnv = {}): number | null {
  const script = job.steps.find(({ id, name }) => id === step || name === step)?.run;
  if (!script) throw new Error(`missing step: ${step}`);
  // Each job runs on a fresh runner. Only the release itself persists.
  rmSync(join(dir, 'held'), { recursive: true, force: true });
  writeFileSync(join(dir, 'output'), '');
  const result = spawnSync('bash', ['-ec', script], {
    cwd: dir, encoding: 'utf8',
    env: {
      HOME: dir, PATH: `${dir}${delimiter}${process.env['PATH'] ?? ''}`, GH_REPO: 'o/r', GITHUB_REPOSITORY: 'o/r',
      GITHUB_REF: `refs/tags/${TAG}`, GITHUB_REF_NAME: TAG, GITHUB_SHA: COMMIT, LIVE_COMMIT: COMMIT,
      GITHUB_OUTPUT: join(dir, 'output'), GITHUB_EVENT_NAME: 'workflow_dispatch', INPUT_TAG: TAG, FAIL_UPLOAD: '', WRONG_SUBJECT: '', ...vars,
    },
  });
  expect(result.stderr).toBe('');
  writeFileSync(join(dir, 'stdout'), result.stdout);
  return result.status;
}

describe('release provenance', () => {
  test('both checkouts use the event commit, and only the signing job can mint an identity', () => {
    for (const job of [release, binaries]) {
      expect(job.steps.find((step) => step.uses?.startsWith('actions/checkout@'))?.with).toMatchObject({ ref: '${{ github.sha }}', 'persist-credentials': false });
      expect(job.permissions['id-token']).toBeUndefined();
    }
    expect(attest.permissions).toEqual({ 'id-token': 'write', attestations: 'write' });
    expect(upload.permissions).toEqual({ contents: 'write', attestations: 'read' });
    for (const job of [attest, upload]) {
      expect(job.needs).toContain('release');
      expect(job.if).toContain("needs.release.result == 'success'");
      expect(job.if).toContain("github.event_name != 'pull_request'");
      const download = job.steps.find((step) => step.uses?.startsWith('actions/download-artifact@'));
      expect(download).toBeDefined();
      expect(download?.['continue-on-error']).toBeUndefined();
    }
  });

  test('push and dispatch must name the same live tag and commit as the run, including a retry of upload alone', () => {
    const guard = 'Verify the release tag still points to this commit';
    expect(run(release, guard)).toBe(0);
    expect(run(release, guard, { GITHUB_EVENT_NAME: 'push', INPUT_TAG: '' })).toBe(0);
    expect(run(release, guard, { GITHUB_REF: `refs/heads/${TAG}` })).toBe(1);
    expect(run(release, guard, { INPUT_TAG: 'v1.2.4' })).toBe(1);
    expect(run(release, guard, { LIVE_COMMIT: 'moved' })).toBe(1);
    writeFileSync(join(dir, 'assets', DARWIN), 'signed');
    expect(run(upload, 'attach', { LIVE_COMMIT: 'moved' })).toBe(1);
    expect(existsSync(join(dir, 'release', DARWIN))).toBe(false);
  });

  test('the signing step names only this target and version, and a missing file fails', () => {
    const target = { TARGET: 'linux-x64' };
    writeFileSync(join(dir, 'tarball', DARWIN), 'other platform');
    expect(run(attest, 'have', target)).toBe(1);
    writeFileSync(join(dir, 'tarball', LINUX), 'built');
    expect(run(attest, 'have', target)).toBe(0);
    expect(readFileSync(join(dir, 'output'), 'utf8')).toBe(`tarball=tarball/${LINUX}\n`);
    expect(attest.steps.find((step) => step.uses?.startsWith('actions/attest-build-provenance@'))?.with)
      .toEqual({ 'subject-path': '${{ steps.have.outputs.tarball }}' });
  });
});

// GitHub's runners have jq, as in the re-run workflow tests.
const skip = spawnSync('jq', ['--version']).status !== 0 && process.env['CI'] === undefined;
if (skip) process.stderr.write('skipping the release workflow’s upload cases because jq was not found\n');

describe.skipIf(skip)('release uploads', { timeout: 30_000 }, () => {
  test('a failed verification leaves that target off the release and its checksums, ships the rest and fails the job', () => {
    writeFileSync(join(dir, 'assets', DARWIN), 'unsigned');
    writeFileSync(join(dir, 'assets', LINUX), 'signed');
    expect(run(upload, 'attach')).toBe(0);
    expect(existsSync(join(dir, 'release', DARWIN))).toBe(false);
    expect(readFileSync(join(dir, 'release', 'SHA256SUMS'), 'utf8').trim().split(/\s+/)).toEqual([expect.stringMatching(/^[a-f0-9]{64}$/), LINUX]);
    const missing = readFileSync(join(dir, 'output'), 'utf8').trim().slice('missing='.length);
    expect(missing).toBe(' darwin-arm64 darwin-x64 linux-arm64');
    expect(run(upload, MISSING, { MISSING: missing })).toBe(1);
  });

  test('a retry fills gaps, leaves previously published bytes alone and checks all four before writing checksums', () => {
    writeFileSync(join(dir, 'release', DARWIN), 'signed');
    writeFileSync(join(dir, 'release', 'SHA256SUMS'), `${HASH}  ${DARWIN}\n`);
    writeFileSync(join(dir, 'assets', DARWIN), 'different bytes');
    for (const target of ['darwin-x64', 'linux-x64', 'linux-arm64']) writeFileSync(join(dir, 'assets', `checkride-1.2.3-${target}.tar.gz`), 'signed');
    expect(run(upload, 'attach')).toBe(0);
    expect(readFileSync(join(dir, 'output'), 'utf8')).toBe('missing=\n');
    expect(run(upload, MISSING, { MISSING: '' })).toBe(0);
    expect(readFileSync(join(dir, 'release', DARWIN), 'utf8')).toBe('signed');
    expect(readFileSync(join(dir, 'release', 'SHA256SUMS'), 'utf8').trim().split('\n')).toHaveLength(4);
    expect(existsSync(join(dir, 'replaced'))).toBe(true);
    rmSync(join(dir, 'replaced'));
    expect(run(upload, 'attach')).toBe(0);
    expect(existsSync(join(dir, 'replaced'))).toBe(false);
  });

  test('a verified subject must carry both this filename and its digest, before upload and again on the release', () => {
    writeFileSync(join(dir, 'assets', DARWIN), 'signed');
    writeFileSync(join(dir, 'assets', LINUX), 'signed');
    const vars = { WRONG_SUBJECT: DARWIN };
    expect(run(upload, 'attach', vars)).toBe(0);
    expect(existsSync(join(dir, 'release', DARWIN))).toBe(false);
    expect(readFileSync(join(dir, 'release', 'SHA256SUMS'), 'utf8')).toBe(`${HASH}  ${LINUX}\n`);
    writeFileSync(join(dir, 'release', DARWIN), 'signed');
    expect(run(upload, 'attach', vars)).toBe(1);
    expect(readFileSync(join(dir, 'release', 'SHA256SUMS'), 'utf8')).toBe(`${HASH}  ${LINUX}\n`);
  });

  test('an upload failure and its empty starter do not block later platforms or enter their checksums', () => {
    writeFileSync(join(dir, 'assets', DARWIN), 'signed');
    writeFileSync(join(dir, 'assets', LINUX), 'signed');
    expect(run(upload, 'attach', { FAIL_UPLOAD: DARWIN })).toBe(1);
    expect(readFileSync(join(dir, 'stdout'), 'utf8')).toContain('remove only a confirmed empty starter asset by hand');
    expect(readFileSync(join(dir, 'release', LINUX), 'utf8')).toBe('signed');
    expect(readFileSync(join(dir, 'release', 'SHA256SUMS'), 'utf8')).toBe(`${HASH}  ${LINUX}\n`);
    expect(run(upload, 'attach')).toBe(1);
    expect(readFileSync(join(dir, 'release', DARWIN), 'utf8')).toBe('');
    expect(existsSync(join(dir, 'replaced'))).toBe(false);
  });

  test.each(['', 'unrelated bytes'])('a retry leaves a partial or conflicting SHA256SUMS alone (%j)', (old) => {
    writeFileSync(join(dir, 'release', 'SHA256SUMS'), old);
    writeFileSync(join(dir, 'assets', LINUX), 'signed');
    expect(run(upload, 'attach')).toBe(1);
    expect(readFileSync(join(dir, 'release', LINUX), 'utf8')).toBe('signed');
    expect(readFileSync(join(dir, 'release', 'SHA256SUMS'), 'utf8')).toBe(old);
    expect(existsSync(join(dir, 'replaced'))).toBe(false);
  });

  test('a retry cannot endorse an earlier file if its provenance does not verify', () => {
    writeFileSync(join(dir, 'release', DARWIN), 'unsigned');
    expect(run(upload, 'attach')).toBe(1);
    expect(existsSync(join(dir, 'release', 'SHA256SUMS'))).toBe(false);
  });
});
