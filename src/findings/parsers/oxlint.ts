/**
 * oxlint `--format=json`: `{ diagnostics: [{ filename, code, message, severity,
 * labels: [{ span: { line, column } }] }] }`, its line and column 1-based.
 */

import { posix } from 'node:path';

import { isRecord } from '../../json.js';
import { findingKey } from '../key.js';
import { rebasePath } from '../paths.js';
import { asArray, flagValue, located, oneBased, parseJson, runsTool, str, upward, withoutComments } from '../read.js';
import type { KeyedFinding, ParseContext, Parser } from '../types.js';

/** oxlint severities that never fail a run on their own; any other value gates. */
const OXLINT_ADVISORY: ReadonlySet<string> = new Set(['warning', 'advice']);

/** The names oxlint looks for its config under, in the directory it runs in and then each one above. */
const CONFIGS = ['.oxlintrc.json', '.oxlintrc.jsonc', 'oxlint.config.ts', 'oxlint.config.mts'];

/** A config's text that sets `denyWarnings` to anything but `false`. */
const DENIES_WARNINGS = /\bdenyWarnings\b(?!["']?\s*:\s*false\b)/;

/** A config's `maxWarnings`, with its number where it's written as one. */
const MAX_WARNINGS = /\bmaxWarnings\b(?:["']?\s*:\s*(\d+))?/;

/**
 * How many warnings a run can pass with under the config at `path` and the
 * JSON ones it extends, the lowest any of them sets: none under
 * `denyWarnings`. It's read as text, since a config can be code. `seen` holds
 * the ones read so far, which can extend each other.
 */
function allowedBy(path: string, read: (path: string) => string | null, seen: Set<string>): number {
  const raw = seen.has(path) ? null : read(path);
  if (raw === null) return Infinity;
  seen.add(path);
  const text = withoutComments(path, raw);
  if (DENIES_WARNINGS.test(text)) return 0;
  const [limit, count = '0'] = MAX_WARNINGS.exec(text) ?? [];
  const [, bases = ''] = /"extends"\s*:\s*\[([^\]]*)\]/.exec(text) ?? [];
  const inherited = [...bases.matchAll(/"([^"]+)"/g)].map(([, base = '']) => allowedBy(posix.join(posix.dirname(path), base), read, seen));
  return Math.min(limit === undefined ? Infinity : Number(count), ...inherited);
}

/**
 * How many warnings an oxlint run can pass with. `--deny-warnings` and
 * `--max-warnings`, and `denyWarnings` and `maxWarnings` in the `options` of
 * its config, the one its argv names or else the nearest from the check's root
 * up to the repo's, make a warning fail the run while it still reports
 * `severity: "warning"`, so only the argv and the config show it. Either flag
 * counts as allowing none, and so does an argv that hides oxlint's flags, or
 * none at all: keying a warning that can't fail costs a false red, while
 * skipping one that can would mask a red run green.
 */
function warningsAllowed({ argv, root, read }: ParseContext): number {
  if (argv === undefined || !runsTool(argv, ['oxlint'])) return 0;
  if (argv.some((arg) => arg === '--deny-warnings' || arg === '--max-warnings' || arg.startsWith('--max-warnings='))) return 0;
  if (read === undefined) return Infinity;
  const path = flagValue(argv, ['-c', '--config']) ?? upward(root, CONFIGS).find((candidate) => read(candidate) !== null);
  return path === undefined ? Infinity : allowedBy(path, read, new Set());
}

/** Whether a diagnostic only advises, by its severity. */
function advises(d: unknown): boolean {
  return isRecord(d) && OXLINT_ADVISORY.has(str(d['severity']));
}

/** A diagnostic's first labelled span, where oxlint places it, or `{}` when it has none. */
function firstSpan(d: Record<string, unknown>): Record<string, unknown> {
  const [label] = asArray(d['labels']);
  return isRecord(label) && isRecord(label['span']) ? label['span'] : {};
}

/**
 * Every diagnostic that names a file and a message. One that can only advise
 * is marked as not gating, so the baseline doesn't key it: an advisory
 * warning's key would block masking when it first appears on an otherwise
 * grandfathered red run, though it could never fail the check itself. Past
 * the warnings the run can pass with, every one gates.
 *
 * Returns `null` unless the payload is a record holding a `diagnostics`
 * array: a clean run prints `{"diagnostics":[]}`, while a config oxlint can't
 * load, or a crash, prints something else or nothing, and reading that as
 * clean would let the ratchet prune every grandfathered key.
 */
export const oxlintParser: Parser = {
  stream: 'artifact',
  parse: (raw, context) => {
    const payload = parseJson(raw);
    if (!isRecord(payload) || !Array.isArray(payload['diagnostics'])) return null;
    const findings: KeyedFinding[] = [];
    const all = payload['diagnostics'].filter(advises).length > warningsAllowed(context);
    for (const d of asArray(payload['diagnostics'])) {
      if (!isRecord(d)) continue;
      const file = str(d['filename']);
      const message = str(d['message']);
      if (!file || !message) continue;
      const severity = str(d['severity']);
      const rule = str(d['code']);
      const path = rebasePath(context, file);
      const span = firstSpan(d);
      findings.push({
        file: path,
        ...located(oneBased(span['line'], 1), oneBased(span['column'], 1)),
        rule,
        message,
        ...(severity ? { severity } : {}),
        gates: all || !advises(d),
        key: findingKey(path, rule, message),
      });
    }
    return findings;
  },
};
