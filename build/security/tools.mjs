// Advisories on the tools `mise.toml` pins: the `tools` check of the
// `security` suite.
//
// `mise audit` looks each pin up on OSV.dev, and can't be told to leave one
// out. So the arguments name what can wait: an advisory by its id, or a tool
// OSV.dev doesn't cover by its name. One that no longer applies fails the
// check too, so the list never outlives its reasons, which sit beside it in
// checkride.security.config.json.

import { spawnSync } from 'node:child_process';

const waiting = process.argv.slice(2);

/** What mise reports about one advisory, on a line that names the fix where its record does. */
function advisoryLine({ id, tool, version, severity, fixed, summary, url }) {
  const fix = fixed.length > 0 ? `, fixed in ${fixed.join(', ')}` : '';
  return `${tool} ${version}: ${id}, ${severity ?? 'unrated'}${fix}. ${summary} ${url}`;
}

/** Everything wrong with the pins that isn't waiting, and everything waiting that isn't wrong. */
function problems({ vulnerabilities, unchecked }) {
  const found = [
    ...vulnerabilities.map((advisory) => [advisory.id, advisoryLine(advisory)]),
    ...unchecked.map(({ tool, version }) => [tool, `${tool} ${version}: OSV.dev doesn't cover it, so nothing was looked up`]),
  ];
  const stale = waiting.filter((key) => !found.some(([one]) => one === key));
  return [
    ...found.filter(([key]) => !waiting.includes(key)).map(([, line]) => line),
    ...stale.map((key) => `${key} no longer applies: take it off the list in checkride.security.config.json`),
  ];
}

const { error, stdout, stderr } = spawnSync('mise', ['audit', '--no-global', '--json'], { encoding: 'utf8' });

/** Why mise printed no report, in the first line that names an error, since its retries come before it. */
function silence() {
  return error?.message ?? stderr.split('\n').find((line) => /error/i.test(line) && !line.includes('WARN')) ?? stderr.trim();
}

// With no network it prints none, and exits 1 as it does over a finding.
const lines = error !== undefined || stdout.trim() === ''
  ? [`mise audit gave no report, so nothing was looked up: ${silence()}`]
  : problems(JSON.parse(stdout));

process.stdout.write(lines.length > 0 ? `${lines.join('\n')}\n` : `nothing on the pinned tools but what can wait: ${waiting.join(', ') || 'none'}\n`);
process.exitCode = lines.length > 0 ? 1 : 0;
