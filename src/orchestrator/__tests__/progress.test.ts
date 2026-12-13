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
 * What a terminal shows after `text`, for the writes a board makes: it moves
 * up (`ESC[nA`) to the start of a row and clears to the end of the screen
 * (`ESC[J`) before it writes, so writing appends to the row the cursor is on.
 * The last entry is the empty line the cursor rests on.
 */
function screen(text: string): string[] {
  const lines: string[] = [''];
  let row = 0;
  // Each escape stands in as `~`, so the patterns need no control character.
  const tokens = text.replaceAll(String.fromCodePoint(27), '~').split(/(~\[\d+A|~\[J|\r|\n)/u);
  for (const token of tokens.filter((t) => t !== '' && t !== '\r')) {
    const move = /^~\[(\d+)A$/u.exec(token);
    if (move) row -= Number(move[1]);
    else if (token === '~[J') lines.splice(row, lines.length - row, '');
    else if (token === '\n') { row += 1; lines[row] ??= ''; }
    else lines[row] = `${lines[row] ?? ''}${token}`;
  }
  return lines;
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
  test('a terminal of known height takes a board, however many checks; a pipe or an unsized terminal logs', () => {
    expect(takesBoard({ write: () => true, isTTY: true, rows: 40 })).toBe(true);
    expect(takesBoard({ write: () => true, isTTY: true, rows: 4 })).toBe(true);
    expect(takesBoard({ write: () => true })).toBe(false);
    expect(takesBoard({ write: () => true, isTTY: true, rows: 0 })).toBe(false);
    expect(takesBoard({ write: () => true, isTTY: true })).toBe(false);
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
  test('holds only the running checks and a waiting count; each settled check prints above it for good, as it settles', () => {
    const t = terminal();
    const p = boardProgress(t.out, ROWS, 8, handClock());
    expect(screen(t.text())).toEqual(['  · 2 waiting', '']);
    p.started('lint');
    expect(screen(t.text())).toEqual(['  ▸ lint           0s  Oxlint', '  · 1 waiting', '']);
    p.started('types');
    p.settled('lint', '  ✘ lint  10ms', ['           lint finding']);
    expect(screen(t.text())).toEqual(['  ✘ lint  10ms', '           lint finding', '  ▸ types          0s  TypeScript', '']);
    p.settled('types', '  ✘ types 20ms', ['           types finding']);
    p.close();
    expect(screen(t.text())).toEqual([
      '  ✘ lint  10ms',
      '           lint finding',
      '  ✘ types 20ms',
      '           types finding',
      '',
    ]);
  });

  test('marks a check --bail never reached as not run, and leaves no board behind', () => {
    const t = terminal();
    const p = boardProgress(t.out, ROWS, 8, handClock());
    p.started('types');
    p.settled('types', '  ✘ types', []);
    p.close();
    expect(screen(t.text())).toEqual(['  ✘ types', '  ○ lint      not run  Oxlint', '']);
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
    expect(screen(t.text())).toEqual(['  ▸ types          3s  TypeScript', '  ▸ lint           1s  Oxlint', '']);
    p.settled('types', '  ✔ types 3500ms', []);
    clock.advance(1000);
    expect(screen(t.text())).toEqual(['  ✔ types 3500ms', '  ▸ lint           2s  Oxlint', '']);
    p.settled('lint', '  ✔ lint  2000ms', []);
    p.close();
    expect(clock.ticking()).toBe(false);
  });

  test('never grows past the window: the rows that fit, then a line counting the rest', () => {
    const t = terminal({ rows: 5 });
    const many = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => ({ name, description: name.toUpperCase() }));
    const p = boardProgress(t.out, many, 8, handClock());
    for (const r of many.slice(0, 4)) p.started(r.name);
    expect(screen(t.text())).toEqual(['  ▸ a              0s  A', '  ▸ b              0s  B', '  … 3 more', '']);
  });

  test('cuts a row to the window, so it never wraps', () => {
    const t = terminal({ columns: 20 });
    boardProgress(t.out, [{ name: 'types', description: 'a description far wider than the window' }], 8, handClock()).started('types');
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
    expect(screen(t.text())).toEqual(['  ○ types     not run  TypeScript', '  ○ lint      not run  Oxlint', '']);
  });
});
