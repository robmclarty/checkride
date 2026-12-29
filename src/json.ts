/**
 * The narrowing primitives for parsed JSON, in one place, a JSON object read
 * from a file's text, and JSON written back in the layout its file had.
 *
 * Every module that reads bytes it did not write — a consumer's config, a
 * committed baseline, a tool's report — needs to ask "is this an object I can
 * index?" before touching a field, and each had grown its own answer. Two of
 * the four disagreed: the config and audit copies excluded arrays, the two
 * baseline copies did not, so `loadBaseline` accepted an array as its `slots`
 * map and iterated the indices. Small enough that duplication analysis never
 * saw it (`fallow.toml` sets `minTokens = 50`), which is exactly how four
 * copies of a five-line predicate drift apart unnoticed.
 *
 * Arrays and `null` are not records. `typeof null === 'object'` and
 * `typeof [] === 'object'` are the two JavaScript traps this exists to close,
 * and a caller that wants an array should say so.
 */

/** A parsed JSON object — the only `JSON.parse` result that can be indexed by key. */
export type JsonRecord = Record<string, unknown>;

/** Whether a parsed value is an indexable JSON object (arrays and `null` are not). */
export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether a parsed value is an array whose every element is a string. */
export function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((e) => typeof e === 'string');
}

/** The keys of a parsed object, or none for any other value. */
export function keysOf(value: unknown): string[] {
  return isRecord(value) ? Object.keys(value) : [];
}

/** `text` without the byte order mark an editor may have led it with, which npm reads past and `JSON.parse` refuses. */
export function withoutMark(text: string): string {
  return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

/** The object `text` holds, or `null` when it isn't JSON, holds anything else, or is `null` itself, as a file that can't be read is. */
export function parseRecord(text: string | null): JsonRecord | null {
  try {
    const value: unknown = JSON.parse(withoutMark(text ?? ''));
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/** `value` as JSON laid out as `raw` was: its indent, its line endings, and a last newline only if it had one. */
export function inStyleOf(raw: string, value: unknown): string {
  const indent = /^[ \t]+(?=")/m.exec(raw)?.[0] ?? 2;
  const text = `${JSON.stringify(value, null, indent)}${/\n\s*$/.test(raw) ? '\n' : ''}`;
  return raw.includes('\r\n') ? text.replaceAll('\n', '\r\n') : text;
}
