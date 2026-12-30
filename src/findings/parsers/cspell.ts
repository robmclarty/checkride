/**
 * cspell's default reporter: one `<file>:<line>:<col> - <message>` line per
 * unknown word, on stdout, its line and column 1-based.
 */

import { posix } from 'node:path';

import { parseRecord } from '../../json.js';
import { findingKey } from '../key.js';
import { rebasePath } from '../paths.js';
import { codeSpan, flagValue, located, oneBased, withoutComments } from '../read.js';
import type { KeyedFinding, Parser, RunContext } from '../types.js';

/** cspell default reporter line: `<file>:<line>:<col> - <message>`. */
const CSPELL_LINE = /^(.+?):(\d+):(\d+) - (.+)$/;

/**
 * What cspell prints on stderr for a file it couldn't check, or a config or a
 * dictionary it couldn't load. It checks the other files and exits 1, as it
 * does for an unknown word, so only this line says some words went unread.
 */
const CSPELL_ERROR = /^(?:Failed to process|Linter|Configuration|Dictionary Error with)\b.*$/m;

/** Each of `names` with each of `endings`. */
function ending(names: readonly string[], endings: readonly string[]): string[] {
  return names.flatMap((name) => endings.map((end) => `${name}.${end}`));
}

const YAML = ['yaml', 'yml'];
const DATA = ['json', 'jsonc', ...YAML];
const CODE = ['mjs', 'cjs', 'js', 'toml', 'mts', 'ts', 'cts'];
const JSON_CONFIGS = ['.cspell.json', 'cspell.json', '.cSpell.json', 'cSpell.json', '.cspell.jsonc', 'cspell.jsonc'];

/** Where cspell looks for its config from the directory it runs in, in its own order. It reads the first it finds alone (10.7.0). */
const CONFIGS = [
  'package.json',
  ...JSON_CONFIGS,
  ...['cspell.json', 'cSpell.json', '.cspell.json'].map((name) => `.vscode/${name}`),
  ...ending(['.cspell.config', 'cspell.config'], DATA),
  ...ending(['cspell.config', '.cspell.config'], CODE),
  ...ending(['.cspell', 'cspell'], YAML),
  ...[...JSON_CONFIGS, ...ending(['cspell.config', '.cspell.config'], [...DATA, ...CODE]), ...ending(['cspell'], YAML)].map((name) => `.config/${name}`),
];

/** A config's text that sets `failFast` to anything but `false`, in any of the forms cspell reads one in. */
const FAIL_FAST = /\bfailFast\b["']?\s*[:=](?!\s*false\b)/;

/** The config `file` holds, as `text` without its comments, or `null` when it holds none: a `package.json` holds one under `cspell`. */
function configIn(file: string, text: string): string | null {
  if (posix.basename(file) !== 'package.json') return withoutComments(file, text);
  const own = parseRecord(text)?.['cspell'];
  return own === undefined ? null : JSON.stringify(own);
}

/** Whether cspell ends its run at the first file with a finding: its argv says so, or, where that says neither, the config it reads does. */
function failsFast({ argv = [], read }: RunContext): boolean {
  const said = argv.findLast((arg) => arg === '--fail-fast' || arg === '--no-fail-fast');
  if (said !== undefined) return said === '--fail-fast';
  const named = flagValue(argv, ['-c', '--config']);
  for (const file of named === undefined ? CONFIGS : [named]) {
    const text = read?.(file) ?? null;
    const config = text === null ? null : configIn(file, text);
    if (config !== null) return FAIL_FAST.test(config);
  }
  return false;
}

/**
 * cspell names no rule, so each finding's rule is `''` and its key is
 * `<file>::<message>`. Every unknown word fails the run. A run that
 * couldn't read a file, or that ended at the first file with a finding,
 * stopped short: a word it never reached would read as fixed.
 */
export const cspellParser: Parser = {
  stream: 'stdout',
  parse: (raw, context) => {
    const findings: KeyedFinding[] = [];
    for (const line of raw.split('\n')) {
      const m = CSPELL_LINE.exec(line.trim());
      if (!m) continue;
      const file = rebasePath(context, m[1] ?? '');
      const message = m[4] ?? '';
      const at = located(oneBased(m[2], 1), oneBased(m[3], 1));
      findings.push({ file, ...at, rule: '', message, gates: true, key: findingKey(file, '', message) });
    }
    return findings;
  },
  stoppedShort: (findings, context) => {
    const [error] = CSPELL_ERROR.exec(context.output?.stderr ?? '') ?? [];
    if (error !== undefined) return `cspell stopped short: ${codeSpan(error.trim())}`;
    return findings.length > 0 && failsFast(context) ? 'cspell stopped short: `failFast` ends its run at the first file with a finding' : null;
  },
};
