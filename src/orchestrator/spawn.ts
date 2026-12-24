/**
 * Process lifecycle for one check: the default runner, the built-in dispatch,
 * the pre-flights that refuse to spawn at all, the spawn itself with its
 * timeout and UTF-8 capture, and the registry of live process groups the CLI
 * reaps on a fatal signal. The interrupt latch lives here too, beside the two
 * functions that read it and the two that set it.
 */

import { spawn } from 'node:child_process';
import type { Dirent } from 'node:fs';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { cpus } from 'node:os';
import { join, resolve as resolvePath } from 'node:path';
import type { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

import type { Adapter } from '../adapters.js';
import { SCHEMA_SLOT } from '../adapters.js';
import { CHECK_DIR } from '../artifacts/index.js';
import type { Root } from '../contain.js';
import { locatedSync, repoRoot } from '../contain.js';
import type { ResolvedCheck } from '../config.js';
import { DEFAULT_BASE } from '../git.js';
import type { LaunchContext, Spawn } from '../launch/index.js';
import { commandBin, launchCheck, launchOnToolchain, packToolchain } from '../launch/index.js';
import type { CheckOutcome, SpawnedOutcome } from '../links.js';
import { checkLinks } from '../links.js';
import { checkPack } from '../pack.js';
import { KILL_GRACE_SECONDS, killGroupEscalating, killLiveGroups, timerDelay, trackGroup } from '../proc.js';
import { probeSchemaLibraries, runSchemaCheck, schemaLibrarySource, staticLibrariesSkip } from '../schema/index.js';
import { checkSecurity } from '../security.js';
import { checkSmoke } from '../smoke.js';
import { checkSnippets } from '../snippets.js';
import { checkUnclaimed } from '../targets/index.js';
import type { CheckRunner, RunnerOutcome } from './types.js';

/** The placeholder in `changedArgs` that expands to the base ref a `--changed` run measures from. */
const BASE_PLACEHOLDER = '{base}';

/** The placeholder in any arg that expands to the check's own artifact directory. */
const OUT_PLACEHOLDER = '{out}';

/**
 * The args a check runs with: its `args`, plus its `changedArgs` under
 * `--changed`, with `{base}` in each expanded to `base`, the ref the run
 * measures changes from, and `{out}` in all of them to `out`, the output
 * directory. `base` is `null` off `--changed`. `out` defaults to the relative
 * `CHECK_DIR`, so vitest's `--outputFile={out}/test.json` spawns the argv 0.13
 * did; a run given `--out` passes the absolute directory instead.
 */
export function runtimeArgs(adapter: Adapter, base: string | null, out: string = CHECK_DIR): string[] {
  const changed = base === null || !adapter.changedArgs ? [] : adapter.changedArgs.map((arg) => arg.replaceAll(BASE_PLACEHOLDER, base));
  return [...adapter.args, ...changed].map((arg) => arg.replaceAll(OUT_PLACEHOLDER, out));
}

/**
 * The base a runner's `{base}` expands to: the run's resolved base under
 * `--changed`, or `null` off it. A context built without one, by a caller that
 * never resolved a base, measures from the default the way 0.13 did.
 */
function changedRef(ctx: { changed: boolean; base?: string }): string | null {
  if (!ctx.changed) return null;
  return ctx.base ?? DEFAULT_BASE;
}

/**
 * Default per-check timeout (seconds) when neither the check nor the config
 * sets one. A definition-of-done gate that can hang forever fails its one job
 * on the worst day, so the cap is on by default — generous enough for any
 * legitimate single slot. Override per check or globally via `timeout`; `0`
 * disables the cap.
 */
export const DEFAULT_TIMEOUT_SECONDS = 600;

/**
 * Default pool width for a wave (equal-`order` group): `min(4, max(1, cores −
 * reserve))`. Heavy checks (test, mutation, build) parallelize internally, so
 * oversubscribing every core is worse than a conservative cap; one reserved
 * core keeps the machine responsive — for the human at it. A hosted CI runner
 * has no such human, and a standard GitHub-hosted runner reports 2 CPUs, so
 * reserving one there collapsed the pool to 1 and wave scheduling silently
 * degenerated to fully sequential — on exactly the machine class the docs say
 * to gate on. Every CI provider sets `CI`, so no core is reserved there.
 * Override with `--concurrency`; `--bail` stays fail-fast sequential.
 */
export function defaultConcurrency(env: NodeJS.ProcessEnv = process.env, cores: number = cpus().length): number {
  const reserve = env['CI'] ? 0 : 1;
  return Math.min(4, Math.max(1, cores - reserve));
}

/**
 * How long a check's output streams may stay open after the check itself has
 * exited. A tool can leave a process behind that holds them, a build daemon
 * in a session of its own, say, which no group signal reaches; without a
 * limit the check would wait on it and then be recorded as timed out, though
 * it exited cleanly long before.
 */
const DRAIN_GRACE_MS = 2000;

/**
 * The most output one check may write, both streams together, in UTF-16 code
 * units. A string holds about four times this, and a stream's bytes, kept as a
 * string too, are at most three to a unit, so a runaway tool is stopped and its
 * slot failed well before the capture itself throws.
 */
export const OUTPUT_CAP_CHARS = 128 * 1024 * 1024;

/**
 * One-way interrupt latch. Between `killLiveChecks` reaping the registry and
 * the CLI re-raising the fatal signal, the still-running `runChecks` loop gets
 * control back (the killed check's outcome resolves) and would spawn the next
 * check — a fresh detached process group that outlives the dying CLI as
 * exactly the orphan the cleanup exists to prevent. Once latched, `spawnCheck`
 * starts nothing new.
 */
let interrupted = false;

/**
 * Reap every in-flight check before the process dies: SIGTERM each live
 * process group (grandchildren included — see `killGroup`), escalate to
 * SIGKILL after `KILL_GRACE_SECONDS` for a group that won't die politely, and
 * resolve once every group has closed or been SIGKILLed. The CLI's
 * SIGINT/SIGTERM handlers await this and then re-raise — cleanup first, the
 * signal's default exit semantics after.
 */
export async function killLiveChecks(): Promise<void> {
  interrupted = true;
  await killLiveGroups();
}

/**
 * Clear the interrupt latch for a new run. `runChecks` calls this on entry: on
 * the CLI path it is a no-op — the process re-raises the signal and dies — but
 * `runChecks` is exported, and a long-lived programmatic consumer that took one
 * SIGINT would otherwise have every later run silently spawn nothing. A new
 * call necessarily follows the previous one's return, so there is no in-flight
 * run for this to un-latch.
 */
export function resetInterrupt(): void {
  interrupted = false;
}

/**
 * Spawn one check. A falsy or non-positive `timeoutSec` means no cap (the
 * default cap is applied by the runner, not here). When it fires, the check's
 * whole process group gets SIGTERM, then SIGKILL after a short grace (see
 * `killGroup` — `detached` + group signal so grandchildren die too), and a
 * failed outcome carries a `"timed out after Ns"` note so the slot is recorded
 * failed with its elapsed duration. A check that writes more than
 * {@link OUTPUT_CAP_CHARS} is stopped the same way, with a note saying so.
 * One that something else killed names the signal in its outcome.
 * The check is done when its process exits: its streams get a short grace to
 * close (`DRAIN_GRACE_MS`), so a process it left behind can't hold the run.
 * Output is captured with an explicit UTF-8 decoder so a multibyte character
 * split across two read chunks survives intact rather than decoding to U+FFFD
 * ({@link readStream}), and output that isn't UTF-8 keeps its own bytes beside
 * that text ({@link withBytes}).
 * Every spawn is tracked (`trackGroup`) until it settles, so a fatal signal
 * can reap the lot (`killLiveChecks`); after that interrupt, no new check
 * starts. `env` sets variables over the inherited environment, such as the
 * ones that keep mise from installing a tool.
 */
export function spawnCheck(
  command: string,
  args: string[],
  cwd: string,
  timeoutSec?: number,
  env: Readonly<Record<string, string>> = {},
  outputCap: number = OUTPUT_CAP_CHARS,
): Promise<SpawnedOutcome> {
  return new Promise((resolveOutcome) => {
    // Post-interrupt, the process is about to die by the re-raised signal —
    // starting another detached group here would orphan it (see `interrupted`).
    if (interrupted) {
      resolveOutcome({ ok: false, exit_code: -1, stdout: '', stderr: 'interrupted before start\n' });
      return;
    }
    const proc = spawn(command, args, {
      cwd,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1', ...env },
    });
    const untrack = trackGroup(proc.pid);
    let stdout = '';
    let stderr = '';
    const bytes = { stdout: '', stderr: '' };
    // Why the group was killed, when it was: the note the failed outcome carries.
    let killedFor: string | null = null;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | null = null;
    let drainTimer: ReturnType<typeof setTimeout> | null = null;
    const kill = (reason: string): void => {
      if (killedFor !== null) return;
      killedFor = reason;
      killTimer = killGroupEscalating(proc.pid);
    };
    const timer = timeoutSec && timeoutSec > 0
      ? setTimeout(() => { kill(`timed out after ${timeoutSec}s`); }, timerDelay(timeoutSec))
      : null;
    const settle = (outcome: SpawnedOutcome): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (drainTimer) clearTimeout(drainTimer);
      untrack();
      resolveOutcome(withBytes(outcome, bytes, stderr.length));
    };
    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (killedFor !== null) {
        settle({ ok: false, exit_code: -1, stdout, stderr: stderr ? `${stderr}\n${killedFor}` : `${killedFor}\n` });
        return;
      }
      settle({ ok: code === 0, exit_code: code ?? -1, stdout, stderr, ...(signal !== null ? { signal } : {}) });
    };
    const overCap = (): void => {
      if (stdout.length + stderr.length > outputCap) kill(`output exceeded ${capLabel(outputCap)}; the check was stopped`);
    };
    // Past the cap nothing more is kept: the group is already being killed, and
    // the slot fails either way.
    readStream(proc.stdout, (text, own) => {
      if (killedFor === null) {
        stdout += text;
        bytes.stdout += own;
      }
      overCap();
    });
    readStream(proc.stderr, (text, own) => {
      if (killedFor === null) {
        stderr += text;
        bytes.stderr += own;
      }
      overCap();
    });
    proc.on('error', (err) => {
      settle({ ok: false, exit_code: -1, stdout: '', stderr: `Failed to spawn: ${err.message}` });
    });
    // The check itself is done. Its timeout no longer applies, and what is left
    // is reading the output it wrote. `close` normally follows at once; when
    // something the check left behind holds the streams, the grace ends the
    // wait. A group already being killed keeps its SIGKILL, since a child that
    // ignored SIGTERM is still in it, and gets that grace on top.
    proc.on('exit', (code, signal) => {
      if (timer) clearTimeout(timer);
      const wait = killedFor === null ? DRAIN_GRACE_MS : KILL_GRACE_SECONDS * 1000 + DRAIN_GRACE_MS;
      drainTimer = setTimeout(() => {
        proc.stdout.destroy();
        proc.stderr.destroy();
        finish(code, signal);
      }, wait);
    });
    proc.on('close', (code, signal) => { finish(code, signal); });
  });
}

/**
 * Hand `take` each piece of `stream` as it's read: its text, and the bytes it
 * came in, one Latin-1 character to a byte. The decoder holds a character split
 * across two reads until the rest of it arrives, so `+=` never joins two halves
 * that were decoded apart. When the stream ends inside a character, its text
 * ends in U+FFFD. When the stream is cut off there instead, its text ends
 * before that character.
 */
function readStream(stream: Readable, take: (text: string, own: string) => void): void {
  const decoder = new StringDecoder('utf8');
  stream.on('data', (chunk: Buffer) => { take(decoder.write(chunk), chunk.toString('latin1')); });
  stream.on('end', () => { take(decoder.end(), ''); });
}

/**
 * `outcome` with the `bytes` its streams came in ({@link readStream}) when its
 * text doesn't give them back, which is when it holds a U+FFFD. The tool wrote
 * the first `written` characters of its stderr. What follows is the note of a
 * check that checkride stopped, and it follows the tool's bytes too.
 */
function withBytes(outcome: SpawnedOutcome, bytes: { stdout: string; stderr: string }, written: number): SpawnedOutcome {
  if (!outcome.stdout.includes('\uFFFD') && !outcome.stderr.includes('\uFFFD')) return outcome;
  const note = Buffer.from(outcome.stderr.slice(written));
  return { ...outcome, raw: { stdout: Buffer.from(bytes.stdout, 'latin1'), stderr: Buffer.concat([Buffer.from(bytes.stderr, 'latin1'), note]) } };
}

/** `chars` as the size a message names, in whole MiB once it reaches one. */
function capLabel(chars: number): string {
  const mib = 1024 * 1024;
  return chars >= mib ? `${Math.floor(chars / mib)} MB` : `${chars} characters`;
}

/**
 * Spawn a check's own tool, and record on its outcome the argv handed to
 * `spawn` and the pin source it resolved through, with the version a file read
 * found or the source resolved, so the summary can say exactly what ran and
 * which copy. A tool that
 * fails to start or times out keeps both, since that's what failed. After an
 * interrupt `spawnCheck` starts nothing, so nothing is recorded; `started`
 * reads the latch just before `spawnCheck` does, so the two agree. The
 * built-ins spawn through `spawnCheck` directly and record none: their
 * processes are checkride's own, and a built-in may start several or none.
 */
async function spawnTool(launch: Spawn, cwd: string, timeoutSec: number): Promise<RunnerOutcome> {
  const started = !interrupted;
  const outcome = await spawnCheck(launch.command, launch.args, cwd, timeoutSec, launch.env);
  if (!started) return outcome;
  return { ...outcome, argv: [launch.command, ...launch.args], ...pinFields(launch.pin) };
}

/**
 * What a spawn's pin records on its outcome: the source it resolved through,
 * the version it named, and the release of the toolchain it ran on, with
 * whether a pin chose that release.
 */
function pinFields(pin: Spawn['pin']): Pick<RunnerOutcome, 'pin_source' | 'tool_version' | 'toolchain_version' | 'toolchain_pinned'> {
  if (pin === undefined) return {};
  return {
    pin_source: pin.source,
    ...(pin.version !== undefined ? { tool_version: pin.version } : {}),
    ...(pin.toolchain !== undefined ? { toolchain_version: pin.toolchain.release, toolchain_pinned: pin.toolchain.pinned } : {}),
  };
}

/**
 * What the launcher reads to resolve a check's tool: where it runs, the repo
 * root a pin search stops at, its package manager and pin chain, whether an
 * unpinned tool fails, and the variables its pack sets.
 */
function launchContext(ctx: Parameters<CheckRunner>[1]): LaunchContext {
  return {
    cwd: ctx.cwd,
    pm: ctx.pm,
    ...(ctx.repo !== undefined ? { repo: ctx.repo } : {}),
    ...(ctx.pins !== undefined ? { pins: ctx.pins } : {}),
    ...(ctx.requirePins !== undefined ? { requirePins: ctx.requirePins } : {}),
    ...(ctx.packEnv !== undefined ? { packEnv: ctx.packEnv } : {}),
    ...(ctx.overrides !== undefined ? { overrides: ctx.overrides } : {}),
    ...(ctx.staticOnly === true ? { staticOnly: true } : {}),
  };
}

/**
 * What the launcher reads to resolve a check's own tool: {@link launchContext},
 * and the toolchain the check's pack runs every check on, whose release the
 * spawn records beside the tool's.
 */
function toolLaunchContext(resolved: ResolvedCheck, ctx: Parameters<CheckRunner>[1]): LaunchContext {
  const toolchain = packToolchain(resolved.pack);
  return toolchain === undefined ? launchContext(ctx) : { ...launchContext(ctx), toolchain };
}

/** What a built-in runs with: its adapter, the runner's context, and the spawn and timeout its subprocesses go through. */
type BuiltinCall = {
  adapter: Adapter;
  ctx: Parameters<CheckRunner>[1];
  base: { cwd: string; spawn: typeof spawnCheck; timeoutSec: number };
};

/**
 * `security` runs the adapter's own args, launched like any check's: its
 * `--audit-level` doubles as the threshold the evaluator enforces, since
 * pnpm's JSON-mode exit code ignores the level, and the variables the launch
 * sets ride along, as they do for a tool's spawn.
 */
function runSecurity({ adapter, ctx, base }: BuiltinCall): Promise<CheckOutcome> {
  const launch = launchCheck(adapter.slot, adapter.command, runtimeArgs(adapter, changedRef(ctx), ctx.out), launchContext(ctx));
  if ('refusal' in launch) return Promise.resolve(refusedOutcome(launch.refusal, ctx));
  return checkSecurity({ ...base, command: launch.command, args: launch.args, ...(launch.env !== undefined ? { env: launch.env } : {}) });
}

/**
 * `schema` runs its rules in-process, with the libraries the repo installed.
 * A library it needs and the repo lacks refuses it as a tool the project
 * never installed refuses its check, and a schema it can't use fails it with
 * the reason, whatever the run's mode.
 */
async function runSchema({ adapter, ctx }: BuiltinCall): Promise<CheckOutcome> {
  const options = adapter.options?.schema ?? { rules: [], configFile: '' };
  const repo = ctx.repo ?? ctx.cwd;
  const source = schemaLibrarySource(repo);
  // Decided before anything is loaded. A library that isn't there keeps the
  // skip that says what to install, as `doctor` reports it; one that is there
  // is the repo's code, and a static run doesn't load it.
  const staticSkip = ctx.staticOnly === true ? staticLibrariesSkip(source) : null;
  if (staticSkip !== null) {
    const { refusal } = probeSchemaLibraries(options.rules, { repo, pm: ctx.pm }, source);
    if (refusal !== null) return refusedOutcome(refusal, ctx);
    return { ok: true, exit_code: 0, stdout: '', stderr: '', skip: staticSkip };
  }
  const run = await runSchemaCheck(options, { repo, pm: ctx.pm, source });
  if ('install' in run) return refusedOutcome(run.install, ctx);
  if ('refusal' in run) return failedWith(run.refusal);
  return run.outcome;
}

/**
 * Every built-in that spawns or reads in-process, by its `builtin` id, apart
 * from `links`, which the runner calls first. The snippets pair shares one
 * execution path, differing only in mode, and `unclaimed` checks against the
 * targets its options carry, leaving out what it writes under `{out}`.
 */
const BUILTINS: ReadonlyMap<string, (call: BuiltinCall) => Promise<CheckOutcome>> = new Map([
  ['pack', ({ ctx, base }) => checkPack({ ...base, pm: ctx.pm })],
  ['smoke', ({ ctx, base }) => checkSmoke({ ...base, scratch: ctx.scratch })],
  ['security', runSecurity],
  [SCHEMA_SLOT, runSchema],
  ['snippets', ({ ctx, base }) => checkSnippets({ ...base, scratch: ctx.scratch, mode: 'src', pm: ctx.pm })],
  ['snippets-dist', ({ ctx, base }) => checkSnippets({ ...base, scratch: ctx.scratch, mode: 'dist', pm: ctx.pm })],
  [
    'unclaimed',
    ({ adapter, ctx }) => checkUnclaimed(ctx.cwd, { targets: [], ...adapter.options?.unclaimed, ...(ctx.out !== undefined ? { out: ctx.out } : {}) }),
  ],
]);

/**
 * Dispatch a built-in check, or `null` when the adapter spawns a real tool.
 * Every built-in that runs a subprocess goes through `spawnCheck`, so its
 * child is tracked as in flight and inherits the timeout + reaping like any
 * other check.
 */
function runBuiltin(adapter: Adapter, ctx: Parameters<CheckRunner>[1], timeout: number): Promise<CheckOutcome> | null {
  const run = adapter.builtin === undefined ? undefined : BUILTINS.get(adapter.builtin);
  return run === undefined ? null : run({ adapter, ctx, base: { cwd: ctx.cwd, spawn: spawnCheck, timeoutSec: timeout } });
}

/** A refusal's first line, its `checkride: ` prefix and closing period dropped, as a skip reason quotes it. */
export function refusalDetail(refusal: string): string {
  const first = refusal.split('\n').find((line) => line.trim() !== '') ?? refusal;
  return first.replace(/^checkride:\s*/, '').replace(/\.$/, '');
}

/**
 * The outcome of a check that failed before its tool ran, or with no tool to
 * run: the whole message on stderr, its first line as `refusal`, and exit 1,
 * for the reason {@link refusedOutcome} gives.
 */
function failedWith(stderr: string): CheckOutcome {
  return { ok: false, exit_code: 1, stdout: '', stderr, refusal: refusalDetail(stderr) };
}

/**
 * The reason `--static-only` skips a check with when the launcher refuses its
 * tool, which `doctor --static-only` gives the same check: the tool needs an
 * install, in the refusal's own words.
 */
export function installSkip(refusal: string): string {
  return `static-only: needs an install (${refusalDetail(refusal)})`;
}

/**
 * The outcome a check records when the launcher refuses to spawn it: the
 * launcher's message on stderr, its first line as `refusal`, and exit 1.
 *
 * Exit 1, not -1. Nothing spawned, so there is no real status to report — but
 * -1 is reserved for a spawn failure or timeout, which `triage` discounts as
 * "a harness problem, not a finding" (see `docs/plugin.md`). A refusal is the
 * opposite, an undeclared tool most often: the finding the run exists to
 * surface, and the one the reader has to act on. Reporting it as -1 would tell
 * them to ignore it.
 */
function refusedOutcome(refusal: string, ctx: Parameters<CheckRunner>[1]): CheckOutcome {
  // Under --static-only, a tool that needs an install is a skip, not a failure (R6.2).
  if (ctx.staticOnly === true) return { ok: true, exit_code: 0, stdout: '', stderr: '', skip: installSkip(refusal) };
  return failedWith(refusal);
}

/** How an exemplars path that leaves the repository is named, whether or not anything is where it leads. */
const OUTSIDE_REPO = 'resolves outside the repository';

/**
 * Whether one entry of the exemplars directory `real` is an exemplar: a file
 * that isn't a dotfile, or a link that resolves to a file inside the
 * repository. Nothing else is, and nothing else is a fault: a subdirectory, a
 * link to one, a link to nothing, a link that leaves the repository, which is
 * never followed (`../contain.ts`), and an entry that can't be read are each
 * passed over, as a subdirectory always was.
 */
function isExemplar(root: Root, real: string, entry: Dirent): boolean {
  if (entry.name.startsWith('.')) return false;
  if (entry.isFile()) return true;
  if (!entry.isSymbolicLink()) return false;
  const where = locatedSync(root, join(real, entry.name));
  if (typeof where === 'string') return false;
  try {
    return statSync(where.inside).isFile();
  } catch {
    return false;
  }
}

/** What stopped the exemplars directory itself being listed: that it is a file, or the error's own code. */
function unlisted(error: unknown): string {
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : null;
  // A file sitting at the path is named for what it is — "does not exist"
  // would send the reader hunting a typo that isn't there.
  if (code === 'ENOTDIR') return 'is a file, not a directory';
  return `can't be read (${code ?? (error instanceof Error ? error.message : String(error))})`;
}

/**
 * What is wrong with the exemplars path `dir`, read from `cwd` in the
 * repository `repo`, or `null` for a directory inside the repository that
 * holds an exemplar. The directory is listed only once its real path is known
 * to be inside the repository, and that is learned without touching anything
 * outside it (`../contain.ts`): a path that leaves, by a symlink at any
 * segment, says so and nothing of what is, or isn't, where it leads.
 */
function exemplarsFault(cwd: string, repo: string, dir: string): string | null {
  const root = repoRoot(repo);
  const where = locatedSync(root, join(cwd, dir));
  if (where === 'outside') return OUTSIDE_REPO;
  if (where === 'missing') return 'does not exist';
  let entries: Dirent[];
  try {
    entries = readdirSync(where.inside, { withFileTypes: true });
  } catch (error) {
    return unlisted(error);
  }
  return entries.some((entry) => isExemplar(root, where.inside, entry)) ? null : 'has no files in it';
}

/** What the refusal tells the reader to do: keep the samples in the repo, for a path that leaves it, else write some. */
function exemplarsAdvice(fault: string): string[] {
  const lead = [
    'Exemplars are hand-written prose the agent contract points writing sessions at',
  ];
  if (fault !== OUTSIDE_REPO) {
    return [
      ...lead,
      'as the voice to imitate, so a config naming an empty directory aims that',
      'instruction at nothing. Write a few short samples of prose in your own voice',
      'there (or fix the `exemplars` path in checkride.config.json), then re-run.',
    ];
  }
  return [
    ...lead,
    'as the voice to imitate, and checkride reads nothing outside the repository.',
    'Keep the samples in a directory of the repo itself, not behind a link out of',
    'it (or fix the `exemplars` path in checkride.config.json), then re-run.',
  ];
}

/**
 * Fail the `prose` check when its configured `exemplars` directory is missing
 * or holds no files, rather than letting the tool pass while the anchor texts
 * rot away, and when the directory resolves outside the repository `repo`.
 *
 * The exemplars are the repo's hand-written voice reference: the AGENTS.md
 * stanza tells writing sessions to imitate them, so a config that names a
 * directory that no longer exists (renamed, deleted, never created) would leave
 * that instruction aimed at nothing while the check stayed green. Presence is
 * the whole assertion — checkride never scores prose against the exemplars;
 * that read belongs to a human. A path outside the repository is refused
 * untouched, since a config checked under `--static-only` is a stranger's and
 * a refusal that differed by what is there would tell them what is on the
 * machine. `null` means the check may spawn.
 */
export function missingExemplarsOutcome(adapter: Adapter, cwd: string, repo: string = cwd): CheckOutcome | null {
  const dir = adapter.options?.prose?.exemplars;
  if (dir === undefined) return null;
  const fault = exemplarsFault(cwd, repo, dir);
  if (fault === null) return null;
  const stderr = [
    `checkride: the \`prose\` slot names \`${dir}\` as its voice exemplars, and that path ${fault}.`,
    '',
    ...exemplarsAdvice(fault),
    '',
  ].join('\n');
  // Exit 1 for the same reason as refusedOutcome above: nothing spawned, but
  // this is the finding the run exists to surface, not a harness problem.
  return failedWith(stderr);
}

/**
 * Fail a check whose adapter reads a directory a setup step writes, such as
 * the `.terraform/` that `terraform init -backend=false` fills, where that
 * directory is missing, naming the step rather than spawning a tool that would
 * report every provider missing and point at a step that reaches the network.
 * The step is run with the CLI the check would, so it reads `tofu init` where
 * the repo runs OpenTofu. Checks never run it themselves (R6.4). `null` means
 * the check may spawn.
 */
function missingSetupOutcome(adapter: Adapter, ctx: Parameters<CheckRunner>[1]): CheckOutcome | null {
  const setup = adapter.setup;
  if (setup === undefined) return null;
  const moved = setup.variable === undefined ? undefined : process.env[setup.variable];
  const dir = moved !== undefined && moved !== '' ? moved : setup.dir;
  if (existsSync(resolvePath(ctx.cwd, dir))) return null;
  const step = [commandBin(adapter.command, launchContext(ctx)), ...setup.args].join(' ');
  return refusedOutcome(`checkride: ${adapter.name} reads ${dir}/, which \`${step}\` writes, and checks never run it: run \`${step}\` here first.\n`, ctx);
}

/**
 * The runner `runChecks` uses when none is injected: the `links` built-in
 * in-process, the other built-ins through `runBuiltin`, and everything else
 * spawned as the launcher resolves it through the check's pin chain, unless a
 * pre-flight refuses to spawn it at all: `missingExemplarsOutcome`, the
 * launcher's own refusal (a tool the project never installed, a pin whose
 * source can't run it, an unpinned tool under `requirePins`), or
 * `missingSetupOutcome`. Only the path past all three spawns the check's own
 * tool, so only it records `argv` and the pin, with the release of the
 * toolchain the check's pack runs it on.
 */
export const defaultRunner: CheckRunner = (resolved, ctx) => {
  const adapter = resolved.adapter;
  if (!adapter) return Promise.resolve({ ok: true, exit_code: 0, stdout: '', stderr: '' });
  if (adapter.builtin === 'links') return checkLinks(ctx.cwd, adapter.options?.links);
  const timeout = adapter.timeout ?? ctx.timeout ?? DEFAULT_TIMEOUT_SECONDS;
  const builtin = runBuiltin(adapter, ctx, timeout);
  if (builtin) return builtin;
  const missingExemplars = missingExemplarsOutcome(adapter, ctx.cwd, ctx.repo ?? ctx.cwd);
  if (missingExemplars) return Promise.resolve(missingExemplars);
  const launch = launchOnToolchain(resolved.slot, adapter.command, runtimeArgs(adapter, changedRef(ctx), ctx.out), toolLaunchContext(resolved, ctx));
  if ('refusal' in launch) return Promise.resolve(refusedOutcome(launch.refusal, ctx));
  const missingSetup = missingSetupOutcome(adapter, ctx);
  if (missingSetup) return Promise.resolve(missingSetup);
  return spawnTool(launch, ctx.cwd, timeout);
};
