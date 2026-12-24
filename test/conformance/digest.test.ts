/**
 * The digest, what an agent reads when a run is red: what failed, the start
 * of why, and which file holds the rest, held to a size whatever the checks
 * printed. It exists only when something failed.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, test } from 'vitest';

import { checks, project, read, run, sh, summaryOf, write } from './runner.js';

describe('the digest', () => {
  test('is written when a check failed and the run was asked for one, and at no other time', async () => {
    const dir = await project(checks({ words: sh('[ ! -e broken ]') }));
    await run(dir, ['--digest']);
    expect(existsSync(join(dir, '.check/digest.md'))).toBe(false);
    await write(dir, 'broken', '');
    await run(dir);
    expect(existsSync(join(dir, '.check/digest.md'))).toBe(false);
    const { stderr } = await run(dir, ['--digest']);
    expect(existsSync(join(dir, '.check/digest.md'))).toBe(true);
    expect(stderr).toContain('\ndigest: .check/digest.md\n');
  });

  test('of an earlier red run is gone after a green one', async () => {
    const dir = await project(checks({ words: sh('[ -e mended ]') }));
    await run(dir, ['--digest']);
    expect(existsSync(join(dir, '.check/digest.md'))).toBe(true);
    await write(dir, 'mended', '');
    await run(dir, ['--digest']);
    expect(existsSync(join(dir, '.check/digest.md'))).toBe(false);
  });

  test('is the same text in its file, in the summary, and last of all on stderr', async () => {
    const dir = await project(checks({ broken: sh('echo why; exit 1') }));
    const { stderr } = await run(dir, ['--digest']);
    const text = await read(dir, '.check/digest.md');
    expect((await summaryOf(dir)).digest).toBe(text);
    expect(stderr.trimEnd().endsWith(text.trimEnd())).toBe(true);
  });

  test('is in the summary and its file alone under --json', async () => {
    const dir = await project(checks({ broken: sh('echo why; exit 1') }));
    const { stdout, stderr } = await run(dir, ['--digest', '--json']);
    expect(stderr).toBe('');
    expect(JSON.parse(stdout)).toMatchObject({ digest: await read(dir, '.check/digest.md') });
  });

  test('has each red check, the end of what it printed and the file with the rest, and no green one', async () => {
    const dir = await project(checks({ calm: sh('echo not a word'), broken: sh('echo this is why; exit 1'), worse: sh('echo that is why >&2; exit 2') }));
    await run(dir, ['--digest']);
    const text = await read(dir, '.check/digest.md');
    for (const words of ['## broken', 'this is why', '.check/broken.stdout.txt', '## worse', 'that is why', '.check/worse.stderr.txt']) expect(text).toContain(words);
    expect(text).not.toContain('calm');
    expect(text).not.toContain('not a word');
  });

  test('is never over 8,000 bytes, however much failed', async () => {
    const loud = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`check-${i}`, sh(`for i in $(seq 1 40); do printf '%0150d é\\n' $i; done; exit 1`)]));
    const dir = await project(checks(loud));
    await run(dir, ['--digest']);
    expect(Buffer.byteLength(await read(dir, '.check/digest.md'))).toBeLessThanOrEqual(8000);
  });
});
