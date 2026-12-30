/**
 * The defensive readers the diagnostic parsers share: tolerant JSON, string
 * and array coercion, whether an argv shows a tool's own flags, and the
 * value one takes, a config's text without its comments, and a line of output
 * as a reason quotes it.
 */

import { parseToolJson } from '../tool-json.js';

/**
 * Parse JSON output defensively; malformed input yields `null`, never a throw.
 * Tolerant of a launcher preamble ahead of the JSON — see `parseToolJson` —
 * because a parser that silently finds no findings would quietly stop
 * masking the baseline rather than fail loudly.
 */
export function parseJson(raw: string): unknown {
  return parseToolJson(raw)?.value ?? null;
}

/**
 * Parse JSON-lines output defensively: the value of each line that parses on
 * its own, in order. A line that doesn't (a launcher's preamble, a stray
 * print) is passed over rather than voiding the rest, so one foreign line
 * can't hide every finding behind it.
 */
export function jsonLines(raw: string): unknown[] {
  const values: unknown[] = [];
  for (const line of raw.split('\n')) {
    const value = line.trim() === '' ? undefined : parseToolJson(line)?.value;
    if (value !== undefined) values.push(value);
  }
  return values;
}

/** Read a field as a string, or `''` when it is missing or not a string. */
export function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** Coerce an unknown to an array of unknowns (non-arrays become empty). */
export function asArray(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : [];
}

/** The package managers whose `run <name>` starts a package script. */
const SCRIPT_RUNNERS: ReadonlySet<string> = new Set(['pnpm', 'npm', 'yarn', 'bun']);

/**
 * Whether `argv` runs one of `tools` itself: an element is the tool's name, or
 * a path ending in it. A wrapper (`sh -c "…"`, a package script, a shell
 * script) hides the tool's flags, so whether a warning gates can't be read
 * off its argv. A script named after its tool, as `pnpm run oxlint` runs, is
 * one too.
 */
export function runsTool(argv: readonly string[], tools: readonly string[]): boolean {
  const at = argv.findIndex((arg) => tools.some((tool) => arg === tool || arg.endsWith(`/${tool}`)));
  return at !== -1 && !(SCRIPT_RUNNERS.has(argv[0] ?? '') && argv.slice(1, at).includes('run'));
}

/** The value an argv flag takes, as `--flag=value` or `--flag value`, from the first of its spellings found. */
export function flagValue(argv: readonly string[], spellings: readonly string[]): string | undefined {
  for (const [i, arg] of argv.entries()) {
    const spelling = spellings.find((s) => arg === s || arg.startsWith(`${s}=`));
    if (spelling !== undefined) return arg === spelling ? argv[i + 1] : arg.slice(spelling.length + 1);
  }
  return undefined;
}

/** Each of `names` as `ParseContext.read` takes it, from the check's root up to the repo's, the nearest directory's first. */
export function upward(root: string | undefined, names: readonly string[]): string[] {
  const above = root === undefined || root === '' || root === '.' ? 0 : root.split('/').length;
  return Array.from({ length: above + 1 }, (_, up) => names.map((name) => `${'../'.repeat(up)}${name}`)).flat();
}

/** A quoted string or a comment, as YAML and TOML write each. A quote opens a string only where a value can start, never in `it's`. */
const HASHED = /(?<=^|[\s,[{:=])(?:"(?:[^"\\\n]|\\.)*"?|'[^'\n]*'?)|(?<!\S)#.*/g;

/** The same, as JSON with comments and JavaScript write each. */
const SLASHED = /"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?|`(?:[^`\\]|\\[\s\S])*`?|\/\/.*|\/\*[\s\S]*?(?:\*\/|$)/g;

/** `text`, the config `file` holds, without its comments. A quoted string stays whole, since a glob in one can hold what would open a comment. */
export function withoutComments(file: string, text: string): string {
  return text.replaceAll(/\.(?:ya?ml|toml)$/i.test(file) ? HASHED : SLASHED, (token) => (/^[/#]/.test(token) ? '' : token));
}

/**
 * A tool's line or column number as a 1-based one: `value` counted from
 * `base`, or `undefined` when the tool gave no whole number at or above it.
 */
export function oneBased(value: unknown, base: 0 | 1): number | undefined {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) && n >= base ? n - base + 1 : undefined;
}

/** `text` as a Markdown code span: in two backticks, a space inside, where it holds one itself, as a template literal type does. */
export function codeSpan(text: string): string {
  return text.includes('`') ? `\`\` ${text} \`\`` : `\`${text}\``;
}

/** The `line` and `column` fields of a finding, each left out when unknown. */
export function located(line: number | undefined, column: number | undefined): { line?: number; column?: number } {
  return { ...(line !== undefined ? { line } : {}), ...(column !== undefined ? { column } : {}) };
}
