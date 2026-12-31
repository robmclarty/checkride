import { randomUUID } from 'node:crypto';
import { type FileHandle, mkdtemp, open, readdir, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { writeFileAtomic } from '../atomic.js';

vi.mock('node:crypto', { spy: true });

describe('writeFileAtomic', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-atomic-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  test('writes new content and leaves no temp sibling behind', async () => {
    const path = join(dir, 'summary.json');
    await writeFileAtomic(path, '{"ok":true}\n');
    expect(await readFile(path, 'utf8')).toBe('{"ok":true}\n');
    expect(await readdir(dir)).toEqual(['summary.json']);
  });

  test('writes bytes as they are, UTF-8 or not', async () => {
    const path = join(dir, 'lint.stdout.txt');
    await writeFileAtomic(path, Buffer.from([0x63, 0x61, 0x66, 0xE9]));
    expect(await readFile(path)).toEqual(Buffer.from([0x63, 0x61, 0x66, 0xE9]));
  });

  test('two writes of one path at once both finish, each on a temp file of its own', async () => {
    const target = join(dir, 'out.json');
    await Promise.all([writeFileAtomic(target, 'first'), writeFileAtomic(target, 'second')]);
    expect(['first', 'second']).toContain(await readFile(target, 'utf8'));
    expect(await readdir(dir)).toEqual(['out.json']);
  });

  test('replaces existing content in place', async () => {
    const path = join(dir, 'summary.json');
    await writeFile(path, 'old');
    await writeFileAtomic(path, 'new');
    expect(await readFile(path, 'utf8')).toBe('new');
    expect(await readdir(dir)).toEqual(['summary.json']);
  });

  test('a temp name already taken by a link is neither written through nor removed', async () => {
    const id = randomUUID();
    const tmp = join(dir, `.checkride-${id}.tmp`);
    const path = join(dir, 'settings.json');
    await writeFile(path, 'private');
    await symlink(path, tmp);
    vi.mocked(randomUUID).mockReturnValueOnce(id);
    await expect(writeFileAtomic(path, 'replacement')).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await readlink(tmp)).toBe(path);
    expect(await readFile(path, 'utf8')).toBe('private');
  });

  test('a replacement keeps a private file private and a script executable', async () => {
    const path = join(dir, 'private');
    await writeFile(path, 'old', { mode: 0o600 });
    await writeFileAtomic(path, 'new');
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    await writeFileAtomic(path, 'script', 0o700);
    expect((await stat(path)).mode & 0o777).toBe(0o700);
  });

  test('flushes the new content to disk before it takes the name', async () => {
    const path = join(dir, 'summary.json');
    await writeFile(path, 'old');
    const handle = await open(path);
    await handle.close();
    const readAtFlush: string[] = [];
    // Node's `writeFile` flushes through a file handle's `sync()`, which only the class's prototype gives a test to watch.
    const sync = vi.spyOn(Object.getPrototypeOf(handle) as FileHandle, 'sync').mockImplementation(async () => { readAtFlush.push(await readFile(path, 'utf8')); });
    await writeFileAtomic(path, 'new').finally(() => { sync.mockRestore(); });
    expect(readAtFlush).toEqual(['old']);
    expect(await readFile(path, 'utf8')).toBe('new');
  });

  test('once writes are held, the ones under way finish and no other starts', async () => {
    vi.resetModules(); // a copy of its own, as holding is for good
    const { holdWrites, writeFileAtomic: write } = await import('../atomic.js');
    void write(join(dir, 'under-way.json'), 'done');
    await holdWrites();
    expect(await readFile(join(dir, 'under-way.json'), 'utf8')).toBe('done');
    let settled = false;
    void write(join(dir, 'late.json'), 'never').finally(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 50));
    expect(settled).toBe(false);
    expect(await readdir(dir)).toEqual(['under-way.json']);
  });

  test('a failed write cleans up its temp file and leaves the target untouched', async () => {
    const path = join(dir, 'nested', 'summary.json'); // parent dir missing -> write fails
    await expect(writeFileAtomic(path, 'data')).rejects.toThrow();
    expect(await readdir(dir)).toEqual([]);
  });
});
