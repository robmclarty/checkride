/**
 * How a run shows its checks' progress on stderr. On an interactive terminal
 * it is a live board: a row for each check that is running, counting the
 * seconds it has run, and a line counting the checks still waiting. As a check
 * settles, its status line and what it found print above the board for good,
 * so the board only ever holds the checks running now, and fits any window.
 * A run of more than one wave prints a `// wave N ////` line above each wave's
 * results, and the board's last line names the wave running and the checks in
 * the next. Anywhere else (a pipe, a file, CI, an agent's tool call, a `--json`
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
  /** The check settled: its status line, and what it found beneath it. */
  settled: (name: string, status: string, details: readonly string[]) => void;
  /** The run's checks are done, or it stopped short: clear the board and name the checks it never reached. */
  close: () => void;
};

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
export function progressOn(out: TerminalOut, mode: ProgressMode, rows: readonly BoardRow[], width: number): Progress {
  return mode === 'auto' && takesBoard(out) ? boardProgress(out, rows, width) : logProgress(out, rows);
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

/** A board row before its check settles, its columns aligned with the status line it becomes. */
function pendingRow(mark: string, row: BoardRow, width: number, state: string): string {
  return `  ${mark} ${row.name.padEnd(width)} ${state.padStart(8)}  ${row.description}`;
}

/** `line` cut to fit a terminal `columns` wide, so it never wraps and moves the rows beneath it. */
export function fitted(line: string, columns: number): string {
  return cutAt(line, Math.max(1, columns - 1));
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
 * The line above a wave's results, `// wave N ////…`, its slashes running on
 * to the column where a status line's duration ends, so the divide lines up
 * with the times beneath it.
 */
export function waveHeader(wave: number, width: number): string {
  const start = `// wave ${wave + 1} `;
  // A status line is `<mark> <name> <duration>`: 1 + 1 + width + 1 + 8 columns after its indent.
  return `  ${start}${'/'.repeat(Math.max(2, width + 11 - start.length))}`;
}

/** How many waves `rows` run in: one more than the highest wave a row names, and 0 when none names one. */
function waveCount(rows: readonly BoardRow[]): number {
  return rows.reduce((n, r) => Math.max(n, (r.wave ?? -1) + 1), 0);
}

/**
 * The board's last line: in a run of more than one wave, which wave runs now
 * (`headed`, 0-based, -1 before any) and the checks in the one after it, then
 * how many checks wait. A waved run keeps the line until the board closes, the
 * last wave included, where nothing waits; a run of one wave shows it only
 * while something waits, and `null` once nothing does.
 */
function footer(rows: readonly BoardRow[], waves: number, headed: number, waiting: number): string | null {
  const count = waiting > 0 ? [`${waiting} waiting`] : [];
  if (waves < 2) return count.length > 0 ? `  · ${count.join('')}` : null;
  const next = rows.filter((r) => r.wave === headed + 1).map((r) => r.name);
  const parts = [
    ...(headed >= 0 ? [`wave ${headed + 1} of ${waves}`] : [`${waves} waves`]),
    ...(next.length > 0 ? [`next: ${next.join(', ')}`] : []),
    ...count,
  ];
  return `  · ${parts.join(' · ')}`;
}

/**
 * The board's last line, `last`, with a blank line above it so it stands apart
 * from the rows and the output above them, in a board `room` lines tall at
 * most. A window too short for both keeps the line and drops the blank, and
 * one with room for a single row keeps that row instead.
 */
function footerLines(last: string | null, room: number): string[] {
  if (last === null || room < 2) return [];
  return room >= 3 ? ['', last] : [last];
}

/**
 * The live board: the checks running now, then how many still wait. Every
 * write moves up over the board it drew last, clears to the end of the screen,
 * prints what settled since above, and draws the board again, so the cursor
 * always rests at the start of the line beneath it and anything printed after
 * it, or a Ctrl-C mid-run, lands below. Rows are cut to the window's width so
 * none wraps, and the board to its height, so its top row is always on screen
 * to move back up to. Each tick of `clock` redraws it with the whole seconds
 * each running check has run.
 */
export function boardProgress(out: TerminalOut, rows: readonly BoardRow[], width: number, clock: Clock = REAL_CLOCK): Progress {
  const byName = new Map(rows.map((r) => [r.name, r]));
  // Kept in the order the checks started, so a row never jumps as others start and settle.
  const running = new Map<string, number>();
  const settled = new Set<string>();
  const waves = waveCount(rows);
  // The wave whose header printed last, 0-based; -1 before any.
  let headed = -1;
  let drawn = 0;
  let closed = false;
  const board = (): string[] => {
    // A closed board draws nothing, so closing it clears it and leaves no line behind.
    if (closed) return [];
    const lines = [...running].map(([name, since]) => {
      const row = byName.get(name) ?? { name, description: '' };
      return pendingRow('▸', row, width, `${Math.floor((clock.now() - since) / 1000)}s`);
    });
    const waiting = rows.filter((r) => !running.has(r.name) && !settled.has(r.name)).length;
    const room = Math.max(1, (out.rows ?? 0) - BOARD_MARGIN);
    const tail = footerLines(footer(rows, waves, headed, waiting), room);
    return [...withinRoom(lines, Math.max(1, room - tail.length)), ...tail].map((line) => fitted(line, out.columns ?? 80));
  };
  const paint = (above: readonly string[]): void => {
    const lines = board();
    const back = drawn > 0 ? `\u001b[${drawn}A` : '';
    out.write(`${back}\r\u001b[J${[...above, ...lines].map((line) => `${line}\n`).join('')}`);
    drawn = lines.length;
  };
  // The header for `name`'s wave when it is the first of that wave to start or settle, else nothing.
  const header = (name: string): string[] => {
    const wave = byName.get(name)?.wave;
    if (waves < 2 || wave === undefined || wave <= headed) return [];
    headed = wave;
    return [waveHeader(wave, width)];
  };
  paint([]);
  const stop = clock.every(TICK_MS, () => { if (running.size > 0) paint([]); });
  return {
    started: (name) => {
      if (closed || !byName.has(name)) return;
      const above = header(name);
      running.set(name, clock.now());
      paint(above);
    },
    settled: (name, status, details) => {
      if (closed || !byName.has(name)) return;
      const above = header(name);
      running.delete(name);
      settled.add(name);
      paint([...above, status, ...details]);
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
