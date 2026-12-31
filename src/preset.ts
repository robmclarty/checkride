/**
 * Resolve JSON presets without asking Node's module loader to search the
 * host. Even resolving a package name can open a package.json above the
 * checkout, or through a link in node_modules, before it returns a path.
 * Every candidate here goes through the config chain's containment check.
 */

import { lstatSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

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

/** Resolve the nearest installed copy inside the tree. An exports map limits which files it offers. */
export function presetFile(from: string, spec: string, file: boolean, top: string, locate: Locate): string | null {
  if (file) return pathPreset(resolve(dirname(from), spec), locate);
  const pkg = packageName(spec);
  if (pkg === null) return null;
  for (const dir of dirsUpTo(dirname(from), top)) {
    const root = locate(join(dir, 'node_modules', pkg.name));
    if (root === null) continue;
    const map = manifest(root, locate)['exports'];
    if (map === undefined || map === null) return pathPreset(join(root, pkg.key), locate);
    const path = exported(map, pkg.key);
    if (!path?.startsWith('./') || path.split('/').includes('..')) return null;
    const target = locate(join(root, path));
    return regular(target) ? target : null;
  }
  return null;
}
