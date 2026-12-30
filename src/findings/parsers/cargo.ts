/**
 * cargo `--message-format=json`, which `cargo clippy` and `cargo check` share:
 * one object per line, each diagnostic a `compiler-message` record carrying
 * `message: { level, code: { code }, message, spans: [{ file_name, line_start,
 * column_start, is_primary }] }`, its line and column 1-based, and a last
 * `build-finished` record. A span's path is relative to the workspace root,
 * which a rust target's root is.
 *
 * cargo builds no crate that depends on one with an error, so clippy under
 * `-D warnings`, which makes each lint an error, never sees what sits above
 * the first crate with one. The rust pack runs it under `-W warnings`
 * instead: each lint stays a warning, a `-D warnings` in `RUSTFLAGS`
 * notwithstanding, cargo builds past it and exits 0, and the report is the
 * check's verdict.
 */

import { isRecord } from '../../json.js';
import { findingKey } from '../key.js';
import { rebasePath } from '../paths.js';
import { asArray, codeSpan, jsonLines, located, oneBased, str } from '../read.js';
import type { Argv, KeyedFinding, ParseContext, Parser, RunContext } from '../types.js';

/** rustc's `-W warnings`, in each of its spellings, in an argv joined by spaces. */
const WARN_WARNINGS = /(?:^| )(?:-W ?|--warn[ =])warnings(?: |$)/;

/** rustc's `-D warnings`, likewise. */
const DENY_WARNINGS = /(?:^| )(?:-D ?|--deny[ =])warnings(?: |$)/;

/** The flag that has cargo print its report as JSON, likewise. */
const JSON_REPORT = /(?:^| )--message-format[ =]json/;

/** Whether a lint left a warning gates under `argv`: under `-W warnings`, and where the argv isn't known. */
function warningsGate(argv: Argv): boolean {
  return argv === undefined || WARN_WARNINGS.test(argv.join(' '));
}

/** Whether the report of a run under `argv` is its verdict: one that leaves each lint a warning, and prints a report to read them in. */
function reportDecides(argv: Argv): boolean {
  return warningsGate(argv) && JSON_REPORT.test(argv?.join(' ') ?? '');
}

/** Where a diagnostic points: its first primary span, or `{}` when it has none. */
function primarySpan(message: Record<string, unknown>): Record<string, unknown> {
  const span = asArray(message['spans']).find((s) => isRecord(s) && s['is_primary'] === true);
  return isRecord(span) ? span : {};
}

/**
 * Whether a diagnostic of `level` under `code` gates: an `error`, or an
 * internal compiler error's `error: …`, and, where `lintsGate`, a lint's
 * warning, which names its lint, as clippy's word on its own config file
 * doesn't.
 */
function gatesAt(level: string, code: string, lintsGate: boolean): boolean {
  return level.startsWith('error') || (lintsGate && level === 'warning' && code !== '');
}

/**
 * The finding one `compiler-message` record carries, or `null` when it carries
 * none. One with no span is a finding only when it gates, with no file, so a
 * spanless error still fails a baseline that grandfathers the rest, while a
 * spanless `failure-note` pointing at `rustc --explain` is no finding at all.
 */
function compilerFinding(record: Record<string, unknown>, context: ParseContext, lintsGate: boolean): KeyedFinding | null {
  const message = isRecord(record['message']) ? record['message'] : {};
  const text = str(message['message']);
  const level = str(message['level']);
  const code = isRecord(message['code']) ? str(message['code']['code']) : '';
  const gates = gatesAt(level, code, lintsGate);
  const span = primarySpan(message);
  const file = str(span['file_name']);
  if (!text || (!file && !gates)) return null;
  const path = rebasePath(context, file);
  return {
    file: path,
    ...located(oneBased(span['line_start'], 1), oneBased(span['column_start'], 1)),
    rule: code,
    message: text,
    ...(level ? { severity: level } : {}),
    gates,
    key: findingKey(path, code, text),
  };
}

/**
 * Every diagnostic a cargo build reported, once. cargo compiles a crate once
 * per target (`lib` and its `lib test`, say) and reports the same diagnostic
 * for each, so a repeat at the same place is dropped.
 *
 * Returns `null` for output with no `build-finished` record: a build that was
 * killed, or a manifest cargo couldn't read, reported only part of what it
 * would have found, and reading that as complete would let the ratchet prune
 * keys it never checked. A build cargo stopped at a crate with errors does
 * print the record, its `success` `false`.
 */
function parseCargo(raw: string, context: ParseContext, lintsGate: boolean): KeyedFinding[] | null {
  const records = jsonLines(raw).filter(isRecord);
  if (!records.some((r) => r['reason'] === 'build-finished')) return null;
  const seen = new Set<string>();
  const findings: KeyedFinding[] = [];
  for (const record of records) {
    if (record['reason'] !== 'compiler-message') continue;
    const finding = compilerFinding(record, context, lintsGate);
    if (finding === null) continue;
    const identity = JSON.stringify([finding.key, finding.line, finding.column, finding.severity]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    findings.push(finding);
  }
  return findings;
}

/** A lint's name, `unused_variables` or `clippy::unwrap_used`, where an error of the compiler's own is `E0308` or has none. */
const LINT = /^[a-z]/;

/**
 * What to change for cargo to go on past an error of `rule` with the check
 * still failing on it, after a `; `: nothing for a crate that doesn't compile,
 * or under an argv whose warnings pass.
 */
function pastIt(rule: string, argv: Argv): string {
  if (!LINT.test(rule)) return '';
  if (DENY_WARNINGS.test(argv?.join(' ') ?? '')) return '; run clippy with `-W warnings` instead of `-D warnings`, which still fails the check';
  return warningsGate(argv) ? '; set the lint to `warn`, which still fails the check' : '';
}

/** A diagnostic as a reason names it: its place, its message's first line, and its rule. */
function named({ file, line, column, message, rule }: KeyedFinding): string {
  const at = [file, line, column].filter(Boolean).join(':');
  const [first] = message.split('\n');
  return codeSpan([at, first, rule && `[${rule}]`].filter(Boolean).join(' '));
}

/** A build cargo gave up on, as its last record says. Quotes are escaped inside a JSON string, so no message can hold it. */
const BUILD_FAILED = /"reason":"build-finished","success":false/;

/** Why cargo gave up on a build that reported no error, as on a build script, whose failure is on stderr alone, or `null` where it didn't. */
function buildFailure(output: RunContext['output']): string | null {
  if (output === undefined || !BUILD_FAILED.test(output.stdout)) return null;
  const [line] = /^error: .*$/m.exec(output.stderr) ?? [];
  return line === undefined ? "cargo's build failed" : codeSpan(line);
}

/**
 * Why a clippy run stopped short of some findings, or `null` when it reached
 * them all: an error in a crate, which keeps cargo from the crates that depend
 * on it, or a build that failed on no diagnostic.
 */
function stoppedShortOf(findings: readonly KeyedFinding[], { argv, output }: RunContext): string | null {
  const error = findings.find(({ severity }) => severity?.startsWith('error') === true);
  if (error !== undefined) return `clippy stopped short at ${named(error)} (cargo checks no crate that depends on one with an error${pastIt(error.rule, argv)})`;
  const failure = buildFailure(output);
  return failure === null ? null : `clippy stopped short: ${failure}`;
}

/** `cargo clippy --message-format=json`, the rust pack's `lint`. */
export const clippyParser: Parser = {
  stream: 'artifact',
  parse: (raw, context) => parseCargo(raw, context, warningsGate(context.argv)),
  reportDecides,
  stoppedShort: stoppedShortOf,
};

/**
 * `cargo check --message-format=json`, the rust pack's `types`: the same
 * format, served to `checkride/findings` but never keyed into the baseline,
 * since cargo stops at the first crate with errors, so a run can't say which
 * of the errors it didn't reach were fixed.
 */
export const cargoCheckParser: Parser = { stream: 'artifact', parse: (raw, context) => parseCargo(raw, context, false), parseOnly: true };
