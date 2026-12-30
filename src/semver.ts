/**
 * Whether a version is in a range, as npm reads the ones a `package.json`'s
 * `engines` holds: `>=22.18`, `^24`, `24.x`, `>=22 <28`, `22 - 24` and
 * `20 || >=22`. Released versions are all it compares, so a prerelease tag
 * is dropped from either side. A range npm can't read, such as `22+`, admits
 * no version.
 */

/** A version's numbers, the major first. One left out counts as 0. */
type Version = readonly number[];

/** The versions from `from`, which it holds, up to `to`, which it doesn't. */
type Span = { from: Version; to: Version };

const ANY: Span = { from: [0], to: [Infinity] };

function compare(a: Version, b: Version): number {
  const at = [0, 1, 2].find((i) => (a[i] ?? 0) !== (b[i] ?? 0));
  return at === undefined ? 0 : (a[at] ?? 0) - (b[at] ?? 0);
}

/** The first version past every one `v` names: 25 for `24`, 24.2 for `24.1`, 24.1.4 for `24.1.3`. */
function past(v: Version): Version {
  return [...v.slice(0, -1), (v.at(-1) ?? 0) + 1];
}

/** How many of `v`'s numbers a caret holds still: up to the first that isn't 0. */
function caretWidth(v: Version): number {
  const first = v.findIndex((n) => n > 0);
  return first === -1 ? v.length : first + 1;
}

/** What each operator admits, by the version after it. */
const SPANS: Readonly<Record<string, (v: Version) => Span>> = {
  '=': (v) => ({ from: v, to: past(v) }),
  '>=': (v) => ({ from: v, to: ANY.to }),
  '>': (v) => ({ from: past(v), to: ANY.to }),
  '<=': (v) => ({ from: ANY.from, to: past(v) }),
  '<': (v) => ({ from: ANY.from, to: v }),
  '~': (v) => ({ from: v, to: past(v.slice(0, 2)) }),
  '^': (v) => ({ from: v, to: past(v.slice(0, caretWidth(v))) }),
};

/** One of a version's numbers, or the `x` or `*` that leaves it open. */
const PART = String.raw`(0|[1-9]\d*|[xX*])`;

/** An operator, when there is one, and up to three parts, with a tag after the third. Nothing at all is a comparator too. */
const COMPARATOR = new RegExp(String.raw`^(?:([<>]=?|[=~^])?[v=]*${PART}(?:\.${PART}(?:\.${PART}(?:[-+][\w.+-]+)?)?)?)?$`);

/** What one comparator admits, which is anything for one that names no version, as `*` doesn't. */
function spanOf(comparator: string): Span {
  const [, operator = '=', ...parts] = COMPARATOR.exec(comparator) ?? [];
  const open = parts.findIndex((part) => Number.isNaN(Number(part)));
  const version = parts.slice(0, open === -1 ? parts.length : open).map(Number);
  return version.length === 0 ? ANY : (SPANS[operator]?.(version) ?? ANY);
}

/** The versions both spans hold. */
function both(a: Span, b: Span): Span {
  return { from: compare(a.from, b.from) > 0 ? a.from : b.from, to: compare(a.to, b.to) < 0 ? a.to : b.to };
}

/** The versions `range` admits, one span to each of its `||` alternatives, and none where npm can't read it. */
function spansOf(range: string): Span[] {
  const alternatives = range.split('||').map((alternative) =>
    alternative
      .trim()
      .replace(/^(\S+)\s+-\s+(\S+)$/, '>=$1 <=$2')
      .replaceAll('~>', '~')
      .replaceAll(/([<>=~^])\s+/g, '$1')
      .split(/\s+/),
  );
  const readable = alternatives.flat().every((comparator) => COMPARATOR.test(comparator));
  return readable ? alternatives.map((comparators) => comparators.map(spanOf).reduce(both)) : [];
}

/** Whether npm can read `range`. */
export function isRange(range: string): boolean {
  return spansOf(range).length > 0;
}

/** Whether `version`, such as `24.1.0`, is in `range`. */
export function inRange(version: string, range: string): boolean {
  const { from } = spanOf(version);
  return spansOf(range).some((span) => compare(from, span.from) >= 0 && compare(from, span.to) < 0);
}

/** The major of the lowest version both ranges admit, or `undefined` where no version is in both. */
export function lowestMajor(a: string, b: string): number | undefined {
  const shared = spansOf(a).flatMap((one) => spansOf(b).map((other) => both(one, other)));
  const majors = shared.filter(({ from, to }) => compare(from, to) < 0).map(({ from }) => from[0] ?? 0);
  return majors.length === 0 ? undefined : Math.min(...majors);
}
