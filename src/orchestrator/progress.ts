/**
 * How a run shows its checks' progress on stderr. On an interactive terminal
 * it is a live board: a row for each check that is running, counting the
 * seconds it has run, and a last line with the run's progress. As a check
 * settles, its status line and what it found print above the board for good,
 * so the board only ever holds the checks running now, and fits any window.
 * The board times in seconds, its decimal points lined up, and a run of more
 * than one wave heads each wave's results with a light rule whose time counts
 * up in place and settles on the wave's whole time. Secondary text is faint where the run allows it. Anywhere else (a pipe, a file, CI, an agent's tool call, a `--json`
 * run, or a run asked for it with `--progress log`) it is the log every run
 * printed before: a `▸` line as a check starts, then its status line and what
 * it found as it settles.
 */

import { performance } from 'node:perf_hooks';

import type { Named } from '../suite.js';
import { cutAt } from './excerpt.js';
import type { Out } from './types.js';

/** The variable that picks how a run shows its progress, the way `--progress` does (the flag wins). */
export const PROGRESS_ENV = 'CHECKRIDE_PROGRESS';

/**
 * The progress modes a run takes: `auto`, a board where stderr takes one
 * ({@link takesBoard}), else the log; `log`, the log always. The CLI turns
 * `auto` into `log` where the environment says the terminal can't redraw.
 */
const PROGRESS_MODES = ['auto', 'log'] as const;

/** How a run shows its progress. */
export type ProgressMode = (typeof PROGRESS_MODES)[number];

/**
 * The mode `asked` names (`--progress`, else `CHECKRIDE_PROGRESS`), or `null`
 * when neither was given. Any value but an accepted one is a usage error
 * naming what named it and what it accepts.
 */
export function progressMode(asked: Named | null): ProgressMode | null {
  if (asked === null) return null;
  const mode = PROGRESS_MODES.find((m) => m === asked.value);
  if (mode === undefined) throw new Error(`invalid ${asked.from} '${asked.value}' (expected ${PROGRESS_MODES.join(' | ')})`);
  return mode;
}

/** A check's progress, by the name its status line prints. */
export type Progress = {
  /** The check started its tool. */
  started: (name: string) => void;
  /**
   * The check settled: its status line, what it found beneath it, and the
   * parts of the status line, from which a board draws its own (in seconds,
   * its secondary text faint). Without them a board prints `status` as given.
   */
  settled: (name: string, status: string, details: readonly string[], outcome?: Outcome) => void;
  /** The run's checks are done, or it stopped short: clear the board and name the checks it never reached. */
  close: () => void;
};

/**
 * A settled check's status line in parts: its mark, its duration in ms (`null`
 * for a check that skipped), what it is (or why it skipped), and its tag.
 */
export type Outcome = { mark: '✔' | '✘' | '○'; ms: number | null; text: string; tag: string };

/** How a live board draws: `faint`, whether secondary text may be drawn faint (`NO_COLOR` unset). */
export type BoardStyle = { faint: boolean };

/** A check as the board lists it: its name, what it is, and the wave it runs in (0 first), when the run waves. */
export type BoardRow = { name: string; description: string; wave?: number };

/** A stream that may be a terminal, as `process.stderr` is: whether it is one, and its size. */
type TerminalOut = Out & { isTTY?: boolean; columns?: number; rows?: number };

/** What a board keeps time by: the time now, in ms, and a repeating tick, which returns what stops it. */
export type Clock = { now: () => number; every: (ms: number, tick: () => void) => () => void };

/** The real clock. Its tick never holds the process open, so a run that ends without closing its board still exits. */
const REAL_CLOCK: Clock = {
  now: () => performance.now(),
  every: (ms, tick) => {
    const timer = setInterval(tick, ms);
    timer.unref();
    return () => { clearInterval(timer); };
  },
};

/** How often a running check's row counts on. */
const TICK_MS = 1000;

/** Progress that prints nothing: a `--json` run's. */
export const SILENT_PROGRESS: Progress = { started: () => {}, settled: () => {}, close: () => {} };

/** Lines a live board leaves free in the window, so its top row is always still on screen to redraw. */
const BOARD_MARGIN = 2;

/**
 * The mode a run whose environment is `env` shows its progress in, `asked`
 * being the one `--progress` or `CHECKRIDE_PROGRESS` named, or `null`: `log`
 * when asked, and also where `env` says the terminal can't redraw (CI, or
 * `TERM=dumb`), else `auto`.
 */
export function progressIn(asked: ProgressMode | null, env: Readonly<Record<string, string | undefined>>): ProgressMode {
  if (asked === 'log' || (env['CI'] ?? '') !== '' || env['TERM'] === 'dumb') return 'log';
  return 'auto';
}

/**
 * Whether `out` takes a live board: a terminal (`isTTY`) whose height is
 * known and leaves room for at least one row. The board never grows past the
 * window ({@link boardProgress}), so how many checks a run has doesn't matter.
 */
export function takesBoard(out: TerminalOut): boolean {
  return out.isTTY === true && (out.rows ?? 0) > BOARD_MARGIN;
}

/** The progress a run prints on `out`: a live board under `auto` where `out` takes one ({@link takesBoard}), else the log. */
export function progressOn(out: TerminalOut, mode: ProgressMode, rows: readonly BoardRow[], width: number, style: BoardStyle = { faint: false }): Progress {
  return mode === 'auto' && takesBoard(out) ? boardProgress(out, rows, width, REAL_CLOCK, style) : logProgress(out, rows);
}

/** The log: each line as it happens, in the order checks start and settle. */
export function logProgress(out: Out, rows: readonly BoardRow[]): Progress {
  const descriptions = new Map(rows.map((r) => [r.name, r.description]));
  return {
    started: (name) => { out.write(`  ▸ ${name}  ${descriptions.get(name) ?? ''}\n`); },
    settled: (_name, status, details) => { out.write([status, ...details].map((line) => `${line}\n`).join('')); },
    close: () => {},
  };
}

/** `text` drawn faint (SGR 2, closed by 22) when `faint`, else as it is. */
function faintIf(faint: boolean, text: string): string {
  return faint && text !== '' ? `\u001b[2m${text}\u001b[22m` : text;
}

/** A duration in seconds to two places, `1.42s`, so a column of them lines up on the decimal point. */
function boardSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(2)}s`;
}

/**
 * A running check's time, to one place and a space, `3.0s `, so its decimal
 * point lines up with {@link boardSeconds} above it while it counts.
 */
function runningSeconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s `;
}

/** A board row before its check settles, its columns aligned with the status line it becomes. */
function pendingRow(mark: string, row: BoardRow, width: number, state: string): string {
  return `  ${mark} ${row.name.padEnd(width)} ${state.padStart(8)}  ${row.description}`;
}

/** `line` cut to fit a terminal `columns` wide, so it never wraps and moves the rows beneath it. */
export function fitted(line: string, columns: number): string {
  return cutAt(line, Math.max(1, columns - 1));
}

/**
 * A line already cut to the window, its first `keep` characters as they are
 * and the rest faint: a row's mark and name stand out, its time and what it is
 * recede. Cutting first means an escape sequence never counts toward the width.
 */
function faintTail(line: string, keep: number, faint: boolean): string {
  return `${line.slice(0, keep)}${faintIf(faint, line.slice(keep))}`;
}

/** The status line a board prints for a settled check: its time in seconds, its time and what it is faint. */
export function boardStatus(name: string, outcome: Outcome, width: number, style: BoardStyle): string {
  const time = outcome.ms === null ? 'skip' : boardSeconds(outcome.ms);
  const tag = outcome.tag === '' ? '' : `  ${outcome.tag}`;
  return `  ${outcome.mark} ${name.padEnd(width)} ${faintIf(style.faint, `${time.padStart(8)}  ${outcome.text}`)}${tag}`;
}

/**
 * `lines` cut to `room` lines at most: the first `room - 1` and a line
 * counting the rest, so a board never grows past the window.
 */
function withinRoom(lines: readonly string[], room: number): string[] {
  if (lines.length <= room) return [...lines];
  const kept = lines.slice(0, room - 1);
  return [...kept, `  … ${lines.length - kept.length} more`];
}

/**
 * The light rule that heads a wave's results, `── wave N ───── 1.42s`: the
 * wave's time so far, from its first start, set in the column the status
 * lines' times end in, so it lines up with the times beneath it. The board
 * rewrites it as the wave runs and leaves it at the wave's whole time.
 */
export function waveRule(wave: number, ms: number, width: number, style: BoardStyle = { faint: false }): string {
  const label = `── wave ${wave + 1} `;
  const time = ` ${boardSeconds(ms)}`;
  // A status line is `<mark> <name> <time>`: 1 + 1 + width + 1 + 8 columns after its indent.
  const fill = '─'.repeat(Math.max(2, width + 11 - label.length - time.length));
  return `  ${faintIf(style.faint, `${label}${fill}${time}`)}`;
}

/** The rows `line` takes on a terminal `columns` wide, once it wraps; its escape sequences take none. */
function screenRows(line: string, columns: number): number {
  // oxlint-disable-next-line no-control-regex -- matching the SGR sequences the board itself writes, to measure the text without them.
  const visible = line.replaceAll(/\u001b\[[0-9;]*m/gu, '');
  return Math.max(1, Math.ceil(visible.length / Math.max(1, columns)));
}

/** How many waves `rows` run in: one more than the highest wave a row names, and 0 when none names one. */
function waveCount(rows: readonly BoardRow[]): number {
  return rows.reduce((n, r) => Math.max(n, (r.wave ?? -1) + 1), 0);
}

/** Time since a run began, `38s`, or `1m 05s` from a minute on. */
function elapsed(ms: number): string {
  const total = Math.floor(ms / 1000);
  return total < 60 ? `${total}s` : `${Math.floor(total / 60)}m ${String(total % 60).padStart(2, '0')}s`;
}

/**
 * The board's last line: in a run of more than one wave, a bar of one segment
 * per wave, filled as each wave finishes, and the wave running now; then how
 * many checks are done of the run's, and how long the run has taken. It names
 * only what the screen doesn't already show, and guesses at no time left.
 */
export function progressLine(progress: { waves: number; finishedWaves: number; done: number; total: number; ms: number }): string {
  const { waves, finishedWaves, done, total, ms } = progress;
  const bar = waves < 2 ? [] : [`${'▰'.repeat(finishedWaves)}${'▱'.repeat(waves - finishedWaves)} `];
  const wave = waves < 2 || finishedWaves >= waves ? [] : [`wave ${finishedWaves + 1}`];
  return `  ${bar.join('')}${[...wave, `${done}/${total}`, elapsed(ms)].join(' · ')}`;
}

/**
 * The board's last line, `last`, with a blank line above it so it stands apart
 * from the rows and the output above them, in a board `room` lines tall at
 * most. A window too short for both keeps the line and drops the blank, and
 * one with room for a single row keeps that row instead.
 */
function footerLines(last: string, room: number): string[] {
  if (room < 2) return [];
  return room >= 3 ? ['', last] : [last];
}

/**
 * The wave whose rule the board printed last: which wave, when its first check
 * began, when its last settled (`null` while it runs), how many of its checks
 * have settled of how many, the screen rows printed beneath its rule since,
 * and whether the board may still rewrite it, which it can only while the
 * rule is on screen.
 */
type WaveHead = { wave: number; since: number; until: number | null; settled: number; size: number; below: number; live: boolean };

/**
 * The live board: the checks running now, then the run's progress. Every
 * write moves up over the board it drew last, rewrites the running wave's rule
 * above it with the wave's time so far, clears to the end of the screen,
 * prints what settled since, and draws the board again, so the cursor always
 * rests at the start of the line beneath it and anything printed after it, or
 * a Ctrl-C mid-run, lands below. Rows are cut to the window's width so none
 * wraps, and the board to its height, so its top row is always on screen to
 * move back up to. A rule that has scrolled off screen keeps the time it last
 * showed. Each tick of `clock` redraws the board and the rule with the time
 * each running check, the wave and the run have taken.
 */
export function boardProgress(out: TerminalOut, rows: readonly BoardRow[], width: number, clock: Clock = REAL_CLOCK, style: BoardStyle = { faint: false }): Progress {
  const byName = new Map(rows.map((r) => [r.name, r]));
  // Kept in the order the checks started, so a row never jumps as others start and settle.
  const running = new Map<string, number>();
  const settled = new Set<string>();
  const waves = waveCount(rows);
  const began = clock.now();
  let head: WaveHead | null = null;
  let finishedWaves = 0;
  let drawn = 0;
  let closed = false;
  const columns = (): number => out.columns ?? 80;
  const board = (): string[] => {
    // A closed board draws nothing, so closing it clears it and leaves no line behind.
    if (closed) return [];
    const lines = [...running].map(([name, since]) => {
      const row = byName.get(name) ?? { name, description: '' };
      return faintTail(fitted(pendingRow('▸', row, width, runningSeconds(clock.now() - since)), columns()), width + 5, style.faint);
    });
    const room = Math.max(1, (out.rows ?? 0) - BOARD_MARGIN);
    const last = progressLine({ waves, finishedWaves, done: settled.size, total: rows.length, ms: clock.now() - began });
    const tail = footerLines(faintIf(style.faint, fitted(last, columns())), room);
    return [...withinRoom(lines, Math.max(1, room - tail.length)), ...tail];
  };
  /** The running wave's rule redrawn in place, from the top of the board, when it is still on screen; else nothing. */
  const rewriteHead = (): string => {
    // A rule not yet printed (it is in this very write) has nothing to rewrite.
    if (head === null || !head.live || head.below < 0) return '';
    const up = head.below + 1;
    // The cursor sits at the board's top; the screen holds `rows - 1` rows above the line it ends on.
    if (up + drawn > (out.rows ?? 0) - 1) {
      head.live = false;
      return '';
    }
    const rule = waveRule(head.wave, (head.until ?? clock.now()) - head.since, width, style);
    // A finished wave's rule is final once written.
    if (head.until !== null) head.live = false;
    return `\u001b[${up}A\r\u001b[2K${rule}\u001b[${up}B\r`;
  };
  const paint = (above: readonly string[]): void => {
    const lines = board();
    const back = drawn > 0 ? `\u001b[${drawn}A\r` : '\r';
    out.write(`${back}${rewriteHead()}\u001b[J${[...above, ...lines].map((line) => `${line}\n`).join('')}`);
    drawn = lines.length;
    if (head !== null) head.below += above.reduce((n, line) => n + screenRows(line, columns()), 0);
  };
  /**
   * The rule for `name`'s wave when `name` is the first of it to start or
   * settle, else nothing. The new rule is the one the board keeps rewriting.
   */
  const opening = (name: string): string[] => {
    const wave = byName.get(name)?.wave;
    if (waves < 2 || wave === undefined || (head !== null && wave <= head.wave)) return [];
    const now = clock.now();
    // `below` starts at -1: the rule is itself the first line printed above the board.
    head = { wave, since: now, until: null, settled: 0, size: rows.filter((r) => r.wave === wave).length, below: -1, live: true };
    return [waveRule(wave, 0, width, style)];
  };
  /** Count `name` settled in the running wave, and stop that wave's clock when it was the last. */
  const tally = (name: string): void => {
    if (head === null || byName.get(name)?.wave !== head.wave) return;
    head.settled += 1;
    if (head.settled < head.size) return;
    head.until = clock.now();
    finishedWaves += 1;
  };
  paint([]);
  const stop = clock.every(TICK_MS, () => { paint([]); });
  return {
    started: (name) => {
      if (closed || !byName.has(name)) return;
      const above = opening(name);
      running.set(name, clock.now());
      paint(above);
    },
    settled: (name, status, details, outcome) => {
      if (closed || !byName.has(name)) return;
      const above = opening(name);
      running.delete(name);
      settled.add(name);
      tally(name);
      paint([...above, outcome === undefined ? status : boardStatus(name, outcome, width, style), ...details]);
    },
    close: () => {
      if (closed) return;
      closed = true;
      stop();
      // A check the run never reached, as `--bail` leaves them, gets a line that says so.
      const notRun = rows.filter((r) => !settled.has(r.name)).map((r) => pendingRow('○', r, width, 'not run'));
      running.clear();
      rows.forEach((r) => settled.add(r.name));
      paint(notRun);
    },
  };
}
