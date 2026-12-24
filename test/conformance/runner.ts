/**
 * The conformance suite's one way to reach checkride: the path to an
 * executable. A case makes up a project in a temp directory, starts the
 * executable in it, and reads what anybody could read: the exit code, the two
 * streams, and the files the run left. Nothing in this directory imports from
 * `src/`, so the suite holds for any executable that keeps docs/contract.md.
 *
 * The executable is `dist/cli.js`, as `pnpm build` left it, run by the Node
 * that runs the tests. `CHECKRIDE_BIN` names another in its place: the
 * standalone binary, an installed copy, or one of the broken ones
 * `test/e2e/conformance-canary.e2e.test.ts` proves the suite catches.
 *
 * No case measures time. One that needs two things to happen together makes
 * each wait for the other's file, and one that needs a moment to come waits
 * for a file too, so a busy machine makes the suite slow and never red.
 */

import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, onTestFinished } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** One entry of a made-up config, and any other object in it. */
type Fields = Record<string, unknown>;

/** A check's entry in `summary.json`, as docs/contract.md describes it. */
type Entry = {
  name: string;
  adapter: string | null;
  description: string;
  ok: boolean;
  exit_code: number | null;
  duration_ms: number;
  output_file: string | null;
  skipped?: boolean;
  reason?: string;
  origin?: string;
  argv?: string[];
  baselined?: number;
  new_count?: number;
  new?: string[];
};

/** A run's `summary.json`, as docs/contract.md describes it. */
type Summary = {
  schema_version: number;
  timestamp: string;
  ok: boolean;
  checks_run: number;
  total_duration_ms: number;
  suite?: string;
  run: Fields;
  git?: { head: string; dirty: boolean };
  checks: Entry[];
  digest?: string;
};

/** What a finished run leaves whoever started it: an exit code, or the signal that ended it, and its two streams. */
type Finished = { code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string };

/** What a case starts the executable with, beyond its arguments: variables, and what it reads on stdin. */
type Given = { env?: Record<string, string>; stdin?: string };

/** The command that starts the executable under test. */
export function executable(): string[] {
  const named = process.env['CHECKRIDE_BIN'] ?? '';
  const file = named === '' ? join(ROOT, 'dist', 'cli.js') : resolve(named);
  if (!existsSync(file)) throw new Error(`no executable at ${file}: run \`pnpm build\`, or name one with CHECKRIDE_BIN`);
  return file.endsWith('.js') ? [process.execPath, file] : [file];
}

/** A check that is one line of shell. */
export function sh(script: string, more: Fields = {}): Fields {
  return { command: 'sh', args: ['-c', script], ...more };
}

/** Shell that waits for the file `name` in the project, and gives up after a minute, so nothing outlives its case for long. */
export function until(name: string): string {
  return `n=0; until [ -e ${name} ]; do n=$((n+1)); [ $n -gt 1200 ] && exit 9; sleep 0.05; done`;
}

/** A config of these checks and no other: `links`, which runs in every repo, is off unless a case turns it on. */
export function checks(entries: Fields, more: Fields = {}): Fields {
  return { checks: { links: false, ...entries }, ...more };
}

/** Write a file of a project, and the folders it sits in. */
export async function write(dir: string, path: string, text: string): Promise<void> {
  const file = join(dir, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, text);
}

/** The text of a file a run left, or of any other in the project. */
export function read(dir: string, path: string): Promise<string> {
  return readFile(resolve(dir, path), 'utf8');
}

/** Every file and folder in the project, the ones under `.check/` included, by path. */
export async function listing(dir: string): Promise<string[]> {
  return (await readdir(dir, { recursive: true })).toSorted();
}

/** Make up a project with this config, or with none, and these files. Its directory goes when the case ends. */
export async function project(config: Fields | null, files: Record<string, string> = {}): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'checkride-conformance-')));
  onTestFinished(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const own: Record<string, string> = config === null ? {} : { 'checkride.config.json': JSON.stringify(config) };
  await Promise.all(Object.entries({ 'package.json': '{ "name": "made-up" }', ...own, ...files }).map(([path, text]) => write(dir, path, text)));
  return dir;
}

/**
 * The environment of somebody who has set nothing: the programs on `PATH`, the
 * running Node ahead of any other, and the project for a home. No variable of
 * the shell, the agent or the CI job that started the tests gets through.
 */
function bare(dir: string): Record<string, string> {
  return { PATH: `${dirname(process.execPath)}${delimiter}${process.env['PATH'] ?? ''}`, HOME: dir, TMPDIR: tmpdir() };
}

/** Start the executable in `dir`, for a case with something to do while it runs. */
export function start(dir: string, args: readonly string[] = [], { env = {}, stdin = '' }: Given = {}): { child: ChildProcessWithoutNullStreams; finished: Promise<Finished> } {
  const [command = '', ...before] = executable();
  const child = spawn(command, [...before, ...args], { cwd: dir, env: { ...bare(dir), ...env } });
  // A run cut short by a case that failed takes its checks along, as it does for any SIGTERM.
  onTestFinished(() => { child.kill('SIGTERM'); });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer) => { out.push(chunk); });
  child.stderr.on('data', (chunk: Buffer) => { err.push(chunk); });
  // A command that reads no stdin may be gone before the text arrives.
  child.stdin.on('error', () => {});
  child.stdin.end(stdin);
  const finished = new Promise<Finished>((done, fail) => {
    child.on('error', fail);
    child.on('close', (code, signal) => { done({ code, signal, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() }); });
  });
  return { child, finished };
}

/** Run the executable in `dir` to its end. */
export function run(dir: string, args: readonly string[] = [], given: Given = {}): Promise<Finished> {
  return start(dir, args, given).finished;
}

/** The summary a run left, in `.check/` unless it wrote elsewhere. */
export async function summaryOf(dir: string, out: string = '.check'): Promise<Summary> {
  const summary: Summary = JSON.parse(await read(dir, join(out, 'summary.json')));
  return summary;
}

/** The one entry of the check `name` in a summary. */
export function entryOf(summary: Summary, name: string): Entry {
  const [entry, ...more] = summary.checks.filter((check) => check.name === name);
  if (entry === undefined || more.length > 0) throw new Error(`the summary has ${entry === undefined ? 'no' : more.length + 1} entry for ${name}: ${JSON.stringify(summary)}`);
  return entry;
}

/** The names of the checks that ran, in the summary's order. */
export function ranIn(summary: Summary): string[] {
  return summary.checks.filter((check) => check.skipped !== true).map((check) => check.name);
}

/** Wait until `path` is there, however long a busy machine takes. */
export async function appears(path: string): Promise<void> {
  await expect.poll(() => existsSync(path), { timeout: 45_000, interval: 20, message: `${path} never appeared` }).toBe(true);
}

/** Run git in `dir` as somebody made up, and return what it printed. */
function git(dir: string, ...args: string[]): string {
  const who = ['-c', 'user.name=Conformance', '-c', 'user.email=conformance@example.com', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main'];
  return execFileSync('git', [...who, ...args], { cwd: dir, env: bare(dir), encoding: 'utf8' }).trim();
}

/** Make the project a git repository whose one commit holds everything in it, and return that commit's sha. */
export function commitAll(dir: string): string {
  git(dir, 'init', '--quiet');
  git(dir, 'add', '--all');
  git(dir, 'commit', '--quiet', '--message', 'start');
  return git(dir, 'rev-parse', 'HEAD');
}
