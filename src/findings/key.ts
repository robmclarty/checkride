/**
 * The baseline key form every diagnostic parser shares, `<file>:<rule>:<message>`
 * (fallow keeps its own forms).
 *
 * A key names a finding by what it is rather than where it sits, so a finding
 * keeps its key when unrelated edits shift its line and column. That is what
 * lets the baseline subtract already-known findings without re-flagging them
 * every time surrounding code moves.
 */

/**
 * A place a message names beside its finding's own, as ruff's `from line 8`,
 * govet's `at line 6`, eslint's `on line 3 column 7` and revive's `(lines 56
 * and 58)` do, and dupl's `28-39 lines are duplicate of \`a.go:41-52\``. Each
 * is matched by the words around it, since a name can end in `line 8` too: a
 * second key `column 1` in one object isn't a second `column 2`.
 */
const PLACES =
  /(?<=\b(?:at|from|on) line (?:\d+ column )?)\d+|(?<=\(lines )\d+ and \d+(?=\))|\b\d+-\d+(?= lines are duplicate of )|(?<=\.go:)\d+-\d+(?=`)/g;

/** `text` with each place it names left out, since an edit above that place moves it. */
export function placeless(text: string): string {
  return text.replace(PLACES, '…');
}

/**
 * Build a finding's key from its identity. Line and column are intentionally
 * excluded so the key survives edits that only move the code, and so is a place
 * the message names ({@link placeless}); the message is whitespace-collapsed so
 * cosmetic wrapping differences don't split one finding into two. `rule` is
 * empty for tools (cspell) that don't name a rule.
 */
export function findingKey(file: string, rule: string, message: string): string {
  return `${file}:${rule}:${placeless(message.replace(/\s+/g, ' ').trim())}`;
}
