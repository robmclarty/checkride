/**
 * Built-in `security` check — `pnpm audit` with checkride owning the verdict.
 *
 * Some pnpm releases exit 1 in JSON mode on *any* advisory regardless of
 * `--audit-level`, while others filter both the advisory map and the exit
 * code by severity. The evaluator here runs the audit with `--json`,
 * counts the report's advisories by severity, and fails only when advisories
 * sit at or above the threshold parsed from the args themselves, so a consumer
 * override of `--audit-level` keeps meaning what it says.
 *
 * "Could not run" (registry unreachable, malformed output) is distinguished
 * from "ran; everything below the level": the former fails with the error
 * surfaced and `exit_code: -1` — the code the plugin's readers name a harness
 * problem, not a finding — the latter is green. The raw audit JSON is passed
 * through on stdout, so the orchestrator persists `.check/security.json` as
 * before, and a red slot lists the advisories that failed it, read out of
 * that report by `findings/parsers/pnpm-audit.ts`.
 *
 * The args' `--fetch-<setting>` flags bound the wait on the advisory
 * endpoint, and they reach pnpm as environment variables rather than flags
 * ({@link fetchSettings}), since most pnpm releases refuse them on `audit`.
 */

import { isRecord } from './json.js';
import type { CheckOutcome } from './links.js';
import { parseToolJson } from './tool-json.js';

/** The audit subprocess spawner — same signature as the orchestrator's `spawnCheck`. */
export type AuditSpawn = (
  command: string,
  args: string[],
  cwd: string,
  timeoutSec?: number,
  env?: Readonly<Record<string, string>>,
) => Promise<CheckOutcome>;

/** A `--fetch-<setting>` flag, its setting, and the value it carries when written `--flag=value`. */
const FETCH_FLAG = /^--(fetch-[a-z-]+)(?:=(.*))?$/;

/** The variables one pnpm setting is read from: `npm_config_` up to pnpm 10, `pnpm_config_` from 11. */
function settingVariables(setting: string, value: string): Record<string, string> {
  const name = setting.replaceAll('-', '_');
  return { [`npm_config_${name}`]: value, [`pnpm_config_${name}`]: value };
}

/**
 * The audit's args with each `--fetch-<setting>` flag taken out, and the
 * variables that set it in their place. `pnpm audit` refuses the flags on
 * pnpm 9, 10 and 12 (`Unknown options: 'fetch-retries', 'fetch-timeout'`,
 * and 12's `unexpected argument`), so the slot could never reach a verdict
 * there, while every release reads the variables: 9 and 10 the
 * `npm_config_` ones, 11 and 12 the `pnpm_config_` ones, each ignoring the
 * other's. A flag written `--fetch-timeout 15000` takes the next argument as
 * its value, and one with no value, or an empty one, sets nothing. A setting
 * the args don't name keeps pnpm's own default, so a config that drops the
 * flags waits as long as pnpm does.
 */
export function fetchSettings(args: readonly string[]): { args: string[]; env: Record<string, string> } {
  const kept: string[] = [];
  const env: Record<string, string> = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    const flag = FETCH_FLAG.exec(arg);
    if (flag === null) {
      kept.push(arg);
      continue;
    }
    const next = args[i + 1];
    const value = flag[2] ?? (next !== undefined && !next.startsWith('-') ? next : undefined);
    if (flag[2] === undefined && value !== undefined) i += 1;
    if (value !== undefined && value !== '' && flag[1] !== undefined) Object.assign(env, settingVariables(flag[1], value));
  }
  return { args: kept, env };
}

/** `--audit-level` vocabulary, weakest first. `info` never gates (as in pnpm). */
export const AUDIT_LEVELS = ['low', 'moderate', 'high', 'critical'] as const;
export type AuditLevel = (typeof AUDIT_LEVELS)[number];

/**
 * The gate threshold the args declare, as `--audit-level=high` or in two
 * words, and by the last of them, as pnpm reads it. Absent flag → `'low'`,
 * mirroring the tool's own default so the invocation and the verdict agree; an
 * unrecognized value also falls back to `'low'` (gate wider, never narrower,
 * on a typo).
 */
export function auditLevelFromArgs(args: readonly string[]): AuditLevel {
  const at = args.findLastIndex((a) => /^--audit-level(?:=|$)/.test(a));
  const value = at === -1 ? undefined : (args[at]?.split('=')[1] ?? args[at + 1]);
  return AUDIT_LEVELS.find((l) => l === value) ?? 'low';
}

/** pnpm reports each level even when its count is zero. Only `info` never gates. */
function knownSeverity(level: unknown): level is AuditLevel | 'info' {
  return level === 'info' || AUDIT_LEVELS.some((severity) => severity === level);
}

/** A missing level or a count we can't read gives no evidence of a clean audit. */
function auditTotals(value: unknown): Record<string, number> | null {
  if (!isRecord(value) || !AUDIT_LEVELS.every((level) => Object.hasOwn(value, level))) return null;
  const counts: Record<string, number> = {};
  for (const [level, n] of Object.entries(value)) {
    if (!knownSeverity(level) || typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) return null;
    counts[level] = n;
  }
  return counts;
}

/**
 * pnpm 11 drops ignored advisories from the map while leaving them in the
 * totals. Count the map where present. Where an entry lacks a severity the
 * totals can still confirm a failure, but they can't clear that entry.
 */
function severityCounts(value: unknown, gating: readonly AuditLevel[]): Record<string, number> | null {
  if (!isRecord(value) || 'error' in value) return null;
  const metadata = value['metadata'];
  if (!isRecord(metadata)) return null;
  const totals = auditTotals(metadata['vulnerabilities']);
  const advisories = value['advisories'];
  if (totals === null || advisories === undefined) return totals;
  const fallback = gating.some((level) => (totals[level] ?? 0) > 0) ? totals : null;
  return advisoryCounts(advisories, fallback);
}

/** Each advisory contributes one known severity. Only a missing severity can use the totals. */
function advisoryCounts(advisories: unknown, fallback: Record<string, number> | null): Record<string, number> | null {
  if (!isRecord(advisories)) return null;
  const counts: Record<string, number> = {};
  for (const advisory of Object.values(advisories)) {
    if (!isRecord(advisory)) return null;
    const severity = advisory['severity'];
    if (severity === undefined) return fallback;
    if (!knownSeverity(severity)) return null;
    counts[severity] = (counts[severity] ?? 0) + 1;
  }
  return counts;
}

/**
 * pnpm's own error, when the audit ran but the advisory endpoint did not
 * answer: `{"error":{"code":23,"message":"The operation was aborted due to
 * timeout"}}` on stdout, nothing on stderr. Null for any other payload.
 */
function auditErrorMessage(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const error = value['error'];
  if (!isRecord(error)) return null;
  const message = error['message'];
  return typeof message === 'string' && message.trim() ? message.trim() : null;
}

/**
 * The outcome for an audit that reached no verdict — it did not run to
 * completion (registry down, fetch timeout, bad flag). A failure to verify is
 * never a pass, and it is not a finding either: -1 is the exit code a spawn
 * failure or timeout carries, and the one `triage` and the check skill read
 * as "harness problem", so the reader is sent to the network, not on a hunt
 * for an advisory. The first stderr line is the reason the orchestrator prints
 * under the slot; pnpm's own message rides it when the payload carried one.
 */
function noVerdict(command: string, outcome: CheckOutcome, json: ReturnType<typeof parseToolJson>): CheckOutcome {
  const message = json ? auditErrorMessage(json.value) : null;
  const headline = message
    ? `${command} audit could not complete: ${message}`
    : `${command} audit produced no readable JSON verdict`;
  const detail = message ? '' : outcome.stderr.trim() || outcome.stdout.trim();
  return {
    ok: false,
    exit_code: -1,
    stdout: outcome.stdout,
    stderr: `check-security: ${headline} (exit ${outcome.exit_code})${detail ? `\n${detail.slice(0, 500)}` : ''}\n`,
  };
}

/**
 * Run the `security` check against `cwd`. `args` are the resolved adapter args
 * (`audit --audit-level=<l> …`, config overrides included); `--json` is
 * appended when an override dropped it, since the evaluator needs the payload,
 * and each `--fetch-<setting>` flag is passed as the variables pnpm reads it
 * from instead ({@link fetchSettings}), over `env`, the variables its launch
 * sets. Never throws: an audit that never started or finished resolves to its
 * own outcome, which says why, and unparseable output to a failing one that
 * surfaces the tool's own message.
 */
export async function checkSecurity(opts: {
  cwd: string;
  command: string;
  args: readonly string[];
  spawn: AuditSpawn;
  timeoutSec?: number;
  env?: Readonly<Record<string, string>>;
}): Promise<CheckOutcome> {
  const { cwd, command, spawn, timeoutSec } = opts;
  const fetch = fetchSettings(opts.args);
  const args = fetch.args.includes('--json') ? fetch.args : [...fetch.args, '--json'];
  const level = auditLevelFromArgs(args);

  const outcome = await spawn(command, args, cwd, timeoutSec, { ...opts.env, ...fetch.env });
  if (outcome.exit_code === -1) return outcome;
  const json = parseToolJson(outcome.stdout);
  if (outcome.exit_code !== 0 && outcome.exit_code !== 1) return noVerdict(command, outcome, json);
  const gating = AUDIT_LEVELS.slice(AUDIT_LEVELS.indexOf(level));
  const counts = json ? severityCounts(json.value, gating) : null;
  if (!counts) return noVerdict(command, outcome, json);

  const above = gating.map((s) => [s, counts[s] ?? 0] as const).filter(([, n]) => n > 0);
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  // Only an advisory can explain pnpm's exit 1 on an otherwise clean report.
  if (outcome.exit_code === 1 && total === 0) return noVerdict(command, outcome, json);

  if (above.length === 0) {
    // pnpm's map also drops advisories below `--audit-level`, so a zero here
    // speaks only for the gated severities.
    const note =
      total > 0
        ? `${total} advisor${total === 1 ? 'y' : 'ies'} below --audit-level=${level}`
        : `no advisories at or above --audit-level=${level}`;
    return {
      ok: true,
      exit_code: 0,
      stdout: outcome.stdout,
      stderr: `check-security: ${note}; gate clean\n`,
    };
  }

  const breakdown = above.map(([s, n]) => `${n} ${s}`).join(', ');
  return {
    ok: false,
    exit_code: 1,
    stdout: outcome.stdout,
    stderr: `check-security: advisories at or above --audit-level=${level}: ${breakdown}\n`,
  };
}
