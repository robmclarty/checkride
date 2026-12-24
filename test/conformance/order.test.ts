/**
 * When checks run and in which order they're reported. A wave waits for the
 * one before it, checks of one wave run side by side, and the summary lists
 * them in the config's order whichever ended first, so two runs of one tree
 * can be compared.
 *
 * Each check notes in one file when it begins and when it ends. Two that must
 * overlap wait for each other, so what's asserted is an order, never a time.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, test } from 'vitest';

import { checks, project, ranIn, read, run, sh, summaryOf, until } from './runner.js';

/** A check that notes when it begins and ends, and does `script` in between. */
function noted(name: string, order: number | string, script: string = 'true'): Record<string, unknown> {
  return sh(`echo ${name} begins >> notes; ${script}; echo ${name} ends >> notes`, { order });
}

/** What the checks noted, a line each. */
async function notes(dir: string): Promise<string[]> {
  return (await read(dir, 'notes')).trimEnd().split('\n');
}

/** The notes that show one check beginning while another ran: none, when each ended before the next began. */
function overlaps(lines: readonly string[]): string[] {
  return lines.filter((line, i) => i % 2 === 1 && line !== lines[i - 1]?.replace('begins', 'ends'));
}

describe('the order checks run in', () => {
  test('is by wave: none begins before every check of a lower order has ended', async () => {
    const dir = await project(checks({ later: noted('later', 2), slow: noted('slow', 1, 'sleep 0.3'), quick: noted('quick', 1) }));
    await run(dir, ['--concurrency', '3']);
    expect((await notes(dir)).slice(-2)).toEqual(['later begins', 'later ends']);
  });

  test('puts `first` ahead of every number and `last` behind everything', async () => {
    const dir = await project(checks({ end: noted('end', 'last'), middle: noted('middle', -5), start: noted('start', 'first'), alone: noted('alone', 'single') }));
    await run(dir, ['--concurrency', '4']);
    expect((await notes(dir)).filter((note) => note.endsWith('begins'))).toEqual(['start begins', 'middle begins', 'alone begins', 'end begins']);
  });

  test('gives each `single` check the run to itself, after the numbered waves', async () => {
    const dir = await project(checks({ one: noted('one', 'single', 'sleep 0.1'), two: noted('two', 'single', 'sleep 0.1'), many: noted('many', 1) }));
    await run(dir, ['--concurrency', '4']);
    const lines = await notes(dir);
    expect(lines.slice(0, 2)).toEqual(['many begins', 'many ends']);
    expect(lines).toHaveLength(6);
    expect(overlaps(lines)).toEqual([]);
  });

  test('lets checks of one wave run side by side', async () => {
    const dir = await project(checks({ one: sh(`: > one; ${until('two')}`), two: sh(`: > two; ${until('one')}`) }));
    expect((await run(dir, ['--concurrency', '2'])).code).toBe(0);
  });

  test('is one at a time under --concurrency 1', async () => {
    const dir = await project(checks({ one: noted('one', 1, 'sleep 0.1'), two: noted('two', 1, 'sleep 0.1') }));
    await run(dir, ['--concurrency', '1']);
    const lines = await notes(dir);
    expect(lines).toHaveLength(4);
    expect(overlaps(lines)).toEqual([]);
  });
});

describe('the order checks are listed in', () => {
  test("is the config's within a wave, whichever ended first", async () => {
    const dir = await project(checks({ slow: sh(until('done')), quick: sh(': > done') }));
    expect((await run(dir, ['--concurrency', '2'])).code).toBe(0);
    expect(ranIn(await summaryOf(dir))).toEqual(['slow', 'quick']);
  });

  test('is by wave across waves, wherever the config has them', async () => {
    const dir = await project(checks({ end: sh('true', { order: 'last' }), two: sh('true', { order: 2 }), one: sh('true', { order: 1 }), start: sh('true', { order: 'first' }) }));
    await run(dir);
    expect(ranIn(await summaryOf(dir))).toEqual(['start', 'one', 'two', 'end']);
  });
});

describe('--bail', () => {
  test('starts nothing after the first red check', async () => {
    const dir = await project(checks({ broken: sh('exit 1', { order: 1 }), later: sh(': > reached', { order: 2 }) }));
    expect((await run(dir, ['--bail'])).code).toBe(1);
    expect(existsSync(join(dir, 'reached'))).toBe(false);
    expect(ranIn(await summaryOf(dir))).toEqual(['broken']);
  });

  test('takes one check at a time, whatever --concurrency asks for, and says so', async () => {
    const dir = await project(checks({ one: noted('one', 1, 'sleep 0.1'), two: noted('two', 1, 'sleep 0.1') }));
    const { stderr } = await run(dir, ['--bail', '--concurrency', '2']);
    const lines = await notes(dir);
    expect(lines).toHaveLength(4);
    expect(overlaps(lines)).toEqual([]);
    expect(stderr).toContain('--concurrency ignored under --bail');
  });
});
