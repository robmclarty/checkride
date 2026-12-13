/**
 * How a run shows its checks' progress on stderr. On an interactive terminal
 * it is a live board: one row per selected check, printed up front as waiting
 * and rewritten in place as the check starts and settles, so each check keeps
 * one line whose mark is its state, and a running check's row counts the
 * seconds it has run. What a check found, the lines beneath its status line,
 * is held back and printed once beneath the board when the run's checks are
 * done. Anywhere else (a pipe, a file, CI, an agent's tool call, a `--json`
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
  /** The run's checks are done, or it stopped short: print what the board held back. */
  close: () => void;
};

/** A check as the board lists it: its name and what it is. */
export type BoardRow = { name: string; description: string };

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

/** Lines a live board keeps free below it, so a board that fills the screen falls back to the log. */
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
 * Whether `out` takes a live board: a terminal (`isTTY`) tall enough to hold
 * `rows` rows. A board can only rewrite lines still on screen, so one taller
 * than the window logs.
 */
export function takesBoard(out: TerminalOut, rows: number): boolean {
  return out.isTTY === true && rows + BOARD_MARGIN <= (out.rows ?? 0);
}

/** The progress a run prints on `out`: a live board under `auto` where `out` takes one ({@link takesBoard}), else the log. */
export function progressOn(out: TerminalOut, mode: ProgressMode, rows: readonly BoardRow[], width: number): Progress {
  return mode === 'auto' && takesBoard(out, rows.length) ? boardProgress(out, rows, width) : logProgress(out, rows);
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

/** A row's state: waiting, running since a time on the board's clock, or settled. */
type RowState = { kind: 'waiting' } | { kind: 'running'; since: number } | { kind: 'settled' };

/**
 * The live board. Every write leaves the cursor at the start of the line just
 * beneath the board, so anything printed after it, or a Ctrl-C mid-run, lands
 * below the board rather than over it. Each tick of `clock` rewrites the rows
 * of the checks still running with the whole seconds they have run.
 */
export function boardProgress(out: TerminalOut, rows: readonly BoardRow[], width: number, clock: Clock = REAL_CLOCK): Progress {
  const index = new Map(rows.map((r, i) => [r.name, i]));
  const state: RowState[] = rows.map(() => ({ kind: 'waiting' }));
  // Held by row, so what the checks found prints in the board's order, not the order they settled in.
  const held: (readonly string[] | undefined)[] = [];
  const redraw = (i: number, line: string): void => {
    const up = rows.length - i;
    out.write(`\u001b[${up}A\r\u001b[2K${fitted(line, out.columns ?? 80)}\u001b[${up}B\r`);
  };
  const running = (i: number, since: number): void => {
    const row = rows[i];
    if (row !== undefined) redraw(i, pendingRow('▸', row, width, `${Math.floor((clock.now() - since) / 1000)}s`));
  };
  out.write(rows.map((r) => `${fitted(pendingRow('·', r, width, ''), out.columns ?? 80)}\n`).join(''));
  const stop = clock.every(TICK_MS, () => {
    state.forEach((s, i) => { if (s.kind === 'running') running(i, s.since); });
  });
  let closed = false;
  return {
    started: (name) => {
      const i = index.get(name);
      if (i === undefined || closed) return;
      const since = clock.now();
      state[i] = { kind: 'running', since };
      running(i, since);
    },
    settled: (name, status, details) => {
      const i = index.get(name);
      if (i === undefined || closed) return;
      state[i] = { kind: 'settled' };
      redraw(i, status);
      if (details.length > 0) held[i] = [status, ...details];
    },
    close: () => {
      if (closed) return;
      closed = true;
      stop();
      // A check the run never reached, as `--bail` leaves them, keeps a row that says so, not one still waiting.
      rows.forEach((r, i) => { if (state[i]?.kind !== 'settled') redraw(i, pendingRow('○', r, width, 'not run')); });
      const found = held.filter((lines) => lines !== undefined).flat();
      if (found.length > 0) out.write(`\n${found.map((line) => `${line}\n`).join('')}`);
    },
  };
}
