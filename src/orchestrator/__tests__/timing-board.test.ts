import { stripVTControlCharacters } from 'node:util';

import { describe, expect, test } from 'vitest';

import type { TimingRow } from '../timing-board.js';
import { boardLines, timingBar } from '../timing-board.js';

const frame = { now: 1234, elapsed: 1234, scale: 2000, columns: 80, room: 23, nameWidth: 15, styled: false, final: false };

describe('timingBar', () => {
  test('uses eighth cells and keeps short checks visible', () => {
    expect(timingBar(0, 1000, 8)).toBe('');
    expect(timingBar(1, 1000, 8)).toBe('▏');
    expect(timingBar(375, 2000, 8)).toBe('█▌');
    expect(timingBar(2000, 2000, 8)).toBe('████████');
    expect(timingBar(2000, 4000, 8)).toBe('████');
    expect(timingBar(2000, 4000, 0)).toBe('');
  });
});

describe('fitting the terminal', () => {
  const rows = Array.from({ length: 20 }, (_, i): TimingRow => ({
    name: `target:check-${i}`, description: 'a test check', wave: Math.floor(i / 5),
    ...(i === 19 ? { since: 0 } : {}),
  }));

  test('all 20 fixed rows, the scale and the strip fit in 80 by 24', () => {
    const lines = boardLines(rows, frame);
    expect(lines[0]).toContain('2.00s');
    expect(lines[20]).toContain('target:check-19');
    expect(lines[21]).toContain('····· ····· ····· ····◉');
    expect(lines[21]).toContain('0/20 done');
    expect(lines).toHaveLength(22);
    expect(boardLines(rows, { ...frame, styled: true }).map(stripVTControlCharacters)).toEqual(lines);
  });

  test('never wraps or loses the active check in a small window', () => {
    for (const columns of [2, 12, 18, 26, 39, 45, 72, 120]) {
      for (const room of [1, 2, 3, 4, 10, 20, 21, 22, 23, 30]) {
        const lines = boardLines(rows, { ...frame, columns, room });
        expect(lines.length).toBeLessThanOrEqual(room);
        expect(lines.every((line) => line.length < columns)).toBe(true);
        if (columns >= 39) expect(lines.some((line) => line.includes('target:check-19'))).toBe(true);
      }
    }
  });

  test('a clipped name can be read in full after the board closes', () => {
    const name = 'lib:long-running-check';
    const result = { outcome: { mark: '✔', ms: 42, text: 'Custom', tag: '' } as const, details: [] };
    const lines = boardLines([{ name, description: 'Custom', result }], { ...frame, columns: 26, final: true });
    expect(lines[0]).toContain('…');
    expect(lines.at(-1)).toContain(name);
    expect(boardLines([], frame)).toEqual([]);
  });

  test('the preview stays on one line while the final report keeps every detail', () => {
    const details = ['  1 baselined (grandfathered)', '  a.ts:1:2  bad\tname\nmore', '  full output: .check/a.json'];
    const result = { outcome: { mark: '✘', ms: 23, text: 'Custom', tag: '' } as const, details };
    const failed = [{ name: 'a', description: 'Custom', result }];
    expect(boardLines(failed, frame).at(-1)).toBe('✘ a  a.ts:1:2  bad  name more');
    expect(boardLines(failed, { ...frame, final: true }).slice(-3)).toEqual(details);
  });
});
