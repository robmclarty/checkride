/**
 * Reading a file that may not be there. Nearly every file checkride reads in a
 * repo is optional, a pin file, a manifest, a tool's own config, and one that
 * can't be read answers as one that isn't there. A module that has to tell the
 * two apart, or say why a read failed, reads the file itself.
 */

import { lstatSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

import type { Root } from './contain.js';
import { locatedSync } from './contain.js';

/** An optional repo file, only where it resolves inside the tree. Never open a pipe as a config file. */
export function readInside(root: Root, path: string): string | null {
  const at = locatedSync(root, path);
  if (typeof at !== 'object') return null;
  try {
    return lstatSync(at.inside).isFile() ? readText(at.inside) : null;
  } catch {
    return null;
  }
}

/** The text of the file at `path`, or `null` when it can't be read. */
export function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** {@link readText}, without blocking. */
export async function readTextAsync(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}
