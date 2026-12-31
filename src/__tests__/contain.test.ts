/**
 * The containment rule (`../contain.ts`): where a path really is, against a
 * repository root, learned without touching anything outside that root.
 *
 * `node:fs` is a recording stand-in here, so each case can show the walk
 * asked the disk about paths inside the repository alone.
 */

import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { forget, touched } from '../../test/helpers/fs-spy.js';
import type { Located, Root } from '../contain.js';
import { assertSeparate, assertUnlinked, locatedAsync, locatedSync, repoRoot, writablePath } from '../contain.js';

vi.mock('node:fs', async (original) => {
  const { spied } = await import('../../test/helpers/fs-spy.js');
  return spied(await original<typeof import('node:fs')>());
});
vi.mock('node:fs/promises', async (original) => {
  const { spied } = await import('../../test/helpers/fs-spy.js');
  return spied(await original<typeof import('node:fs/promises')>());
});

let parent: string;
let dir: string;
let real: string;
let outside: string;
let root: Root;

beforeEach(async () => {
  parent = await mkdtemp(join(tmpdir(), 'checkride-contain-'));
  dir = join(parent, 'repo');
  outside = join(parent, 'outside');
  await mkdir(join(dir, 'docs', 'voice'), { recursive: true });
  await mkdir(outside);
  await writeFile(join(dir, 'docs', 'voice', 'sample.md'), 'Prose.\n');
  await writeFile(join(outside, 'secret.md'), 'Nobody else\'s business.\n');
  real = await realpath(dir);
  root = repoRoot(dir);
  forget();
});
afterEach(async () => { await rm(parent, { recursive: true, force: true }); });

/** Both forms' answer for `path`, which must be one answer, and every path they asked the disk about. */
async function where(path: string): Promise<{ at: Located; asked: string[] }> {
  forget();
  const sync = locatedSync(root, path);
  const promised = await locatedAsync(root, path);
  expect(promised).toEqual(sync);
  return { at: sync, asked: touched().map((t) => t.path) };
}

/** True for a path the repository holds, in either spelling of its root. */
const inRepo = (path: string): boolean => path.startsWith(`${real}/`) || path === real || path.startsWith(`${dir}/`) || path === dir;

describe('where a command writes', () => {
  // The work tree is the boundary, and its `.git` is where the search for one stops.
  beforeEach(async () => {
    await mkdir(join(dir, '.git', 'hooks'), { recursive: true });
    await mkdir(join(dir, 'web'));
  });

  test('a file that is there, and one that is not yet, under either spelling of the root', () => {
    expect(writablePath(dir, 'docs/voice/sample.md')).toBe(join(real, 'docs', 'voice', 'sample.md'));
    expect(writablePath(dir, join(dir, 'new', 'out'))).toBe(join(real, 'new', 'out'));
    expect(writablePath(dir, join(real, 'other'))).toBe(join(real, 'other'));
    expect(writablePath(dir, 'docs', 'directory')).toBe(join(real, 'docs'));
  });

  test('a link that stays in the work tree is followed, and what does not exist yet comes after it', async () => {
    await symlink('docs', join(dir, 'also'));
    await symlink(join('voice', 'sample.md'), join(dir, 'docs', 'alias.md'));
    await symlink(join('..', 'docs', 'voice', 'sample.md'), join(dir, 'web', 'up.md'));
    expect(writablePath(dir, 'also/alias.md')).toBe(join(real, 'docs', 'voice', 'sample.md'));
    expect(writablePath(dir, 'also/new/deep.md')).toBe(join(real, 'docs', 'new', 'deep.md'));
    expect(writablePath(join(dir, 'web'), 'up.md')).toBe(join(real, 'docs', 'voice', 'sample.md'));
  });

  test('a link out of the work tree, into its .git or to nothing is refused with its fix, and nothing outside is touched', async () => {
    await symlink(outside, join(dir, 'linked'));
    await symlink(join('.git', 'hooks'), join(dir, 'hooks'));
    await symlink('gone', join(dir, 'dangling'));
    await symlink('loop', join(dir, 'loop'));
    forget();
    for (const path of ['linked/secret.md', 'linked/new/deep.md', 'linked']) {
      expect(() => writablePath(dir, path)).toThrow(`refusing to use ${path}: a symlink on the way leads outside the repository. Point it inside the repository, or replace it with a copy.`);
    }
    expect(() => writablePath(dir, 'hooks/pre-commit')).toThrow('a symlink on the way leads into .git');
    for (const path of ['dangling', 'dangling/new.md', 'loop']) {
      expect(() => writablePath(dir, path)).toThrow(/is a symlink to nothing\. Create what it names, or remove it\./);
    }
    expect(touched().filter((t) => !inRepo(t.path))).toEqual([]);
  });

  test('a path into .git that passes no link is the caller’s own choice', () => {
    expect(writablePath(dir, '.git/reports')).toBe(join(real, '.git', 'reports'));
  });

  test('refuses a path outside, a file in the middle, or the wrong kind of entry', () => {
    for (const path of ['../other', outside, 'docs/voice/sample.md/deeper', 'docs', '.']) {
      expect(() => writablePath(dir, path)).toThrow('refusing to use');
    }
    expect(() => writablePath(dir, 'docs/voice/sample.md', 'directory')).toThrow('expected a directory');
  });
});

describe('two files a link makes one', () => {
  beforeEach(async () => { await symlink(join('docs', 'voice', 'sample.md'), join(dir, 'alias.md')); });

  test('are refused together, naming both, and are fine apart', () => {
    expect(() => assertSeparate(dir, ['docs/voice/sample.md', 'other.md', 'alias.md'])).toThrow(
      'refusing to use alias.md: a symlink makes it the same file as docs/voice/sample.md. Give each a file of its own.',
    );
    expect(() => assertSeparate(dir, ['alias.md', 'other.md', 'alias.md'])).not.toThrow();
  });

  test('a file the command leaves alone counts, unless nothing could be written there', async () => {
    await symlink(outside, join(dir, 'linked'));
    expect(() => assertSeparate(dir, ['alias.md'], ['docs/voice/sample.md'])).toThrow('the same file as docs/voice/sample.md');
    expect(() => assertSeparate(dir, ['alias.md'], ['alias.md', 'linked/secret.md', 'other.md'])).not.toThrow();
    expect(() => assertSeparate(dir, ['linked/secret.md'], [])).toThrow('outside the repository');
  });

  test('neither has to exist yet', async () => {
    await symlink('docs', join(dir, 'also'));
    expect(() => assertSeparate(dir, ['docs/new.md', 'also/new.md'])).toThrow('refusing to use also/new.md');
  });
});

describe('a directory whose entries are deleted and replaced by name', () => {
  test('allows regular files and new directories, under either spelling of the root', () => {
    for (const path of ['docs/voice/sample.md', join(dir, 'new', 'out'), join(real, 'other')]) {
      expect(() => assertUnlinked(dir, path)).not.toThrow();
    }
  });

  test('refuses links at any depth, even inside or dangling', async () => {
    await symlink(outside, join(dir, 'linked'));
    await symlink('missing', join(dir, 'dangling'));
    await symlink('docs', join(dir, 'also'));
    forget();
    for (const path of ['linked/secret.md', 'dangling', 'also/new']) {
      expect(() => assertUnlinked(dir, path)).toThrow(/is a symlink\. Remove it, or replace it with a copy\.$/);
    }
    expect(touched().every((t) => inRepo(t.path))).toBe(true);
  });

  test('refuses a path outside, a file in the middle, or a directory as a file', () => {
    for (const path of ['../other', outside, 'docs/voice/sample.md/deeper', 'docs', '.']) {
      expect(() => assertUnlinked(dir, path)).toThrow('refusing to use');
    }
  });

  test('may be reached through a link itself', async () => {
    await symlink('docs', join(dir, 'also'));
    expect(() => assertUnlinked(join(dir, 'also'), join(dir, 'also', 'voice', 'sample.md'))).not.toThrow();
  });
});

describe('a path inside the repository', () => {
  test('a file is where it is, by its real path', async () => {
    const { at, asked } = await where(join(dir, 'docs', 'voice', 'sample.md'));
    expect(at).toEqual({ inside: join(real, 'docs', 'voice', 'sample.md') });
    // The stand-in records: each segment is asked about, once by each form, and nothing above the root is.
    expect([...new Set(asked)]).toEqual([join(real, 'docs'), join(real, 'docs', 'voice'), join(real, 'docs', 'voice', 'sample.md')]);
  });

  test('a relative path is read from the root as given', async () => {
    expect((await where('docs/voice')).at).toEqual({ inside: join(real, 'docs', 'voice') });
  });

  test('the root itself is inside it', async () => {
    expect((await where(dir)).at).toEqual({ inside: real });
    expect((await where('.')).at).toEqual({ inside: real });
    expect((await where(real)).at).toEqual({ inside: real });
  });

  test('a path that is not there is missing, and so is one below a file', async () => {
    expect((await where('docs/gone')).at).toBe('missing');
    expect((await where('docs/voice/sample.md/deeper')).at).toBe('missing');
  });

  test('a .. that stays inside is resolved as text', async () => {
    expect((await where('docs/../docs/voice')).at).toEqual({ inside: join(real, 'docs', 'voice') });
  });
});

describe('a symlink that stays inside', () => {
  test('to a file, by an absolute target in the spelling the root was given in', async () => {
    await symlink(join(dir, 'docs', 'voice', 'sample.md'), join(dir, 'alias.md'));
    expect((await where('alias.md')).at).toEqual({ inside: join(real, 'docs', 'voice', 'sample.md') });
  });

  test('to a file, by an absolute target in the real spelling', async () => {
    await symlink(join(real, 'docs', 'voice', 'sample.md'), join(dir, 'alias.md'));
    expect((await where('alias.md')).at).toEqual({ inside: join(real, 'docs', 'voice', 'sample.md') });
  });

  test('to a directory, by a relative target, with more of the path behind it', async () => {
    await symlink(join('docs', 'voice'), join(dir, 'v'));
    expect((await where('v/sample.md')).at).toEqual({ inside: join(real, 'docs', 'voice', 'sample.md') });
  });

  test('through a second link', async () => {
    await symlink('docs', join(dir, 'd'));
    await symlink(join('..', 'd', 'voice'), join(dir, 'docs', 'again'));
    expect((await where('docs/again/sample.md')).at).toEqual({ inside: join(real, 'docs', 'voice', 'sample.md') });
  });

  test('a parent segment in a link climbs from the directory an earlier link reached', async () => {
    await symlink('docs/voice', join(dir, 'v'));
    await symlink('v/../voice/sample.md', join(dir, 'sample'));
    expect((await where('sample')).at).toEqual({ inside: join(real, 'docs', 'voice', 'sample.md') });
  });

  test('to the root', async () => {
    await symlink('..', join(dir, 'docs', 'up'));
    expect((await where('docs/up')).at).toEqual({ inside: real });
    expect((await where('docs/up/docs/voice/sample.md')).at).toEqual({ inside: join(real, 'docs', 'voice', 'sample.md') });
  });

  test('to nothing is missing', async () => {
    await symlink('gone.md', join(dir, 'dangling.md'));
    expect((await where('dangling.md')).at).toBe('missing');
  });

  test('to itself is missing, and the walk ends', async () => {
    await symlink('loop', join(dir, 'loop'));
    expect((await where('loop')).at).toBe('missing');
  });
});

/** `path`'s answer, having asked the disk about nothing but the repository. */
async function outsideOf(path: string): Promise<Located> {
  const { at, asked } = await where(path);
  expect(asked.filter((p) => !inRepo(p))).toEqual([]);
  return at;
}

describe('a path that leaves the repository is outside, and nothing outside is touched', () => {
  test('an absolute path elsewhere', async () => {
    expect(await outsideOf(join(outside, 'secret.md'))).toBe('outside');
    expect((await where(join(outside, 'secret.md'))).asked).toEqual([]);
  });

  test('a relative path that climbs out', async () => {
    expect(await outsideOf('../outside/secret.md')).toBe('outside');
    expect(await outsideOf('docs/../../outside')).toBe('outside');
  });

  test.each([
    ['a file that exists', 'secret.md'],
    ['a file that does not', 'no-such-file.md'],
  ])('a link to %s outside: the same answer either way', async (_name, target) => {
    await symlink(join(outside, target), join(dir, 'linked.md'));
    expect(await outsideOf('linked.md')).toBe('outside');
  });

  test.each([
    ['a directory that exists', 'outside'],
    ['a directory that does not', 'no-such-directory'],
  ])('a path through a link to %s outside: the same answer either way', async (_name, target) => {
    await symlink(join('..', '..', target), join(dir, 'docs', 'vendor'));
    expect(await outsideOf('docs/vendor/secret.md')).toBe('outside');
    expect(await outsideOf('docs/vendor')).toBe('outside');
  });

  test('a link inside that leads to a link out', async () => {
    await symlink(outside, join(dir, 'docs', 'out'));
    await symlink(join('docs', 'out'), join(dir, 'hop'));
    expect(await outsideOf('hop/secret.md')).toBe('outside');
  });

  test.each(['relative', 'absolute'])('a %s link cannot hide a step above the repo after another link', async (form) => {
    await symlink('..', join(dir, 'docs', 'up'));
    const start = form === 'absolute' ? `${dir}/docs/` : 'docs/';
    await symlink(`${start}up/../outside/secret.md`, join(dir, 'hop'));
    expect(await outsideOf('hop')).toBe('outside');
  });

  test('a link to the parent of the repository', async () => {
    await symlink(join('..'), join(dir, 'up'));
    expect(await outsideOf('up/outside/secret.md')).toBe('outside');
    // Even the way back in: the parent is outside, and is never read to find the repo in it.
    expect(await outsideOf('up/repo/docs')).toBe('outside');
  });
});

test('a root that is not there is its own real path, and holds nothing', () => {
  const gone = repoRoot(join(parent, 'no-repo'));
  expect(gone.real).toBe(gone.given);
  expect(locatedSync(gone, 'x')).toBe('missing');
});
