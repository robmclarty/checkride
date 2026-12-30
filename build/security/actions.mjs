// Advisories on the Actions the workflows use: the `actions` check of the
// `security` suite.
//
// Dependabot raises no alert for an Action pinned to a commit, as every one
// here is, and a scanner that looks them up wants a GitHub token to do it. So
// this asks GitHub's advisory database, which anyone may read, about the
// version each pin's comment names, since an advisory names versions and
// never commits.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** A release with an advisory, asked about beside the pins: an answer that leaves it out can't clear them. */
const CANARY = { name: 'tj-actions/changed-files', version: '45.0.7' };

/** A pin this can look up: `owner/repo@<commit> # v1.2.3`, with any path inside the repo before the `@`. */
const PIN = /^(?<name>[\w.-]+\/[\w.-]+)[^@\s]*@[0-9a-f]{40}\s+#\s*v?(?<version>\d+\.\d+\.\d+)(?!\S)/;

/** Every Action the files under `.github` use, but for the repo's own, each as its line writes it. */
function uses() {
  const files = readdirSync('.github', { recursive: true, encoding: 'utf8' }).filter((file) => /\.ya?ml$/.test(file));
  return files.flatMap((file) => {
    const lines = readFileSync(join('.github', file), 'utf8').matchAll(/^[\s-]*uses:\s*(?!\.\/)(\S.*)$/gm);
    return [...lines].map(([, pin]) => ({ file: `.github/${file}`, pin: pin.trim(), ...PIN.exec(pin)?.groups }));
  });
}

/** GitHub's advisories on `releases`, without the ones it withdrew. */
async function advisoriesOn(releases) {
  const { GITHUB_API_URL = 'https://api.github.com', GITHUB_TOKEN } = process.env;
  const affects = new Set(releases.map(({ name, version }) => `${name}@${version}`));
  const query = new URLSearchParams({ ecosystem: 'actions', per_page: '100', affects: [...affects].join(',') });
  const headers = { accept: 'application/vnd.github+json', ...(GITHUB_TOKEN ? { authorization: `Bearer ${GITHUB_TOKEN}` } : {}) };
  const response = await fetch(`${GITHUB_API_URL}/advisories?${query}`, { headers, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${response.status} ${await response.text()}`);
  return (await response.json()).filter(({ withdrawn_at }) => withdrawn_at === null);
}

/** Each advisory in `answer` about the Action `name`, which is in use at `versions`, on a line that names the fix where its record does. */
function advisoryLines(answer, name, versions) {
  return answer.flatMap(({ ghsa_id, severity, summary, html_url, vulnerabilities }) => {
    const about = vulnerabilities.filter((one) => one.package.name.toLowerCase() === name.toLowerCase());
    if (about.length === 0) return [];
    const fixed = about.map((one) => one.first_patched_version).filter((version) => version !== null);
    const fix = fixed.length > 0 ? `, fixed in ${fixed.join(', ')}` : '';
    return [`${name} ${versions}: ${ghsa_id}, ${severity}${fix}. ${summary} ${html_url}`];
  });
}

/** What's wrong with the Actions in use, a line each. */
async function problems(used) {
  if (used.length === 0) return ['no Action found under .github, so nothing was looked up'];
  const pins = used.filter(({ version }) => version !== undefined);
  const unread = used.filter(({ version }) => version === undefined)
    .map(({ file, pin }) => `${file}: \`${pin}\` names no version to look up. Pin it as owner/repo@<commit> # v1.2.3`);
  const answer = await advisoriesOn([...pins, CANARY]);
  if (advisoryLines(answer, CANARY.name).length === 0) return [`GitHub's answer leaves out ${CANARY.name} ${CANARY.version}, which has an advisory, so it can't be trusted`];
  const versions = Map.groupBy(pins, ({ name }) => name);
  return [...unread, ...[...versions].flatMap(([name, at]) => advisoryLines(answer, name, [...new Set(at.map(({ version }) => version))].join(', ')))];
}

const used = uses();
const lines = await problems(used).catch((error) => [`GitHub's advisory database gave no answer, so nothing was looked up: ${error.cause?.message ?? error.message}`]);

process.stdout.write(lines.length > 0 ? `${lines.join('\n')}\n` : `no advisory on any of the ${new Set(used.map(({ pin }) => pin)).size} Actions in use\n`);
process.exitCode = lines.length > 0 ? 1 : 0;
