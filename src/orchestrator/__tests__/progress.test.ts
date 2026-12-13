import { describe, expect, test } from 'vitest';

import type { Clock } from '../progress.js';
import { boardProgress, boardStatus, fitted, logProgress, progressIn, progressLine, progressMode, progressOn, takesBoard, waveRule } from '../progress.js';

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
 * up (`ESC[nA`) and down (`ESC[nB`), clears a row (`ESC[2K`) to rewrite a wave's
 * rule, and from the start of a row clears to the end of the screen
 * (`ESC[J`) before it writes, so writing appends to the row the cursor is on.
 * The last entry is the empty line the cursor rests on.
 */
function screen(text: string): string[] {
  const lines: string[] = [''];
  let row = 0;
  // Each escape stands in as `~`, so the patterns need no control character.
  const tokens = text.replaceAll(String.fromCodePoint(27), '~').split(/(~\[\d+[AB]|~\[2K|~\[J|\r|\n)/u);
  for (const token of tokens.filter((t) => t !== '' && t !== '\r')) {
    const move = /^~\[(\d+)([AB])$/u.exec(token);
    if (move) row += Number(move[1]) * (move[2] === 'A' ? -1 : 1);
    else if (token === '~[2K') lines[row] = '';
    else if (token === '~[J') lines.splice(row, lines.length - row, '');
    else if (token === '\n') { row += 1; lines[row] ??= ''; }
    else lines[row] = `${lines[row] ?? ''}${token}`;
  }
  return lines;
}

/** `text` as a board draws it faint. */
function faintText(text: string): string {
  return `\u001b[2m${text}\u001b[22m`;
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
  test('holds only the running checks and the run\'s progress; each settled check prints above it for good, as it settles', () => {
    const t = terminal();
    const clock = handClock();
    const p = boardProgress(t.out, ROWS, 8, clock);
    expect(screen(t.text())).toEqual(['', '  0/2 · 0s', '']);
    p.started('lint');
    expect(screen(t.text())).toEqual(['  ▸ lint        0.0s   Oxlint', '', '  0/2 · 0s', '']);
    p.started('types');
    p.settled('lint', '  ✘ lint  10ms', ['           lint finding']);
    expect(screen(t.text())).toEqual(['  ✘ lint  10ms', '           lint finding', '  ▸ types       0.0s   TypeScript', '', '  1/2 · 0s', '']);
    p.settled('types', '  ✘ types 20ms', ['           types finding']);
    p.close();
    expect(screen(t.text())).toEqual(['  ✘ lint  10ms', '           lint finding', '  ✘ types 20ms', '           types finding', '']);
  });

  test('draws a settled check in seconds from its outcome, its decimal point under a running check\'s', () => {
    const t = terminal();
    const p = boardProgress(t.out, ROWS, 8, handClock());
    p.started('lint');
    p.started('types');
    p.settled('lint', '  ✔ lint      1419ms  Oxlint', [], { mark: '✔', ms: 1419, text: 'Oxlint', tag: '' });
    const [settledLine, runningLine] = screen(t.text());
    expect(settledLine).toBe('  ✔ lint        1.42s  Oxlint');
    expect(runningLine).toBe('  ▸ types       0.0s   TypeScript');
    expect(settledLine?.indexOf('.')).toBe(runningLine?.indexOf('.'));
  });

  test('marks a check --bail never reached as not run, and leaves no board behind', () => {
    const t = terminal();
    const p = boardProgress(t.out, ROWS, 8, handClock());
    p.started('types');
    p.settled('types', '  ✘ types', []);
    p.close();
    expect(screen(t.text())).toEqual(['  ✘ types', '  ○ lint      not run  Oxlint', '']);
  });

  test('counts the time a running check and the run have taken, and stops counting once the board closes', () => {
    const t = terminal();
    const clock = handClock();
    const p = boardProgress(t.out, ROWS, 8, clock);
    p.started('types');
    clock.advance(2500);
    expect(screen(t.text())).toEqual(['  ▸ types       2.5s   TypeScript', '', '  0/2 · 2s', '']);
    p.started('lint');
    clock.advance(1000);
    expect(screen(t.text()).slice(0, 2)).toEqual(['  ▸ types       3.5s   TypeScript', '  ▸ lint        1.0s   Oxlint']);
    p.settled('types', '  ✔ types 3500ms', []);
    p.settled('lint', '  ✔ lint  2000ms', []);
    p.close();
    expect(clock.ticking()).toBe(false);
  });

  test('never grows past the window: the rows that fit, a line counting the rest, and the last line kept', () => {
    const t = terminal({ rows: 8 });
    const many = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => ({ name, description: name.toUpperCase() }));
    const p = boardProgress(t.out, many, 8, handClock());
    for (const r of many.slice(0, 5)) p.started(r.name);
    expect(screen(t.text())).toEqual(['  ▸ a           0.0s   A', '  ▸ b           0.0s   B', '  ▸ c           0.0s   C', '  … 2 more', '', '  0/6 · 0s', '']);
  });

  test('a window too short for the blank line keeps the last line, and one shorter still keeps a row', () => {
    const four = terminal({ rows: 4 });
    boardProgress(four.out, ROWS, 8, handClock()).started('types');
    expect(screen(four.text())).toEqual(['  ▸ types       0.0s   TypeScript', '  0/2 · 0s', '']);
    const three = terminal({ rows: 3 });
    boardProgress(three.out, ROWS, 8, handClock()).started('types');
    expect(screen(three.text())).toEqual(['  ▸ types       0.0s   TypeScript', '']);
  });

  test('heads each wave with a rule whose time counts up in place and settles on the wave\'s whole time', () => {
    const t = terminal();
    const clock = handClock();
    const waved = [
      { name: 'types', description: 'TypeScript', wave: 0 },
      { name: 'lint', description: 'Oxlint', wave: 0 },
      { name: 'dead', description: 'Fallow', wave: 1 },
      { name: 'test', description: 'Vitest', wave: 2 },
    ];
    const p = boardProgress(t.out, waved, 8, clock);
    expect(screen(t.text())).toEqual(['', '  ▱▱▱ wave 1 · 0/4 · 0s', '']);
    p.started('types');
    p.started('lint');
    expect(screen(t.text())[0]).toBe('  ── wave 1 ─── 0.00s');
    clock.advance(1000);
    p.settled('types', '  ✔ types', []);
    // The rule counts on in place, above the results already printed beneath it.
    expect(screen(t.text()).slice(0, 2)).toEqual(['  ── wave 1 ─── 1.00s', '  ✔ types']);
    clock.advance(420);
    p.settled('lint', '  ✘ lint', ['           a finding']);
    clock.advance(5000);
    p.started('dead');
    expect(screen(t.text())).toEqual([
      '  ── wave 1 ─── 1.42s',
      '  ✔ types',
      '  ✘ lint',
      '           a finding',
      '  ── wave 2 ─── 0.00s',
      '  ▸ dead        0.0s   Fallow',
      '',
      '  ▰▱▱ wave 2 · 2/4 · 6s',
      '',
    ]);
    clock.advance(250);
    p.settled('dead', '  ✔ dead', []);
    // A check that skips settles without starting, and still heads its wave.
    p.settled('test', '  ○ test  skip', []);
    p.close();
    expect(screen(t.text())).toEqual([
      '  ── wave 1 ─── 1.42s',
      '  ✔ types',
      '  ✘ lint',
      '           a finding',
      '  ── wave 2 ─── 0.25s',
      '  ✔ dead',
      '  ── wave 3 ─── 0.00s',
      '  ○ test  skip',
      '',
    ]);
  });

  test('stops rewriting a rule once it has scrolled off the screen, and keeps the time it last showed', () => {
    const t = terminal({ rows: 6 });
    const clock = handClock();
    const waved = [{ name: 'a', description: 'A', wave: 0 }, { name: 'b', description: 'B', wave: 0 }, { name: 'c', description: 'C', wave: 1 }];
    const p = boardProgress(t.out, waved, 8, clock);
    p.started('a');
    p.started('b');
    clock.advance(1000);
    p.settled('a', '  ✔ a', ['           1', '           2', '           3', '           4', '           5']);
    clock.advance(1000);
    p.settled('b', '  ✔ b', []);
    // Six lines printed under it in a six-row window: the rule is out of reach and stays at what it last showed.
    expect(screen(t.text())[0]).toBe('  ── wave 1 ─── 1.00s');
    p.close();
  });

  test('prints no rules and no bar for a run of one wave, or one that does not wave, as --bail runs', () => {
    const one = terminal();
    const p = boardProgress(one.out, ROWS.map((r) => ({ ...r, wave: 0 })), 8, handClock());
    p.started('types');
    p.settled('types', '  ✔ types', []);
    expect(screen(one.text())).toEqual(['  ✔ types', '', '  1/2 · 0s', '']);
    const none = terminal();
    boardProgress(none.out, ROWS, 8, handClock()).started('types');
    expect(screen(none.text())).toEqual(['  ▸ types       0.0s   TypeScript', '', '  0/2 · 0s', '']);
  });

  test('draws its secondary text faint when asked, and cuts a row before styling it', () => {
    const t = terminal({ columns: 30 });
    const p = boardProgress(t.out, ROWS, 8, handClock(), { faint: true });
    p.started('types');
    expect(t.text()).toContain(`  ▸ types    ${faintText('   0.0s   TypeS…')}`);
    expect(t.text()).toContain(faintText('  0/2 · 0s'));
  });

  test('cuts a row to the window, so it never wraps', () => {
    const t = terminal({ columns: 20 });
    boardProgress(t.out, [{ name: 'types', description: 'a description far wider than the window' }], 8, handClock()).started('types');
    expect((screen(t.text())[0] ?? '').length).toBeLessThan(20);
    expect(fitted('abcdef', 5)).toBe('abc…');
    expect(fitted('abc', 5)).toBe('abc');
  });
});

describe('the board\'s pieces', () => {
  test('a wave rule ends where a status line\'s time ends, its time under theirs', () => {
    const status = `  ✔ ${'schema'.padEnd(15)} ${'0.14s'.padStart(8)}`;
    expect(waveRule(1, 1419, 15)).toBe('  ── wave 2 ────────── 1.42s');
    expect(waveRule(1, 1419, 15)).toHaveLength(status.length);
    expect(waveRule(0, 50, 0)).toBe('  ── wave 1 ── 0.05s');
    expect(waveRule(0, 50, 8, { faint: true })).toBe('  \u001b[2m── wave 1 ─── 0.05s\u001b[22m');
  });

  test('a board status line times in seconds, and a skip says so in the time column', () => {
    const plain = { faint: false };
    expect(boardStatus('lint', { mark: '✔', ms: 1419, text: 'Oxlint', tag: '' }, 8, plain)).toBe('  ✔ lint        1.42s  Oxlint');
    expect(boardStatus('types', { mark: '✘', ms: 40, text: 'tsc', tag: '[detected: tsconfig.json]' }, 8, plain)).toBe('  ✘ types       0.04s  tsc  [detected: tsconfig.json]');
    expect(boardStatus('test', { mark: '○', ms: null, text: 'no tool', tag: '' }, 8, plain)).toBe('  ○ test         skip  no tool');
    expect(boardStatus('lint', { mark: '✔', ms: 5, text: 'Oxlint', tag: '' }, 8, { faint: true })).toBe('  ✔ lint     \u001b[2m   0.01s  Oxlint\u001b[22m');
  });

  test('the last line: a bar and the running wave only when the run waves, then done of total and the time taken', () => {
    expect(progressLine({ waves: 7, finishedWaves: 6, done: 19, total: 20, ms: 38_400 })).toBe('  ▰▰▰▰▰▰▱ wave 7 · 19/20 · 38s');
    expect(progressLine({ waves: 7, finishedWaves: 7, done: 20, total: 20, ms: 65_000 })).toBe('  ▰▰▰▰▰▰▰ 20/20 · 1m 05s');
    expect(progressLine({ waves: 1, finishedWaves: 0, done: 3, total: 9, ms: 999 })).toBe('  3/9 · 0s');
    expect(progressLine({ waves: 0, finishedWaves: 0, done: 0, total: 2, ms: 0 })).toBe('  0/2 · 0s');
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
