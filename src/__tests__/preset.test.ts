/**
 * A preset from a package under Yarn's Plug'n'Play: which maps are asked for
 * it, and what a config may read where they point. The map here stands in for
 * Yarn's, and an archive is a folder with an archive's name, which is how
 * Yarn's `fs` shows one. `test/e2e/pm-quartet.e2e.test.ts` runs a real Yarn.
 */

import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { loadConfig } from '../config.js';
import { yarnPackage } from '../preset.js';

// Yarn shows each archive itself as a regular file, and its contents as a
// directory. Ordinary folders ending in .zip keep their real type.
const archives = vi.hoisted(() => new Set<string>());
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    lstatSync: (path: string, ...args: unknown[]) => archives.has(path) ? { isFile: () => true } : Reflect.apply(fs.lstatSync, fs, [path, ...args]),
  };
});

/** Where one of Yarn's packages is: the path Yarn gives for it, and the folder its files are in, if that's another. */
type Placed = { at: string; real?: string; soft?: boolean };

/** What Yarn says of a package that whoever asks for it doesn't depend on. */
const UNDECLARED = "Your application tried to access it, but it isn't declared in your dependencies";

describe("a package Yarn's Plug'n'Play keeps", () => {
  let tree: string;
  let repo: string;
  /** Every path Yarn was asked for a map of. */
  let asked: string[];

  beforeEach(async () => {
    tree = realpathSync(await mkdtemp(join(tmpdir(), 'checkride-yarn-')));
    repo = join(tree, 'repo');
    asked = [];
    await put({ 'repo/.pnp.cjs': 'throw new Error("run");\n' });
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    archives.clear();
    Reflect.deleteProperty(Module, 'findPnpApi');
    await rm(tree, { recursive: true, force: true });
  });

  /** Write each file at its path below `tree`, a value that isn't text as JSON. */
  async function put(files: Record<string, unknown>): Promise<void> {
    await Promise.all(Object.entries(files).map(async ([file, content]) => {
      await mkdir(dirname(join(tree, file)), { recursive: true });
      await writeFile(join(tree, file), typeof content === 'string' ? content : JSON.stringify(content));
    }));
  }

  /**
   * Start this process as Yarn does, with the map at `map` loaded and named by
   * `options` in `NODE_OPTIONS`. The map covers the project it sits in, and
   * `packages`: what each folder's files depend on, by name.
   */
  function yarn(packages: Record<string, Record<string, Placed>>, map: string = join(repo, '.pnp.cjs'), options: string = `--require ${map}`): void {
    vi.stubEnv('NODE_OPTIONS', options);
    const placed = Object.values(packages).flatMap((each) => Object.values(each));
    const covers = (path: string): boolean => [dirname(map), ...placed.map(({ at }) => at)].some((dir) => path.startsWith(`${dir}/`));
    const api = {
      findPackageLocator: (path: string) => (covers(path) ? { path } : null),
      getPackageInformation: ({ path }: { path: string }) => ({ linkType: placed.find(({ at }) => path.startsWith(`${at}/`))?.soft ? 'SOFT' : 'HARD' }),
      resolveToUnqualified: (name: string, issuer: string) => {
        const at = Object.entries(packages).find(([dir, uses]) => issuer.startsWith(`${dir}/`) && name in uses)?.[1][name]?.at;
        if (at === undefined) throw new Error(UNDECLARED);
        return at;
      },
      resolveVirtual: (path: string) => placed.find(({ at }) => at === path)?.real ?? null,
    };
    Reflect.set(Module, 'findPnpApi', (path: string) => (asked.push(path), path === map ? api : null));
  }

  /** The folder of package `name` in its archive, in a cache outside the repo. */
  function cached(name: string): string {
    const archive = join(tree, `cache/${name}-npm-1.0.0.zip`);
    archives.add(archive);
    return join(archive, 'node_modules', name);
  }

  test('is read from its archive outside the repo, with its own files and the packages it depends on', async () => {
    // A package with peers has a path of its own for each project that uses it, and its dependencies are known from that path alone.
    const virtual = join(repo, '.yarn/__virtual__/p-1/node_modules/p');
    yarn({ [virtual]: { q: { at: cached('q') } }, [repo]: { p: { at: virtual, real: cached('p') } } });
    await put({
      'repo/checkride.config.json': { extends: 'p', checks: { lint: 'biome' } },
      'cache/p-npm-1.0.0.zip/node_modules/p/package.json': { name: 'p', main: './presets/base.json' },
      'cache/p-npm-1.0.0.zip/node_modules/p/presets/base.json': { extends: ['../strict', 'q/style'], checks: { spell: false } },
      'cache/p-npm-1.0.0.zip/node_modules/p/strict.json': { checks: { docs: false, spell: 'cspell' } },
      'cache/q-npm-1.0.0.zip/node_modules/q/package.json': { name: 'q', exports: { './style': './style.json' } },
      'cache/q-npm-1.0.0.zip/node_modules/q/style.json': { checks: { links: false } },
    });
    expect(loadConfig(repo)).toEqual({ checks: { docs: false, spell: false, links: false, lint: 'biome' } });
  });

  test('is read from a folder of the repo, where Yarn unplugs a package or a workspace is', async () => {
    const at = join(repo, 'packages/p');
    yarn({ [repo]: { p: { at } } });
    await put({ 'repo/checkride.config.json': { extends: 'p/base' }, 'repo/packages/p/package.json': { name: 'p' }, 'repo/packages/p/base.json': { checks: { docs: false } } });
    expect(loadConfig(repo)).toEqual({ checks: { docs: false } });
  });

  test.each([false, true])('a relative preset back in the root workspace uses its own dependencies (virtual: %s)', async (virtual) => {
    const dir = join(repo, 'packages/p');
    const at = virtual ? join(repo, '.yarn/__virtual__/p-1/node_modules/p') : dir;
    yarn({ [at]: { q: { at: join(repo, 'other') } }, [repo]: { p: { at, real: dir }, q: { at: join(repo, 'packages/q') } } });
    await put({
      'repo/checkride.config.json': { extends: 'p/base' },
      'repo/packages/p/base.json': { extends: '../../shared.json' },
      'repo/shared.json': { extends: 'q/base' },
      'repo/packages/q/base.json': { checks: { docs: false } },
      'repo/other/base.json': { checks: { links: false } },
    });
    expect(loadConfig(repo)).toEqual({ checks: { docs: false } });
  });

  test.each([
    ['a file beside the archive', { extends: '../../../secret.json' }],
    ['a file of the user’s, by its whole path', { extends: '/etc/hosts' }],
  ])('may name no file outside its own archive: %s', async (_, base) => {
    yarn({ [repo]: { p: { at: cached('p') } } });
    await put({
      'repo/checkride.config.json': { extends: 'p' },
      'cache/p-npm-1.0.0.zip/node_modules/p/package.json': { name: 'p', main: 'base.json' },
      'cache/p-npm-1.0.0.zip/node_modules/p/base.json': base,
      'cache/secret.json': { checks: { docs: false } },
    });
    expect(() => loadConfig(repo)).toThrow(/resolves outside the repository, where checkride reads no config/);
  });

  test('is refused where Yarn links to a folder outside the repo, which is no archive', async () => {
    yarn({ [repo]: { p: { at: join(tree, 'theirs/p') } } });
    await put({ 'repo/checkride.config.json': { extends: 'p' }, 'theirs/p/package.json': { name: 'p', main: 'base.json' }, 'theirs/p/base.json': {} });
    expect(() => loadConfig(repo)).toThrow(/extends "p" .* resolves outside the repository/);
  });

  test.each(['a folder ending in .zip', 'a portal to an archive'])('refuses %s outside the repo', async (kind) => {
    const soft = kind.startsWith('a portal');
    const at = soft ? cached('p') : join(tree, 'cache/p-npm-1.0.0.zip/node_modules/p');
    yarn({ [repo]: { p: { at, soft } } });
    await put({
      'repo/checkride.config.json': { extends: 'p/base' },
      'cache/p-npm-1.0.0.zip/node_modules/p/base.json': { checks: { docs: false } },
    });
    expect(() => loadConfig(repo)).toThrow(/extends "p\/base" .* resolves outside the repository/);
  });

  test('says why when the config doesn’t depend on it, as Yarn does', async () => {
    yarn({});
    await put({ 'repo/checkride.config.json': { extends: 'p' } });
    expect(() => loadConfig(repo)).toThrow(`cannot resolve extends "p" (in checkride.config.json): ${UNDECLARED}`);
  });

  // `findPnpApi` runs the nearest map it hasn't, and a map is a script of the repo's own.
  test('is looked up in no map that Yarn didn’t load, and the error says how to have it loaded', async () => {
    yarn({ [repo]: { p: { at: cached('p') } } });
    vi.stubEnv('NODE_OPTIONS', '--max-old-space-size=4096');
    await put({ 'repo/yarn.lock': '', 'repo/checkride.config.json': { extends: 'p' } });
    expect(() => loadConfig(repo)).toThrow(/cannot resolve extends "p" .*: Yarn's Plug'n'Play keeps this repo's packages, .* run it as `yarn checkride`/);
    expect(asked).toEqual([]);
  });

  test('never follows a marker outside the work tree to decide whether to suggest Yarn', async () => {
    await put({ 'repo/yarn.lock': '', 'repo/checkride.config.json': { extends: 'p' } });
    await rm(join(repo, '.pnp.cjs'));
    await symlink('../sibling', join(repo, '.pnp.cjs'));
    const problem = 'cannot resolve extends "p" (in checkride.config.json): file not found';
    expect(() => loadConfig(repo)).toThrow(problem);
    await put({ sibling: '' });
    expect(() => loadConfig(repo)).toThrow(problem);
  });

  test('a stale map after switching to npm is no reason to suggest Yarn', async () => {
    await put({ 'repo/package-lock.json': {}, 'repo/checkride.config.json': { extends: 'p' } });
    expect(() => loadConfig(repo)).toThrow('cannot resolve extends "p" (in checkride.config.json): file not found');
  });

  test.each(['./p.json', 'p/../..'])('is not what "%s" names, so Yarn has no part in its error', async (spec) => {
    yarn({}, join(tree, 'other/.pnp.cjs'));
    await put({ 'repo/checkride.config.json': { extends: spec } });
    expect(() => loadConfig(repo)).toThrow(`cannot resolve extends "${spec}" (in checkride.config.json): file not found`);
  });

  test('is looked for in node_modules when the map Yarn loaded is another project’s', async () => {
    const map = join(tree, 'other/.pnp.cjs');
    yarn({}, map);
    await put({ 'repo/checkride.config.json': { extends: 'p' }, 'repo/node_modules/p/package.json': { main: 'base.json' }, 'repo/node_modules/p/base.json': { checks: { docs: false } } });
    expect(loadConfig(repo)).toEqual({ checks: { docs: false } });
    expect(asked).toEqual([map]);
  });

  test.each([
    ['alone', (map: string) => `--require ${map}`],
    ['before its loader', (map: string) => `--require ${map} --experimental-loader file://${map.replace('.cjs', '.loader.mjs')}`],
    ['after the user’s own options', (map: string) => `--max-old-space-size=4096 --require ./setup.cjs --require ${map}`],
  ])('is found by the map NODE_OPTIONS names, %s', (_, options) => {
    const map = join(repo, '.pnp.cjs');
    yarn({ [repo]: { p: { at: cached('p') } } }, map, options(map));
    expect(yarnPackage(join(repo, 'checkride.config.json'), 'p/strict.json')).toEqual({
      key: './strict.json', dir: cached('p'), archive: join(tree, 'cache/p-npm-1.0.0.zip'), issuer: join(cached('p'), 'package.json'),
    });
    expect(asked).toEqual([map]);
  });

  test('is found by a map whose path holds a space, which Yarn quotes', async () => {
    const map = join(tree, 'my "own" repo/.pnp.cjs');
    await put({ 'my "own" repo/.pnp.cjs': '' });
    yarn({ [dirname(map)]: { p: { at: cached('p') } } }, map, `--require ${JSON.stringify(map)}`);
    expect(yarnPackage(join(dirname(map), 'checkride.config.json'), 'p')).toMatchObject({ key: '.', dir: cached('p') });
  });
});
