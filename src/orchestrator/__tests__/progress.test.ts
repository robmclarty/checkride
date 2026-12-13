import { describe, expect, test } from 'vitest';

import type { Clock } from '../progress.js';
import { boardProgress, fitted, logProgress, progressIn, progressMode, progressOn, takesBoard } from '../progress.js';

const ROWS = [
  { name: 'types', description: 'TypeScript' },
  { name: 'lint', description: 'Oxlint' },
];

function terminal(size: { columns?: number; rows?: number } = {}): { out: { isTTY: true; columns: number; rows: number; write: (t: string) => boolean }; text: () => string } {
  const chunks: string[] = [];
  return {
    out: { isTTY: true, columns: size.columns ?? 120, rows: size.rows ?? 40, write: (t: string) => chunks.push(t) > 0 },
    text: () => chunks.join(''),
  };
}

/**
 * What a terminal shows after `text`, for the writes a board makes: a row is
 * always cleared (`ESC[2K`) after a carriage return before it is written, so
 * writing appends to the row the cursor is on.
 */
function screen(text: string): string[] {
  const lines: string[] = [];
  let row = 0;
  // Each escape stands in as `~`, so the patterns need no control character.
  const tokens = text.replaceAll(String.fromCodePoint(27), '~').split(/(~\[\d+[AB]|~\[2K|\r|\n)/u);
  for (const token of tokens.filter((t) => t !== '' && t !== '\r')) {
    const move = /^~\[(\d+)([AB])$/u.exec(token);
    if (move) row += Number(move[1]) * (move[2] === 'A' ? -1 : 1);
    else if (token === '\n') row += 1;
    else lines[row] = token === '~[2K' ? '' : `${lines[row] ?? ''}${token}`;
  }
  return Array.from(lines, (line) => line ?? '');
}

/** A clock a test moves by hand: `advance` moves the time and fires the ticks. */
function handClock(): Clock & { advance: (ms: number) => void; ticking: () => boolean } {
  let time = 0;
  let tick: (() => void) | null = null;
  return {
    now: () => time,
    every: (_ms, fn) => { tick = fn; return () => { tick = null; }; },
    advance: (ms) => { time += ms; tick?.(); },
    ticking: () => tick !== null,
  };
}

describe('takesBoard', () => {
  test('a terminal tall enough takes a board; a pipe or a short window logs', () => {
    expect(takesBoard({ write: () => true, isTTY: true, rows: 40 }, 5)).toBe(true);
    expect(takesBoard({ write: () => true }, 5)).toBe(false);
    expect(takesBoard({ write: () => true, isTTY: true, rows: 6 }, 5)).toBe(false);
  });
});

describe('progressMode and progressIn', () => {
  test('auto and log are the modes; any other value is an error naming what gave it', () => {
    expect(progressMode(null)).toBeNull();
    expect(progressMode({ value: 'log', from: '--progress' })).toBe('log');
    expect(progressMode({ value: 'auto', from: 'CHECKRIDE_PROGRESS' })).toBe('auto');
    expect(() => progressMode({ value: 'board', from: '--progress' })).toThrow("invalid --progress 'board' (expected auto | log)");
  });

  test('log when asked, in CI, or on a dumb terminal; auto otherwise', () => {
    expect(progressIn(null, {})).toBe('auto');
    expect(progressIn('auto', {})).toBe('auto');
    expect(progressIn('log', {})).toBe('log');
    expect(progressIn(null, { CI: 'true' })).toBe('log');
    expect(progressIn('auto', { CI: 'true' })).toBe('log');
    expect(progressIn(null, { CI: '' })).toBe('auto');
    expect(progressIn(null, { TERM: 'dumb' })).toBe('log');
  });
});

describe('the log', () => {
  test('prints a line as a check starts, then its status and what it found as it settles', () => {
    const chunks: string[] = [];
    const p = logProgress({ write: (t: string) => chunks.push(t) }, ROWS);
    p.started('types');
    p.settled('types', '  ✘ types', ['           a finding']);
    p.close();
    expect(chunks.join('')).toBe('  ▸ types  TypeScript\n  ✘ types\n           a finding\n');
  });
});

describe('the live board', () => {
  test('keeps one row per check, rewritten in place, and prints what they found beneath it in board order', () => {
    const t = terminal();
    const p = boardProgress(t.out, ROWS, 8, handClock());
    p.started('lint');
    p.started('types');
    p.settled('lint', '  ✘ lint  10ms', ['           lint finding']);
    p.settled('types', '  ✘ types 20ms', ['           types finding']);
    p.close();
    expect(screen(t.text())).toEqual([
      '  ✘ types 20ms',
      '  ✘ lint  10ms',
      '',
      '  ✘ types 20ms',
      '           types finding',
      '  ✘ lint  10ms',
      '           lint finding',
    ]);
  });

  test('shows a running check as running, and marks a check --bail never reached as not run', () => {
    const t = terminal();
    const p = boardProgress(t.out, ROWS, 8, handClock());
    p.started('types');
    expect(screen(t.text())[0]).toContain('▸ types');
    expect(screen(t.text())[0]).toContain(' 0s');
    p.settled('types', '  ✘ types', []);
    p.close();
    const lines = screen(t.text());
    expect(lines[1]).toContain('○ lint');
    expect(lines[1]).toContain('not run');
    expect(lines).toHaveLength(2);
  });

  test('counts the seconds a running check has run, and stops counting once the board closes', () => {
    const t = terminal();
    const clock = handClock();
    const p = boardProgress(t.out, ROWS, 8, clock);
    p.started('types');
    clock.advance(2500);
    expect(screen(t.text())[0]).toBe('  ▸ types          2s  TypeScript');
    p.started('lint');
    clock.advance(1000);
    expect(screen(t.text()).slice(0, 2)).toEqual(['  ▸ types          3s  TypeScript', '  ▸ lint           1s  Oxlint']);
    p.settled('types', '  ✔ types 3500ms', []);
    clock.advance(1000);
    expect(screen(t.text())[0]).toBe('  ✔ types 3500ms');
    p.settled('lint', '  ✔ lint  2000ms', []);
    p.close();
    expect(clock.ticking()).toBe(false);
  });

  test('cuts a row to the window, so it never wraps', () => {
    const t = terminal({ columns: 20 });
    boardProgress(t.out, [{ name: 'types', description: 'a description far wider than the window' }], 8);
    expect((screen(t.text())[0] ?? '').length).toBeLessThan(20);
    expect(fitted('abcdef', 5)).toBe('abc…');
    expect(fitted('abc', 5)).toBe('abc');
  });
});

describe('progressOn', () => {
  test('logs on a stream that is no terminal, and on a terminal asked to log', () => {
    const chunks: string[] = [];
    progressOn({ write: (t: string) => chunks.push(t) }, 'auto', ROWS, 8).started('types');
    expect(chunks.join('')).toBe('  ▸ types  TypeScript\n');
    const t = terminal();
    progressOn(t.out, 'log', ROWS, 8).started('types');
    expect(t.text()).toBe('  ▸ types  TypeScript\n');
  });

  test('draws a board on a terminal under auto', () => {
    const t = terminal();
    progressOn(t.out, 'auto', ROWS, 8).close();
    expect(screen(t.text())).toEqual(['  ○ types     not run  TypeScript', '  ○ lint      not run  Oxlint']);
  });
});
