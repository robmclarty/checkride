/**
 * An interactive terminal redraws one chart on stderr. The log writes
 * events once, in the order they happen. A JSON run uses neither.
 */

import { performance } from 'node:perf_hooks';

import type { Named } from '../suite.js';
import type { TimingRow } from './timing-board.js';
import { boardLines, extendScale } from './timing-board.js';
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
   * parts the board needs to draw the result and keep the full diagnostics.
   */
  settled: (name: string, status: string, details: readonly string[], outcome: Outcome) => void;
  /** The run's checks are done, or it stopped short: leave the final chart and name the checks it never reached. */
  close: () => void;
};

/**
 * A settled check's status line in parts: its mark, its duration in ms (`null`
 * for a check that skipped), what it is (or why it skipped), and its tag.
 */
export type Outcome = { mark: '✔' | '✘' | '○'; ms: number | null; text: string; tag: string };

/** Whether the board may style output, and the preceding run's longest matching duration. */
export type BoardStyle = { faint: boolean; previousMs?: number };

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
const TICK_MS = 100;

/** Progress that prints nothing: a `--json` run's. */
export const SILENT_PROGRESS: Progress = { started: () => {}, settled: () => {}, close: () => {} };

/** One check, a progress line and a line for the cursor. */
const MIN_BOARD_ROWS = 3;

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
  return out.isTTY === true && (out.rows ?? 0) >= MIN_BOARD_ROWS;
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

/**
 * Keep the row order fixed as concurrent checks finish. Move back only over
 * the last live frame. Once the timer stops the full chart and diagnostics
 * can scroll freely, including checks the window was too short to show.
 */
export function boardProgress(out: TerminalOut, rows: readonly BoardRow[], width: number, clock: Clock = REAL_CLOCK, style: BoardStyle = { faint: false }): Progress {
  const checks: TimingRow[] = rows.map((row) => ({ ...row }));
  const byName = new Map(checks.map((row) => [row.name, row]));
  const began = clock.now();
  let scale = style.previousMs ? style.previousMs * 1.25 : 2000;
  let drawn = 0;
  let closed = false;

  function paint(): void {
    const now = clock.now();
    scale = extendScale(scale, checks, now);
    const room = Math.max(1, (out.rows ?? 0) - 1);
    const lines = boardLines(checks, {
      now, elapsed: now - began, scale, columns: out.columns ?? 80, room,
      nameWidth: width, styled: style.faint, final: closed,
    });
    const back = drawn > 0 ? `\u001b[${Math.min(drawn, room)}A\r` : '\r';
    out.write(`${back}\u001b[J${lines.map((line) => `${line}\n`).join('')}`);
    drawn = lines.length;
  }

  paint();
  const stop = clock.every(TICK_MS, paint);
  return {
    started: (name) => {
      const row = byName.get(name);
      if (closed || !row) return;
      row.since = clock.now();
      paint();
    },
    settled: (name, _status, details, outcome) => {
      const row = byName.get(name);
      if (closed || !row) return;
      row.result = { outcome, details };
      paint();
    },
    close: () => {
      if (closed) return;
      closed = true;
      stop();
      paint();
    },
  };
}
