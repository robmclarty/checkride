/**
 * The `mise` pin source: a tool is declared when a `mise.toml` or `.mise.toml`
 * between the check's directory and the repo root names it under `[tools]`,
 * and it runs as `mise exec -- <bin>`.
 *
 * Only the keys are read. mise owns version resolution (a key's value can be a
 * prefix, `latest`, or a table with options), so checkride reads whether the
 * repo pins a tool, never which version the file names (R6.1). The version a
 * check records is the one mise resolved the pin to, which mise prints when
 * asked whether it can run the pinned copy. A `--pins` file is the exception:
 * its versions are read too, since the `override` source runs each tool as
 * `mise exec <id>@<version>` outside any config mise would find (R13.3).
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';

import { errorMessage } from '../errors.js';
import { dirsUpTo } from './walk.js';

/** The config files mise reads in each directory that the source looks in. */
const MISE_FILES = ['mise.toml', '.mise.toml'] as const;

/**
 * Variables every check launched through mise runs with, so mise never
 * installs a missing tool: `exec_auto_install` covers `mise exec`, and
 * `not_found_auto_install` covers a shim on `PATH` that names a tool mise
 * hasn't installed. A check never fetches a tool (D14).
 */
export const MISE_NO_INSTALL: Readonly<Record<string, string>> = {
  MISE_EXEC_AUTO_INSTALL: 'false',
  MISE_NOT_FOUND_AUTO_INSTALL: 'false',
};

/** One character of a line that sits outside every quoted string, with its index. */
type Unquoted = { ch: string; at: number };

/** The characters of `line` outside its quoted strings, in order. */
function unquoted(line: string): Unquoted[] {
  const out: Unquoted[] = [];
  let quote: string | null = null;
  for (let at = 0; at < line.length; at += 1) {
    const ch = line.charAt(at);
    if (quote !== null) {
      if (ch === '\\' && quote === '"') at += 1;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else {
      out.push({ ch, at });
    }
  }
  return out;
}

/** A comment, or a string in any of TOML's four forms: what a search for the multi-line two has to step over whole. */
const TOKEN = /#.*|"""(?:\\[^]|[^\\])*?"{3,5}|'''[^]*?'{3,5}|"(?:\\.|[^"\\\n])*"|'[^'\n]*'/g;

/** A config's lines, each multi-line string emptied first, so a script inside one is never read as TOML. */
function tomlLines(text: string): string[] {
  return text.replace(TOKEN, (token) => (/^(?:"""|''')/.test(token) ? '""' : token)).split(/\r?\n/);
}

/** The index of the first `ch` in `line` outside quotes, or -1. */
function firstUnquoted(line: string, ch: string): number {
  return unquoted(line).find((c) => c.ch === ch)?.at ?? -1;
}

/** A line without its trailing comment: everything from a `#` outside quotes on. */
function stripComment(line: string): string {
  const at = firstUnquoted(line, '#');
  return at === -1 ? line : line.slice(0, at).trimEnd();
}

/** A TOML key, bare or quoted, split on the dots outside quotes, with each part's quotes removed. */
function splitKey(key: string): string[] {
  const dots = unquoted(key).filter((c) => c.ch === '.').map((c) => c.at);
  const bounds = [-1, ...dots, key.length];
  return bounds.slice(1).map((end, i) => key.slice((bounds[i] ?? -1) + 1, end).trim().replace(/^(["'])(.*)\1$/, '$2'));
}

/** The table a TOML header line names, `[tools]` and `[tools.x]` alike, as its dotted path. */
function headerPath(line: string): string[] | null {
  const match = /^\[\[?\s*(.*?)\s*\]\]?$/.exec(stripComment(line));
  return match ? splitKey(match[1] ?? '') : null;
}

/** How far a value moves the bracket depth of a multi-line array or inline table, comment and quotes aside. */
function depthChange(value: string): number {
  const opens = new Set(['[', '{']);
  const closes = new Set([']', '}']);
  return unquoted(stripComment(value)).reduce((depth, c) => depth + (opens.has(c.ch) ? 1 : 0) - (closes.has(c.ch) ? 1 : 0), 0);
}

/** The tool a dotted key path declares: the segment after `tools`, or `null`. */
function toolOf(path: readonly string[]): string | null {
  return path[0] === 'tools' && path[1] !== undefined && path[1] !== '' ? path[1] : null;
}

/** Where a scan stands: the table its lines belong to, and how deep inside a value that spans lines. */
type ScanState = { table: string[]; depth: number };

/**
 * Read one line into `state`, returning the tool it declares, if any. A line
 * inside a value that spans lines, such as an array, is never read as a key.
 */
function scanLine(state: ScanState, raw: string): string | null {
  const line = raw.trim();
  if (state.depth > 0) {
    state.depth = Math.max(0, state.depth + depthChange(line));
    return null;
  }
  if (line === '' || line.startsWith('#')) return null;
  const header = headerPath(line);
  if (header !== null) {
    state.table = header;
    return toolOf(header);
  }
  const eq = firstUnquoted(line, '=');
  if (eq <= 0) return null;
  state.depth = Math.max(0, depthChange(line.slice(eq + 1)));
  return toolOf([...state.table, ...splitKey(line.slice(0, eq))]);
}

/**
 * Every tool a mise config's text declares: each key under `[tools]`, each
 * `[tools.<key>]` table, and each top-level `tools.<key>` dotted key.
 */
export function miseToolKeys(text: string): Set<string> {
  const state: ScanState = { table: [], depth: 0 };
  const keys = new Set<string>();
  for (const raw of tomlLines(text)) {
    const tool = scanLine(state, raw);
    if (tool !== null) keys.add(tool);
  }
  return keys;
}

/** Where mise declares a tool: the config file, relative to the repo root, and the key that named it. */
export type MiseDeclaration = { file: string; id: string };

/** The tool keys of the mise config at `path`, or none when it's missing or unreadable. */
function configKeys(path: string): Set<string> {
  try {
    return existsSync(path) ? miseToolKeys(readFileSync(path, 'utf8')) : new Set();
  } catch {
    return new Set();
  }
}

/**
 * The first mise config between `cwd` and `repo` that declares one of `ids`,
 * nearest first, or `null` when none does. mise merges every config file up
 * the tree, so a key in any of them declares the tool.
 */
export function miseDeclaration(cwd: string, repo: string, ids: readonly string[]): MiseDeclaration | null {
  for (const dir of dirsUpTo(cwd, repo)) {
    for (const name of MISE_FILES) {
      const path = join(dir, name);
      const keys = configKeys(path);
      const id = ids.find((candidate) => keys.has(candidate));
      if (id !== undefined) return { file: relative(repo, path) || name, id };
    }
  }
  return null;
}

/** How long `mise which` may take before the check fails rather than wait on it. */
const MISE_WHICH_TIMEOUT_MS = 10_000;

/**
 * Whether mise can run the copy of `bin` it pins for `cwd`, asked through
 * `mise which --version <bin>` with installs switched off, or why not when it
 * can't.
 *
 * `mise exec` can't be trusted with this. With auto-install off, a pinned
 * version that isn't installed makes it warn and run whatever `bin` is on
 * `PATH` (checked against mise 2026.10.4), which is the fall-through a pin
 * exists to rule out (D12). `mise which` exits 1 for that pin instead. The
 * question costs one short spawn per check mise launches, and its answer is
 * the version mise resolved the pin to ({@link miseVersion}), so the check
 * records what mise picked without running the tool.
 */
export function miseCanRun(
  mise: string,
  bin: string,
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): MiseAnswer {
  return askMise(mise, ['which', '--version', bin], cwd, { ...env, ...MISE_NO_INSTALL });
}

/** The last non-blank line of `text`, trimmed, or `undefined` when it has none. */
function lastLine(text: string): string | undefined {
  return text.split('\n').map((line) => line.trim()).findLast((line) => line !== '');
}

/**
 * A release as mise names one: a version starting with a digit, or one of
 * Odin's dated releases (`dev-2026-11a`), whose tags mise passes through as
 * they are.
 */
const RELEASE = /^(?:\d|dev-\d)/;

/**
 * The version `mise which --version` printed for the copy it would run: its
 * last line, kept only when it names a release ({@link RELEASE}), so a
 * `system` pin, a `ref:` build or a `path:` copy records none (checked
 * against mise 2026.10.4).
 */
export function miseVersion(answer: { stdout: string }): string | undefined {
  const last = lastLine(answer.stdout);
  return last !== undefined && RELEASE.test(last) ? last : undefined;
}

/**
 * The version `mise where` resolved a spec to: the name of the install
 * directory it printed last, which names the release a prefix such as `1.27`
 * resolved to (`…/installs/go/1.27.2`), or `undefined` when it printed none.
 */
export function miseWhereVersion(answer: { stdout: string }): string | undefined {
  const dir = lastLine(answer.stdout);
  return dir === undefined || basename(dir) === '' ? undefined : basename(dir);
}

/**
 * Whether mise answered yes, with what it printed, or the line of its error
 * that says why it didn't, and whether that's a config file mise hasn't
 * trusted, with the path mise names for it when it names one.
 */
export type MiseAnswer = { ok: true; stdout: string } | { ok: false; detail: string; untrusted: boolean; config?: string };

/**
 * The line mise gives a config file it won't read until someone runs `mise
 * trust` (`Config files in <path> are not trusted.`, checked against mise
 * 2026.10.4). Its first line, `error parsing config file`, names no cause.
 */
const UNTRUSTED_LINE = /\bnot trusted\b/;

/** The path a trust line names, as mise spells it (its real path). */
const UNTRUSTED_PATH = /^Config files in (.+) are not trusted\b/;

/**
 * Ask mise `args` from `cwd` with `env`, waiting at most
 * {@link MISE_WHICH_TIMEOUT_MS}: a zero exit is yes, with mise's stdout, and
 * otherwise the detail is mise's line for an untrusted config, else its first
 * error line, its `WARN` lines (an update notice, say) passed over.
 */
function askMise(mise: string, args: readonly string[], cwd: string, env: Readonly<Record<string, string | undefined>>): MiseAnswer {
  try {
    // NO_COLOR: mise colours its lines under `CI` or a forced colour, and a coloured one matches nothing below.
    const stdout = execFileSync(mise, args, { cwd, env: { ...env, NO_COLOR: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: MISE_WHICH_TIMEOUT_MS });
    return { ok: true, stdout };
  } catch (error) {
    const stderr = error instanceof Error && 'stderr' in error ? String(error.stderr) : '';
    const lines = stderr.split('\n').filter((l) => !l.startsWith('mise WARN'));
    const said = lines.map((l) => l.replace(/^mise ERROR\s*/, '').trim()).filter(Boolean);
    const trust = said.find((l) => UNTRUSTED_LINE.test(l));
    const config = trust === undefined ? undefined : UNTRUSTED_PATH.exec(trust)?.[1];
    return { ok: false, detail: trust ?? said[0] ?? `mise ${args.join(' ')} failed`, untrusted: trust !== undefined, ...(config !== undefined ? { config } : {}) };
  }
}

/**
 * The variable that names a `--pins` file, the way the flag does (the flag
 * wins). The CLI reads it and the gate strips it from the check it spawns.
 */
export const PINS_ENV = 'CHECKRIDE_PINS';

/**
 * mise's installs off, as for every check mise launches, and mise offline, so
 * a version prefix such as `1.24` resolves against the installed copies
 * rather than a remote list.
 */
const OVERRIDE_ENV: Readonly<Record<string, string>> = { ...MISE_NO_INSTALL, MISE_OFFLINE: '1' };

/**
 * The paths whose config files mise skips, every file beneath each one
 * included, as a colon-separated list (checked against mise 2026.10.4).
 */
const IGNORED_CONFIG_PATHS = 'MISE_IGNORED_CONFIG_PATHS';

/**
 * What an override pin asks mise with and runs its check under (D83):
 * installs off and offline, and the repo root added to the paths `env`
 * already has mise ignore, so mise reads no config file inside the repo.
 * `--pins` runs the consumer's toolbelt, so a repo config mise hasn't trusted
 * neither refuses the override nor gets trusted by it, and its `[env]` never
 * reaches the check.
 */
export function overrideEnv(repo: string, env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const held = env[IGNORED_CONFIG_PATHS];
  return { ...OVERRIDE_ENV, [IGNORED_CONFIG_PATHS]: held === undefined || held === '' ? repo : `${held}:${repo}` };
}

/** A TOML string literal, basic or literal, as its content, or `null` for anything else. */
function stringValue(value: string): string | null {
  const match = /^(["'])(.*)\1$/.exec(value);
  return match ? (match[2] ?? '') : null;
}

/** The version a `[tools]` value pins: a string, or an inline table's `version` string. */
function pinnedVersion(value: string): string | null {
  const plain = stringValue(value);
  if (plain !== null) return plain;
  if (!/^\{.*\}$/.test(value)) return null;
  const version = /(?:^\{|,)\s*version\s*=\s*("[^"]*"|'[^']*')/.exec(value)?.[1];
  return version === undefined ? null : stringValue(version);
}

/** One line of a `--pins` file read into `table` (the header it sits under), as the tool and version it pins, a problem, or nothing. */
function pinLine(table: string[], raw: string): { tool: string; version: string } | { problem: string } | null {
  const line = stripComment(raw.trim());
  if (line === '') return null;
  const header = headerPath(line);
  if (header !== null) {
    table.splice(0, table.length, ...header);
    const tool = toolOf(header);
    return tool === null ? null : { problem: `[tools.${tool}] is a table: pin it as ${tool} = "<version>" under [tools]` };
  }
  const eq = firstUnquoted(line, '=');
  const tool = eq <= 0 ? null : toolOf([...table, ...splitKey(line.slice(0, eq))]);
  if (tool === null) return null;
  const value = line.slice(eq + 1).trim();
  const version = pinnedVersion(value);
  if (version === null || version === '') {
    return { problem: `[tools] ${tool} must be a version string or an inline table with a version (got ${value})` };
  }
  return { tool, version };
}

/**
 * The tools a `--pins` file's text pins, by key, each with its version
 * (R13.3): a string, or an inline table's `version`. Anything else is the
 * reason the file can't be read, since a pin with no version can't say which
 * copy runs.
 */
export function miseToolVersions(text: string): ReadonlyMap<string, string> | { problem: string } {
  const table: string[] = [];
  const pins = new Map<string, string>();
  for (const raw of tomlLines(text)) {
    const read = pinLine(table, raw);
    if (read === null) continue;
    if ('problem' in read) return read;
    pins.set(read.tool, read.version);
  }
  return pins;
}

/**
 * The pins the `--pins` file at `path` declares, or throw the friendly
 * `invalid <path>: <reason>` error, a usage error, when it can't be read or
 * pins no tool at all.
 */
export function loadPinsFile(path: string): ReadonlyMap<string, string> {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new Error(`invalid ${path}: ${errorMessage(error)}`, { cause: error });
  }
  const pins = miseToolVersions(text);
  if ('problem' in pins) throw new Error(`invalid ${path}: ${pins.problem}`);
  // A file that pins nothing, a `[tool]` typo most often, would change nothing silently.
  if (pins.size === 0) throw new Error(`invalid ${path}: it pins no tool; a --pins file names each tool under [tools], as mise.toml does`);
  return pins;
}

/**
 * Whether mise has installed `spec` (`<id>@<version>`), asked through
 * `mise where` from `cwd` under {@link overrideEnv} for the repo at `repo`,
 * which prints the install's directory, named for the version a prefix
 * resolved to, or exits 1 for a version it hasn't installed and downloads
 * nothing, or why not when it hasn't.
 */
export function miseHasInstalled(
  mise: string,
  spec: string,
  at: { cwd: string; repo: string },
  env: Readonly<Record<string, string | undefined>>,
): MiseAnswer {
  return askMise(mise, ['where', spec], at.cwd, { ...env, ...overrideEnv(at.repo, env) });
}
