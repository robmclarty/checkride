import { describe, expect, test } from 'vitest';

import type { Clock } from '../progress.js';
import { boardProgress, logProgress, progressIn, progressMode, progressOn, takesBoard } from '../progress.js';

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

/** The cursor returns to the top of the previous frame and erases it. */
function screen(text: string): string[] {
  let lines: string[] = [];
  for (const frame of text.split('\u001b[J')) {
    const body = frame.replaceAll(String.fromCodePoint(27), '~').replace(/~\[(\d+)A\r$/u, (_match, n: string) => {
      expect(Number(n)).toBe(frame.split('\n').length - 1);
      return '';
    });
    lines = body.trimEnd().split('\n');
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
    p.settled('types', '  ✘ types', ['           a finding'], { mark: '✘', ms: 10, text: 'TypeScript', tag: '' });
    p.close();
    expect(chunks.join('')).toBe('  ▸ types  TypeScript\n  ✘ types\n           a finding\n');
  });
});

describe('the live board', () => {
  const pass = { mark: '✔', ms: 1000, text: 'TypeScript', tag: '' } as const;

  test('keeps each check in place and rescales every row when the longest reaches the edge', () => {
    const t = terminal({ columns: 44 }); // 20 cells for the bars
    const clock = handClock();
    const rows = [...ROWS, { name: 'test', description: 'Vitest' }];
    const p = boardProgress(t.out, rows, 8, clock);
    const view = (): string[] => screen(t.text());
    expect(view()[0]).toContain('2.00s');
    expect(view()[1]).toContain('· types');
    p.started('lint');
    p.started('types');
    clock.advance(1000);
    p.settled('types', '', [], pass);
    expect(view()[1]).toContain('✔ types     ██████████ ');
    clock.advance(1000);
    expect(view()[2]).toContain('█'.repeat(20) + '│   2.0s');
    clock.advance(2000);
    expect(view()[0]).toContain('4.00s');
    expect(view()[1]).toContain('✔ types     █████ ');
    expect(view()[2]).toContain('█'.repeat(20) + '│   4.0s');
    p.settled('lint', '', [], { ...pass, ms: 4000 });
    p.started('test');
    clock.advance(1000);
    expect(view()[3]).toContain('test      █████ ');
    expect(view().at(-1)).toContain('●●◉');
    expect(view().at(-1)).toContain('2/3 done  5.00s');
    p.settled('test', '', [], pass);
    p.close();
    expect(view()[0]).toContain('4.00s');
    expect(view().at(-1)).toContain('3/3 done');
    expect(clock.ticking()).toBe(false);
    const ended = t.text();
    clock.advance(250);
    p.close();
    expect(t.text()).toBe(ended);
  });

  test('a previous duration sets the starting scale only, and a shorter recorded time cannot expand earlier bars', () => {
    const t = terminal();
    const clock = handClock();
    const p = boardProgress(t.out, ROWS, 8, clock, { faint: false, previousMs: 4000 });
    expect(screen(t.text())[0]).toContain('5.00s');
    p.started('types');
    clock.advance(5600);
    expect(screen(t.text())[0]).toContain('5.60s');
    p.settled('types', '', [], { ...pass, ms: 5540 });
    expect(screen(t.text())[0]).toContain('5.60s');
    p.close();
  });

  test('separates waves on the strip and keeps failures, tags, and baselined counts with their checks', () => {
    const t = terminal();
    const p = boardProgress(t.out, ROWS.map((row, wave) => ({ ...row, wave })), 8, handClock());
    const details = ['           src/a.ts:1:1  failure', '           full output: .check/types.stdout.txt'];
    p.settled('types', '', details, { ...pass, mark: '✘', tag: '[detected: tsconfig.json]' });
    p.started('lint');
    const live = screen(t.text());
    expect(live.at(-1)).toContain('✘ types  src/a.ts:1:1');
    expect(live.at(-2)).toContain('× ◉');
    p.settled('lint', '', ['           1 baselined (grandfathered)'], { ...pass, text: 'Oxlint', tag: '[defaults]' });
    p.close();
    const final = screen(t.text());
    expect(final.slice(-5)).toEqual([
      '  ✘ types  1.00s  TypeScript  [detected: tsconfig.json]',
      ...details,
      '  ✔ lint  1.00s  Oxlint  [defaults]',
      '           1 baselined (grandfathered)',
    ]);
  });

  test('a skip before or after a start stays distinct from a check --bail never reached', () => {
    const t = terminal();
    const p = boardProgress(t.out, [...ROWS, { name: 'test', description: 'Vitest' }], 8, handClock());
    const skip = { mark: '○', ms: null, text: 'no tool', tag: '' } as const;
    p.settled('types', '', [], skip);
    p.started('lint');
    p.settled('lint', '', [], { ...skip, text: 'nothing changed' });
    p.close();
    const lines = screen(t.text());
    expect(lines[1]).toMatch(/○ types +│ +skip/u);
    expect(lines[3]).toContain('not run');
    expect(lines.join('\n')).toContain('2/3 done');
    expect(lines.slice(-3)).toEqual(['  ○ types  skip  no tool', '  ○ lint  skip  nothing changed', '  ○ test  not run  Vitest']);
  });

  test('prioritizes running checks in short windows, then prints every result at close', () => {
    const t = terminal({ rows: 6 });
    const rows = Array.from({ length: 20 }, (_, i) => ({ name: 'slot' + i, description: 'Custom' }));
    const p = boardProgress(t.out, rows, 8, handClock());
    p.started('slot19');
    const view = screen(t.text());
    expect(view).toHaveLength(5);
    expect(view[1]).toContain('slot19');
    expect(view[3]).toContain('18 more');
    expect(view[4]).toContain('0/20 done');
    p.close();
    expect(screen(t.text()).join('\n')).toContain('slot12  not run');
  });

  test('styling is optional and never changes the visible text or column alignment', () => {
    const t = terminal();
    const p = boardProgress(t.out, ROWS, 8, handClock(), { faint: true });
    p.started('lint');
    p.settled('types', '', [], pass);
    expect(t.text()).toContain('\u001b[2m');
    expect(t.text()).toContain('\u001b[36m');
    expect(t.text()).toContain('\u001b[32m✔');
    p.close();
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
    expect(screen(t.text())[0]).toContain('Elapsed');
  });
});
