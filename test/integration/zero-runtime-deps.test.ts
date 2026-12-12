/**
 * The package installs nothing with it. `package.json` declares no
 * dependency of any kind that an install would fetch, and what ships imports
 * only Node's own modules, so adopting checkride adds one package to a
 * lockfile and no tree beneath it. The `schema` slot's three libraries are
 * the one exception in name: optional peers a repo installs for itself,
 * which `schema-libraries-stay-out.test.ts` keeps unimported.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { join, relative, sep } from 'node:path';

import { describe, expect, test } from 'vitest';

import { isRecord } from '../../src/json.js';
import { CHECKOUT } from '../helpers/schema-libraries.js';

/**
 * The specifier of an import or re-export statement that starts its line, or
 * closes a multi-line one, and of a dynamic `import()` or `require()` of a
 * literal. Anchored to the line's start so a scaffold's text, which sits in a
 * string, isn't read as this file's own import.
 */
const SPECIFIER = /^\s*(?:(?:import|export)\b[^'"\n]*?\bfrom\s*|\}\s*from\s*|import\s*)['"]([^'"]+)['"]|\b(?:import|require)\s*\(\s*['"]([^'"]+)['"]\s*\)/gm;

/** Every specifier `source` imports. */
function specifiers(source: string): string[] {
  return [...source.matchAll(SPECIFIER)].map((match) => match[1] ?? match[2] ?? '');
}

/** Whether `specifier` is a relative path or one of Node's own modules. */
function shipsWithNode(specifier: string): boolean {
  if (specifier.startsWith('.')) return true;
  return specifier.startsWith('node:') && builtinModules.includes(specifier.slice('node:'.length));
}

/** The shipped source files, as paths from the checkout's root. */
function shippedSources(): string[] {
  return readdirSync(join(CHECKOUT, 'src'), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => relative(CHECKOUT, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .filter((path) => !path.includes('/__tests__/'));
}

describe('the package has no runtime dependencies', () => {
  const manifest: unknown = JSON.parse(readFileSync(join(CHECKOUT, 'package.json'), 'utf8'));
  if (!isRecord(manifest)) throw new Error('package.json is not an object');

  test('package.json declares none an install would fetch', () => {
    for (const field of ['dependencies', 'optionalDependencies', 'bundledDependencies', 'bundleDependencies']) {
      expect(manifest[field], field).toBeUndefined();
    }
  });

  test('every peer it names is optional', () => {
    const peers = isRecord(manifest['peerDependencies']) ? Object.keys(manifest['peerDependencies']) : [];
    const meta = isRecord(manifest['peerDependenciesMeta']) ? manifest['peerDependenciesMeta'] : {};
    const required = peers.filter((name) => {
      const entry = meta[name];
      return !isRecord(entry) || entry['optional'] !== true;
    });
    expect(required).toEqual([]);
  });

  test('the pattern reads each form an import takes, and not a string that holds one', () => {
    expect(specifiers("import { a } from 'left-pad';")).toEqual(['left-pad']);
    expect(specifiers("import type { A } from 'left-pad';")).toEqual(['left-pad']);
    expect(specifiers("export { a } from 'left-pad';")).toEqual(['left-pad']);
    expect(specifiers("import {\n  a,\n} from 'left-pad';")).toEqual(['left-pad']);
    expect(specifiers("import 'left-pad';")).toEqual(['left-pad']);
    expect(specifiers("const m = await import('left-pad');")).toEqual(['left-pad']);
    expect(specifiers("const m = require('left-pad');")).toEqual(['left-pad']);
    expect(specifiers("  \"import { expect } from 'vitest';\",")).toEqual([]);
    expect(specifiers('const m = await import(path);')).toEqual([]);
  });

  test("no shipped source file imports anything but a relative path or one of Node's modules", () => {
    const sources = shippedSources();
    expect(sources.length).toBeGreaterThan(100);
    const foreign = sources.flatMap((file) =>
      specifiers(readFileSync(join(CHECKOUT, file), 'utf8'))
        .filter((specifier) => !shipsWithNode(specifier))
        .map((specifier) => `${file}: ${specifier}`),
    );
    expect(foreign).toEqual([]);
  });
});
