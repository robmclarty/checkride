import { describe, expect, test } from 'vitest';

import type { Clock } from '../progress.js';
import { boardProgress, fitted, waveHeader, logProgress, progressIn, progressMode, progressOn, takesBoard } from '../progress.js';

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
    expect(screen(t.text())).toEqual(['', '  · 2 waiting', '']);
    p.started('lint');
    expect(screen(t.text())).toEqual(['  ▸ lint           0s  Oxlint', '', '  · 1 waiting', '']);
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

  test('never grows past the window: the rows that fit, a line counting the rest, and the last line kept', () => {
    const t = terminal({ rows: 8 });
    const many = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => ({ name, description: name.toUpperCase() }));
    const p = boardProgress(t.out, many, 8, handClock());
    for (const r of many.slice(0, 5)) p.started(r.name);
    expect(screen(t.text())).toEqual(['  ▸ a              0s  A', '  ▸ b              0s  B', '  ▸ c              0s  C', '  … 2 more', '', '  · 1 waiting', '']);
  });

  test('a window too short for the blank line keeps the last line, and one shorter still keeps a row', () => {
    const four = terminal({ rows: 4 });
    boardProgress(four.out, ROWS, 8, handClock()).started('types');
    expect(screen(four.text())).toEqual(['  ▸ types          0s  TypeScript', '  · 1 waiting', '']);
    const three = terminal({ rows: 3 });
    boardProgress(three.out, ROWS, 8, handClock()).started('types');
    expect(screen(three.text())).toEqual(['  ▸ types          0s  TypeScript', '']);
  });

  test('heads each wave above its results, and names the running wave and the next one beneath the board', () => {
    const t = terminal();
    const waved = [
      { name: 'types', description: 'TypeScript', wave: 0 },
      { name: 'lint', description: 'Oxlint', wave: 0 },
      { name: 'dead', description: 'Fallow', wave: 1 },
      { name: 'test', description: 'Vitest', wave: 2 },
    ];
    const p = boardProgress(t.out, waved, 8, handClock());
    expect(screen(t.text())).toEqual(['', '  · 3 waves · next: types, lint · 4 waiting', '']);
    p.started('types');
    p.started('lint');
    expect(screen(t.text()).slice(-3)).toEqual(['', '  · wave 1 of 3 · next: dead · 2 waiting', '']);
    p.settled('types', '  ✔ types', []);
    p.settled('lint', '  ✔ lint', []);
    p.started('dead');
    expect(screen(t.text())).toEqual([
      '  // wave 1 /////////',
      '  ✔ types',
      '  ✔ lint',
      '  // wave 2 /////////',
      '  ▸ dead           0s  Fallow',
      '',
      '  · wave 2 of 3 · next: test · 1 waiting',
      '',
    ]);
    p.settled('dead', '  ✔ dead', []);
    p.started('test');
    // The last wave keeps its line though nothing waits any more.
    expect(screen(t.text()).slice(-4)).toEqual(['  ▸ test           0s  Vitest', '', '  · wave 3 of 3', '']);
    p.settled('test', '  ○ test  skip', []);
    p.close();
    expect(screen(t.text()).slice(-3)).toEqual(['  // wave 3 /////////', '  ○ test  skip', '']);
  });

  test('a check that skips without starting still heads its wave', () => {
    const t = terminal();
    const p = boardProgress(t.out, [{ name: 'dead', description: 'Fallow', wave: 0 }, { name: 'test', description: 'Vitest', wave: 1 }], 8, handClock());
    p.settled('dead', '  ✔ dead', []);
    // A check that skips settles without starting, and still heads its wave.
    p.settled('test', '  ○ test  skip', []);
    p.close();
    expect(screen(t.text())).toEqual(['  // wave 1 /////////', '  ✔ dead', '  // wave 2 /////////', '  ○ test  skip', '']);
  });

  test('a wave header runs its slashes to where a status line\'s duration ends', () => {
    const header = waveHeader(0, 15);
    const status = `  ✔ ${'schema'.padEnd(15)} ${'156ms'.padStart(8)}`;
    expect(header).toBe('  // wave 1 ////////////////');
    expect(header).toHaveLength(status.length);
    expect(waveHeader(9, 8)).toBe('  // wave 10 ////////');
    expect(waveHeader(0, 0)).toBe('  // wave 1 //');
  });

  test('prints no wave lines for a run of one wave, or one that does not wave, as --bail runs', () => {
    const one = terminal();
    const p = boardProgress(one.out, ROWS.map((r) => ({ ...r, wave: 0 })), 8, handClock());
    p.started('types');
    expect(screen(one.text())).toEqual(['  ▸ types          0s  TypeScript', '', '  · 1 waiting', '']);
    const none = terminal();
    boardProgress(none.out, ROWS, 8, handClock()).started('types');
    expect(screen(none.text())).toEqual(['  ▸ types          0s  TypeScript', '', '  · 1 waiting', '']);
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
