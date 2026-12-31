/**
 * Resolve JSON presets without asking Node's module loader to search the
 * host. Even resolving a package name can open a package.json above the
 * checkout, or through a link in node_modules, before it returns a path.
 * Every candidate here goes through the config chain's containment check.
 *
 * Yarn's Plug'n'Play writes no node_modules. It keeps each package in an
 * archive, by default in a cache in the user's home folder, and a map of them
 * at the project's root. There the package's name is looked up in the map
 * ({@link yarnPackage}), and its files are read from the archive as from any
 * other folder, since Yarn teaches Node's `fs` to look inside one.
 */

import { lstatSync } from 'node:fs';
import Module from 'node:module';
import { dirname, join, resolve } from 'node:path';

import { realPath } from './contain.js';
import { isRecord, parseRecord } from './json.js';
import { dirsUpTo } from './launch/index.js';
import { readText } from './read.js';

/** A candidate's real path, null if missing. A path outside the tree raises the config's own error. */
type Locate = (path: string) => string | null;

/** A bare package name, possibly scoped, and its optional subpath. */
function packageName(spec: string): { name: string; key: string } | null {
  const parts = spec.split('/');
  if (/[\\:%\0]/.test(spec) || parts.some((p) => !p || p === '.' || p === '..')) return null;
  const count = spec.startsWith('@') ? 2 : 1;
  if (parts.length < count) return null;
  return { name: parts.slice(0, count).join('/'), key: parts.length === count ? '.' : `./${parts.slice(count).join('/')}` };
}

/** Does `spec` name a package, or a file of one? */
export function namesPackage(spec: string): boolean {
  return packageName(spec) !== null;
}

/** The first applicable target of a require-style conditional export, including a fallback list. */
function exportTarget(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      const target = exportTarget(item);
      if (target !== null) return target;
    }
  }
  if (isRecord(value)) {
    for (const [condition, target] of Object.entries(value)) {
      if (['node', 'require', 'default', 'node-addons', 'module-sync'].includes(condition)) return exportTarget(target);
    }
  }
  return null;
}

/** An exact key wins, followed by the most specific subpath pattern. */
function exported(exports: unknown, key: string): string | null {
  if (!isRecord(exports) || !Object.keys(exports).some((k) => k.startsWith('.'))) return key === '.' ? exportTarget(exports) : null;
  if (Object.hasOwn(exports, key)) return exportTarget(exports[key]);
  return patternExport(exports, key);
}

/** Substitute the matched part only in the chosen pattern's target. */
function patternExport(exports: Record<string, unknown>, key: string): string | null {
  const patterns = Object.keys(exports).filter((k) => k.includes('*')).toSorted((a, b) => b.indexOf('*') - a.indexOf('*') || b.length - a.length);
  for (const pattern of patterns) {
    const [head = '', tail = ''] = pattern.split('*');
    if (!key.startsWith(head) || !key.endsWith(tail) || key.length <= head.length + tail.length) continue;
    const match = key.slice(head.length, key.length - tail.length);
    return exportTarget(exports[pattern])?.replaceAll('*', () => match) ?? null;
  }
  return null;
}

/** Never open a directory, device or pipe as a file. */
function regular(path: string | null): boolean {
  return path !== null && lstatSync(path).isFile();
}

/** Read a manifest only after both its package directory and its own entry were checked. */
function manifest(dir: string, locate: Locate): Record<string, unknown> {
  const file = locate(join(dir, 'package.json'));
  if (file === null) return {};
  const data = regular(file) ? parseRecord(readText(file)) : null;
  if (data === null) throw new Error(`invalid package manifest at ${file}`);
  return data;
}

/** Resolve a path or an unexported package entry, accepting extensionless JSON and directory presets. */
function pathPreset(path: string, locate: Locate, main = true): string | null {
  const here = locate(path);
  if (regular(here)) return here;
  const json = locate(`${path}.json`);
  if (regular(json)) return json;
  if (here === null || !lstatSync(here).isDirectory()) return null;
  const entry = main ? mainFile(here, locate) : null;
  if (entry !== null) return entry;
  const index = locate(join(here, 'index.json'));
  return regular(index) ? index : null;
}

/** A package's main entry can itself name a directory. Check its index once, even if main names its own directory. */
function mainFile(dir: string, locate: Locate): string | null {
  const entry = manifest(dir, locate)['main'];
  return typeof entry === 'string' && entry !== '' ? pathPreset(resolve(dir, entry), locate, false) : null;
}

/** The file `key` names in the package at `root`. An exports map limits which files it offers. */
export function packagePreset(root: string, key: string, locate: Locate): string | null {
  const map = manifest(root, locate)['exports'];
  if (map === undefined || map === null) return pathPreset(join(root, key), locate);
  const path = exported(map, key);
  if (!path?.startsWith('./') || path.split('/').includes('..')) return null;
  const target = locate(join(root, path));
  return regular(target) ? target : null;
}

/** Resolve a file, or the nearest installed copy of a package inside the tree. */
export function presetFile(from: string, spec: string, file: boolean, top: string, locate: Locate): string | null {
  if (file) return pathPreset(resolve(dirname(from), spec), locate);
  const pkg = packageName(spec);
  if (pkg === null) return null;
  for (const dir of dirsUpTo(realPath(dirname(from)), top)) {
    const root = locate(join(dir, 'node_modules', pkg.name));
    if (root !== null) return packagePreset(root, pkg.key, locate);
  }
  return null;
}

/** What is asked of Yarn's map: the package a path is part of, the folder of one it depends on, and where a virtual path really is. */
type YarnMap = {
  findPackageLocator: (path: string) => unknown;
  getPackageInformation?: (locator: unknown) => { linkType?: string } | null;
  resolveToUnqualified: (name: string, issuer: string, options: { considerBuiltins: boolean }) => string | null;
  resolveVirtual?: (path: string) => string | null;
};

function isYarnMap(value: unknown): value is YarnMap {
  return isRecord(value) && typeof value['findPackageLocator'] === 'function' && typeof value['resolveToUnqualified'] === 'function';
}

/** A map Yarn told this process to load before anything else. It quotes a path that holds a space, as JSON does. */
const PRELOADED = /--require\s+(?:("(?:[^"\\]|\\.)*\.pnp\.c?js")|(\S*\.pnp\.c?js))/g;

/**
 * The maps Yarn loaded into this process as it started it. A map is a script
 * of the repo's, and `findPnpApi` runs the nearest one it hasn't, so it is
 * asked only for those that ran before checkride did.
 */
function loadedMaps(): YarnMap[] {
  const find: unknown = Reflect.get(Module, 'findPnpApi');
  if (typeof find !== 'function') return [];
  const files = [...(process.env['NODE_OPTIONS'] ?? '').matchAll(PRELOADED)].map(([, quoted, plain]) => String(quoted === undefined ? plain : JSON.parse(quoted)));
  return files.map((file): unknown => find(realPath(file))).filter(isYarnMap);
}

/**
 * A package as Yarn's map places it: `key`, what its name leaves of the
 * `extends` entry; `dir`, the folder its files are in; `archive`, the one of
 * Yarn's that holds it and nothing else, or null for a folder on disk; and
 * `issuer`, the path to look its own dependencies up from, a virtual one where
 * it has peers.
 */
export type YarnPackage = { key: string; dir: string; archive: string | null; issuer: string };

/**
 * Only Yarn's own packages can open an archive outside the work tree. A
 * portal or link can name a folder ending in `.zip`, and an unplugged
 * package, though Yarn's own, lives in an ordinary folder. Ask about
 * ownership before touching anything at the path.
 */
function yarnArchive(map: YarnMap, issuer: string, dir: string): string | null {
  const archive = /^(.+\.zip)[\\/]node_modules[\\/]/.exec(dir)?.[1];
  if (archive === undefined) return null;
  const locator = map.findPackageLocator(issuer);
  if (locator === null || map.getPackageInformation?.(locator)?.linkType !== 'HARD') return null;
  return lstatSync(archive, { throwIfNoEntry: false })?.isFile() ? archive : null;
}

/** Where Yarn's Plug'n'Play puts the package `spec` names for the file `issuer`, or null where no loaded map covers that file. */
export function yarnPackage(issuer: string, spec: string): YarnPackage | null {
  const pkg = packageName(spec);
  const map = loadedMaps().find((each) => each.findPackageLocator(issuer) !== null);
  if (pkg === null || map === undefined) return null;
  const at = map.resolveToUnqualified(pkg.name, issuer, { considerBuiltins: false });
  if (at === null) return null;
  const dir = map.resolveVirtual?.(at) ?? at;
  const issuerFile = join(at, 'package.json');
  return { key: pkg.key, dir, archive: yarnArchive(map, issuerFile, dir), issuer: issuerFile };
}
