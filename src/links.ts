/**
 * Built-in relative-markdown-link check.
 *
 * Walks every `*.md` under `cwd` (minus the exclude set), parses inline
 * `[text](target)` links, and verifies that each relative target exists on
 * disk. External URLs and pure `#anchor` targets are skipped, and the rest is
 * read as Markdown and URLs read it: a title after the target, the `<…>`
 * around it, a `?query` and a `#fragment` are no part of the file's name, and
 * `%20` is a space. Links inside fenced code blocks and inline code spans are
 * examples, not links, and are skipped too.
 *
 * Two config knobs (`checks.links.{exclude,allowlist}`) tune the walk: `exclude`
 * adds directory names to skip on top of the built-in set (repos with generated
 * or vendored markdown — `docs/`, `research/`, a `.ridgeline/` build store), and
 * `allowlist` is a set of regex sources; any link target one matches is treated
 * as valid (for deliberately illustrative `[x](target)` links that never resolve
 * on disk). Together they retire a project's bespoke link-checker script.
 *
 * Returns a result the orchestrator persists to `.check/links.json`:
 *   stdout `{ "ok": true }`                  on success (exit 0)
 *   stdout `[{ file, line, link, resolved }]` on miss   (exit 1)
 *
 * A link is followed only inside the repository, which is the git work tree
 * the check runs in, or its own directory where there is none. One that leads
 * out, by `..` or through a symlink, is reported as leading outside, with
 * `outside: true`, and nothing out there is looked at: whether a path exists
 * on the machine is not something a repo's markdown gets to ask
 * (`./contain.ts`).
 */

import { readdir, readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

import type { Root } from './contain.js';
import { locatedSync, workTree } from './contain.js';

/** The shape every check (spawned or built-in) produces. */
export type CheckOutcome = {
  ok: boolean;
  exit_code: number;
  stdout: string;
  stderr: string;
  /**
   * Set when a built-in declined to run here, as `snippets` and `smoke` do
   * when their scratch directory can't be written: the run records the check
   * as skipped, with this as its reason, and persists nothing.
   */
  skip?: string;
  /**
   * Set when the check was refused before its tool spawned, as a missing
   * tool, a missing setup step or missing `prose` exemplars refuse one: the
   * refusal's first line, which the summary records as the failed check's
   * `reason`, as `FixOutcome.refusal` does for a fixer. The whole message is
   * on stderr.
   */
  refusal?: string;
};

/**
 * The outcome of the built-in `slot` check when it failed with nothing of its
 * own to report: `error` as JSON on stdout, and on stderr the same, or
 * `detail`, for a person who needs more.
 */
export function builtInError(slot: string, error: string, detail: string = error): CheckOutcome {
  return {
    ok: false,
    exit_code: 1,
    stdout: `${JSON.stringify({ ok: false, error }, null, 2)}\n`,
    stderr: `check-${slot}: ${detail}\n`,
  };
}

/**
 * A {@link CheckOutcome} as `spawnCheck` makes it, with two details for
 * checkride's own use. The types the package exports hold a `CheckOutcome`,
 * which makes each of its fields public, so these two have a type that no
 * exported one holds. At run time both stay on the outcome, and `failureLine`
 * reads `signal` there.
 */
export type SpawnedOutcome = CheckOutcome & {
  /**
   * The signal that ended the check's process, when one did that checkride
   * didn't send for a timeout or too much output. The process never exited
   * then, so `exit_code` is -1.
   */
  signal?: NodeJS.Signals;
  /**
   * Both streams as the tool's own bytes, set when their text doesn't give
   * them back: a byte that isn't UTF-8 reads as U+FFFD. The raw files are
   * written from these, a note added to `stderr` included, and everything that
   * reads the output reads the text.
   */
  raw?: { stdout: Buffer; stderr: Buffer };
};

type LinkMiss = {
  file: string;
  line: number;
  link: string;
  resolved: string;
  /** Set on a link that leads outside the repository, which is reported without being followed. */
  outside?: true;
};

/**
 * Config-provided tuning for the links check, carried on the resolved adapter
 * (whose fields are optional, hence the explicit `| undefined`).
 */
export type LinksOptions = {
  /** Directory names to skip *in addition to* {@link DEFAULT_EXCLUDE_DIRS}. */
  exclude?: readonly string[] | undefined;
  /**
   * Regex sources; a link target matching any is treated as valid (never a
   * miss). For deliberately illustrative links that don't resolve on disk.
   */
  allowlist?: readonly string[] | undefined;
};

/**
 * Directories never walked for markdown — build output, VCS, tool caches,
 * installed dependencies (`node_modules`, Go's `vendor/`, the `.venv/` that
 * `uv sync` fills, Cargo's `target/`, and the providers `terraform init`
 * unpacks under `.terraform/`, each holding READMEs whose links point into
 * docs the package doesn't ship), and test fixtures, whose markdown is test
 * data and whose broken links are usually deliberate. The walk reads the
 * filesystem, not git, so a gitignored `.venv/` would be read too. `exclude`
 * only adds to this set, so a repo can't opt a `fixtures/` directory back in.
 */
const DEFAULT_EXCLUDE_DIRS: readonly string[] = [
  'node_modules',
  'vendor',
  '.venv',
  'target',
  '.terraform',
  'dist',
  '.check',
  '.stryker-tmp',
  '.git',
  '.fallow',
  'coverage',
  '.pnpm-store',
  'fixtures',
];

/**
 * A link's target: in angle brackets, or bare, where a parenthesis is escaped
 * or one of a pair. It may not hold an unpaired `(`: without that, a line of
 * unclosed links is rescanned to its end from every one of them, which on a
 * long line never finishes.
 */
const TARGET = String.raw`<[^<>\n]*>|(?:\\.|\((?:\\.|[^()\\\n])*\)|[^()\\\n])+?`;

/** The title that can follow a target, in quotes or in parentheses. */
const TITLE = String.raw`"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\([^()\n]*\)`;

/**
 * What a line's links are read from: an escaped character, a bracket that opens
 * a link's text or an image's, or one that closes it, with what a link's
 * parentheses hold after it, and the target in that.
 */
const BRACKET_RE = new RegExp(String.raw`\\.|!?\[|\](?:\((\s*(?!\s)(${TARGET})(?<!\s)(?:\s+(?:${TITLE}))?\s*)\))?`, 'g');

/**
 * A target that names nothing in the repo: one with a URL's scheme, or a host.
 * A `file:` URL is neither here nor external, being a path on one machine, and
 * `config.ts:12` is a file and a line rather than a scheme, so both are checked.
 */
const EXTERNAL_RE = /^(?!file:)(?:[a-z][a-z\d+-]+:|\/\/)/i;

/** An opening or closing code fence: up to 3 leading spaces, then 3+ backticks or tildes. */
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

/** What puts a line in a quote. */
const QUOTE_RE = /^ {0,3}> ?/;

/** What opens a list item: its marker, and up to 4 spaces before its text, or one before a line of code. */
const ITEM_RE = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?: {1,4}(?! )| |$)/;

/** How many quotes and list items, one in another, are told apart, since each line is read past them all. A deeper one is text. */
const DEEPEST = 100;

async function walkMarkdown(dir: string, acc: string[], exclude: ReadonlySet<string>): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return acc;
  }
  const directories: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!exclude.has(entry.name)) directories.push(full);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      acc.push(full);
    }
  }
  // Descend into subdirectories concurrently; each accumulates into `acc`.
  await Promise.all(directories.map((full) => walkMarkdown(full, acc, exclude)));
  return acc;
}

/** A link with nothing to verify on disk: an external URL, or one the allowlist matches, by its target or as written. */
function isIgnorable({ link, target }: Link, allowlist: readonly RegExp[]): boolean {
  return EXTERNAL_RE.test(target) || allowlist.some((re) => re.test(target) || re.test(link));
}

/** `text` with its percent escapes decoded, or as it is when one is malformed. */
function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * The files a target may name: as it's written, for a name that holds a `%`,
 * a `?` or a backslash of its own, then as a URL, its query dropped, its
 * backslash escapes undone and its percent escapes decoded. None for a target
 * that names only a place in its own page.
 */
function namedFiles(target: string): string[] {
  const written = target.replace(/#.*$/, '').trim();
  const asUrl = decoded(written.replace(/\?.*$/, '').replaceAll(/\\([!-/:-@[-`{-~])/g, '$1'));
  return asUrl === '' ? [] : [written, asUrl];
}

/** The path on disk of a file a link in `mdPath` names. */
function resolveFile(file: string, mdPath: string, repoRoot: string): string {
  return isAbsolute(file) ? join(repoRoot, file) : resolve(dirname(mdPath), file);
}

/** The run of backticks or tildes that opens a code fence on `line`, or `null` when it opens none. */
function openingFence(line: string): string | null {
  const [, marker = '', info = ''] = FENCE_RE.exec(line) ?? [];
  // A backtick fence's info string may not itself contain a backtick, so
  // ``` `a` ``` stays an inline span rather than opening a block.
  return marker === '' || (marker.startsWith('`') && info.includes('`')) ? null : marker;
}

/** Whether `line` closes the fence `open`: same character, at least as long, nothing trailing. */
function closesFence(line: string, open: string): boolean {
  const [, marker = '', info = ''] = FENCE_RE.exec(line) ?? [];
  return marker.startsWith(open) && info.trim() === '';
}

/** Index just past the run of backticks starting at `start`. */
function backtickRunEnd(line: string, start: number): number {
  let i = start;
  while (i < line.length && line[i] === '`') i += 1;
  return i;
}

/**
 * Index just past the next run of exactly `length` backticks at or after
 * `from` — the delimiter that would close a span — or `-1` when there is none.
 */
function closingRunEnd(line: string, from: number, length: number): number {
  let i = from;
  while (i < line.length) {
    if (line[i] !== '`') {
      i += 1;
      continue;
    }
    const end = backtickRunEnd(line, i);
    if (end - i === length) return end;
    i = end;
  }
  return -1;
}

/**
 * Blank out inline code spans, so an illustrative `[text](target)` inside
 * backticks is not read as a link. Spans are replaced with spaces rather than
 * removed to keep the rest of the line's offsets intact. A span opens on a run
 * of backticks and closes on the next run of exactly that length; an unclosed
 * run is literal text and left alone. Spans that straddle a newline are not
 * matched — this is a per-line pass.
 */
function maskCodeSpans(line: string): string {
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (line[i] !== '`') {
      out += line[i];
      i += 1;
      continue;
    }
    const openEnd = backtickRunEnd(line, i);
    const closeEnd = closingRunEnd(line, openEnd, openEnd - i);
    if (closeEnd === -1) {
      out += line.slice(i, openEnd);
      i = openEnd;
      continue;
    }
    out += ' '.repeat(closeEnd - i);
    i = closeEnd;
  }
  return out;
}

/** `line` with each tab among its indentation and markers as the spaces it stands for, to the next multiple of 4 columns. */
function untabbed(line: string): string {
  let column = 0;
  return line.replace(/^[ \t>*+\-\d.)]*\t/, (lead) =>
    lead.replaceAll(/\t|[^\t]+/g, (part) => {
      const spaced = part === '\t' ? ' '.repeat(4 - (column % 4)) : part;
      column += spaced.length;
      return spaced;
    }),
  );
}

/** A quote, among the widths of the list items a line is in. */
const QUOTE = 0;

/**
 * Where a file has been read to: the quotes and list items it's in, each item
 * by how far its text is indented, the code fence open in them, the brackets
 * open in the paragraph, and whether the last line was part of one.
 */
type Place = { blocks: number[]; fence: string | null; brackets: string[]; prose: boolean };

/**
 * How many of `blocks` a line is in, and what it holds past them: a quote
 * takes a line with its marker, and a list item one indented as far as its
 * text, or blank.
 */
function continuing(line: string, blocks: readonly number[]): { depth: number; rest: string } {
  let rest = line;
  for (const [depth, width] of blocks.entries()) {
    const lead = width === QUOTE ? QUOTE_RE.exec(rest)?.[0] : rest.slice(0, width);
    if (lead === undefined || (width !== QUOTE && lead.trim() !== '')) return { depth, rest };
    rest = rest.slice(lead.length);
  }
  return { depth: blocks.length, rest };
}

/** The quotes and list items `line` opens, `room` of them at most, and what it holds past them. */
function opening(line: string, room: number): { opened: number[]; rest: string } {
  const opened: number[] = [];
  let rest = line;
  while (opened.length < room) {
    const quote = QUOTE_RE.exec(rest)?.[0];
    const mark = quote ?? ITEM_RE.exec(rest)?.[0];
    if (mark === undefined) break;
    opened.push(quote === undefined ? mark.length : QUOTE);
    rest = rest.slice(mark.length);
  }
  return { opened, rest };
}

/**
 * The text `line` holds, or `''` for a line of a code fence, taking `at` past
 * it. A fence ends on its closing line, or with the quote or list item it's in.
 */
function textOf(line: string, at: Place): string {
  const { depth, rest: held } = continuing(untabbed(line), at.blocks);
  if (at.fence !== null && depth === at.blocks.length) {
    if (closesFence(held, at.fence)) at.fence = null;
    return '';
  }
  const { opened, rest } = opening(held, DEEPEST - depth);
  at.fence = openingFence(rest);
  const prose = at.fence === null && rest.trim() !== '';
  // A paragraph's later lines may leave out the markers and the indentation of what it's in.
  if (!prose || !at.prose || opened.length > 0) {
    at.blocks = [...at.blocks.slice(0, depth), ...opened];
    at.brackets = [];
  }
  at.prose = prose;
  return prose ? rest : '';
}

/** One inline link: its 1-based line, what its parentheses hold, as written, and the target in that. */
type Link = { line: number; link: string; target: string };

/**
 * The links that end on line `line`, whose text is `text`. `open` holds each
 * bracket still open, from the lines above too, since a link's text may wrap.
 * That text may hold brackets and images, but no other link, so a link leaves
 * no bracket before it open.
 */
function linksIn(text: string, line: number, open: string[]): Link[] {
  const links: Link[] = [];
  BRACKET_RE.lastIndex = 0;
  for (let part = BRACKET_RE.exec(text); part !== null; part = BRACKET_RE.exec(text)) {
    const [bracket, link, target = ''] = part;
    if (bracket === '[' || bracket === '![') open.push(bracket);
    if (!bracket.startsWith(']')) continue;
    const opener = open.pop();
    if (opener === undefined || link === undefined) {
      BRACKET_RE.lastIndex = part.index + 1;
      continue;
    }
    links.push({ line, link, target: target.replace(/^<(.*)>$/, '$1') });
    if (opener === '[') open.length = 0;
  }
  return links;
}

/**
 * Collect every inline link, skipping fenced code blocks and inline code
 * spans — links shown as examples in code are not links to verify.
 */
function parseLinks(text: string): Link[] {
  const at: Place = { blocks: [], fence: null, brackets: [], prose: false };
  return text.split(/\r?\n/).flatMap((line, i) => {
    const scannable = maskCodeSpans(textOf(line, at));
    return linksIn(scannable, i + 1, at.brackets);
  });
}

async function checkFile(mdPath: string, repoRoot: string, allowlist: readonly RegExp[], within: Root): Promise<LinkMiss[]> {
  let text: string;
  try {
    text = await readFile(mdPath, 'utf8');
  } catch {
    return [];
  }
  const misses: LinkMiss[] = [];
  for (const found of parseLinks(text)) {
    if (isIgnorable(found, allowlist)) continue;
    const places = namedFiles(found.target).map((file) => {
      const path = resolveFile(file, mdPath, repoRoot);
      return { path, where: locatedSync(within, path) };
    });
    const last = places.at(-1);
    if (last === undefined || places.some(({ where }) => typeof where === 'object')) continue;
    misses.push({
      file: relative(repoRoot, mdPath),
      line: found.line,
      link: found.link,
      resolved: relative(repoRoot, last.path),
      ...(last.where === 'outside' ? { outside: true as const } : {}),
    });
  }
  return misses;
}

/**
 * Run the links check against `cwd`; never throws on a per-file read failure.
 * `options.allowlist` sources are compiled once here — they are validated at
 * config-resolution time (`invalidConfig`), so compilation is expected to
 * succeed.
 */
export async function checkLinks(cwd: string, options: LinksOptions = {}): Promise<CheckOutcome> {
  const exclude = new Set([...DEFAULT_EXCLUDE_DIRS, ...(options.exclude ?? [])]);
  const allowlist = (options.allowlist ?? []).map((src) => new RegExp(src));
  // The walk collects files as its reads land, so they are put in order here.
  const files = (await walkMarkdown(cwd, [], exclude)).toSorted();
  // Each file is read and checked independently — run them concurrently.
  const within = workTree(cwd);
  const misses = (await Promise.all(files.map((f) => checkFile(f, cwd, allowlist, within)))).flat();

  if (misses.length === 0) {
    return { ok: true, exit_code: 0, stdout: `${JSON.stringify({ ok: true }, null, 2)}\n`, stderr: '' };
  }

  const stderr = misses
    .map((m) => m.outside === true
      ? `check-links: link in ${m.file}:${m.line} -> ${m.link} leads outside the repository, where no link is followed`
      : `check-links: broken link in ${m.file}:${m.line} -> ${m.link} (resolved: ${m.resolved})`)
    .join('\n');
  return {
    ok: false,
    exit_code: 1,
    stdout: `${JSON.stringify(misses, null, 2)}\n`,
    stderr: `${stderr}\n`,
  };
}
