/**
 * Agent hooks — the mechanical half of the agent contract.
 *
 * `init` and `checkride agent-setup` write a small registry of hooks into every
 * selected harness's config. The load-bearing one is the gate: it runs the
 * project's `check` script when the turn ends and refuses to let the agent
 * finish while the pipeline is red, so "exit 0 = done" becomes enforcement, not
 * just advice. It is opt-in (`DEFAULT_HOOKS` leaves it out): a repo asks for it
 * with `--hook` or `checkride hooks add`.
 *
 * This module is the harness-neutral half — which hooks exist, which harnesses a
 * repo wants, and the fan-out. Everything harness-shaped lives in a sibling:
 * `./claude.ts` and `./cursor.ts` own their config schemas, `./scripts.ts` owns
 * the generated scripts, and `../gate.ts` owns the verdict those scripts hand
 * back. Adding a third harness means one more sibling and one more entry in
 * `HARNESS_NAMES`, not a change here.
 *
 * The AGENTS.md stanza and the higher-level `agent-setup` command live in
 * `init.ts`, which imports the writers here — a single direction, so there is no
 * cycle.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { assertSeparate, workTree } from '../contain.js';
import { HARNESS_NAMES, type HarnessName } from '../gate.js';
import { readInside } from '../read.js';
import { CLAUDE_FILES, writeClaudeHooks } from './claude.js';
import { CURSOR_FILES, writeCursorHooks } from './cursor.js';
import type { HookFile } from './files.js';
import { type HarnessFiles, HOOK_NAMES, type HookName, type WriteOptions } from './harness.js';

export { HOOK_NAMES, type HookName };

/** The per-harness writers, keyed so the fan-out is a lookup, not a switch. */
const WRITERS: Record<HarnessName, (cwd: string, opts: WriteOptions) => Promise<HookFile[]>> = {
  claude: writeClaudeHooks,
  cursor: writeCursorHooks,
};

/** Where each harness's hooks sit. */
const FILES: Record<HarnessName, HarnessFiles> = {
  claude: CLAUDE_FILES,
  cursor: CURSOR_FILES,
};

/** The directory whose presence means a repo is already using that harness. */
const HARNESS_MARKER: Record<HarnessName, string> = {
  claude: '.claude',
  cursor: '.cursor',
};

/**
 * Which harnesses to wire up when `--harness` was not given.
 *
 * Claude Code is always included: it is the harness checkride was built against,
 * and writing its hooks into a repo that never opens Claude costs two ignored
 * files. Cursor is included only on evidence (`.cursor/` exists), because the
 * inverse — seeding `.cursor/` into every repo checkride touches — would put
 * config in front of people who never asked for it.
 */
export function detectHarnesses(cwd: string): HarnessName[] {
  return HARNESS_NAMES.filter((h) => h === 'claude' || existsSync(join(cwd, HARNESS_MARKER[h])));
}

/**
 * The scripts that a run for the `selected` harnesses may not write another
 * harness's version over: every one of a selected harness's, and those the
 * config of any other runs. The names are the same under `.claude` and
 * `.cursor`, so where one of the two is a link to the other, each pair is one
 * file, and it can speak only one harness's protocol.
 */
function scriptsToKeep(cwd: string, selected: readonly HarnessName[]): string[] {
  return HARNESS_NAMES.flatMap((h) => {
    const { configFile, scripts, retired = {} } = FILES[h];
    if (selected.includes(h)) return [...Object.values(scripts), ...Object.values(retired)];
    const config = readInside(workTree(cwd), join(cwd, configFile)) ?? '';
    return Object.values(scripts).filter((file) => config.includes(file));
  });
}

/**
 * Write or refresh the selected hooks for the selected harnesses (default:
 * detected) in `cwd`, and tear out any named in `remove`. With no `hooks`, each
 * harness gets `DEFAULT_HOOKS` plus whatever it already carries, so a new repo
 * starts without the gate and one that opted in keeps it refreshed. Every write
 * is idempotent — a second run reports `changed: false` per file — and `dryRun`
 * computes the result without writing. `top` is the root of the repo `cwd` is
 * part of, itself when omitted, whose package manager and pins the hooks run
 * checkride through.
 *
 * Removal is how a hook goes away *after the fact*: unselecting one with
 * `hooks` only declines to refresh it, which leaves an already-installed gate
 * firing. The two compose — `{ hooks: [], remove: ['gate'] }` removes the gate
 * and leaves everything else exactly as it stands.
 */
export async function writeHooks(
  cwd: string,
  opts: {
    top?: string;
    dryRun?: boolean;
    hooks?: readonly HookName[];
    remove?: readonly HookName[];
    harnesses?: readonly HarnessName[];
  } = {},
): Promise<{ files: HookFile[] }> {
  const harnesses = opts.harnesses ?? detectHarnesses(cwd);
  const write: WriteOptions = {
    ...(opts.top === undefined ? {} : { top: opts.top }),
    ...(opts.remove ? { remove: opts.remove } : {}),
    ...(opts.hooks ? { hooks: opts.hooks } : {}),
    dryRun: opts.dryRun ?? false,
  };
  // Check every destination before the first harness updates its registration.
  const planned = (await Promise.all(harnesses.map((h) => WRITERS[h](cwd, { ...write, dryRun: true })))).flat();
  assertSeparate(cwd, planned.map((file) => file.path), scriptsToKeep(cwd, harnesses));
  if (write.dryRun === true) return { files: planned };
  // Concurrent: no two harnesses share a path, and `Promise.all` keeps the
  // reported order tied to the selection rather than to who finished first.
  const perHarness = await Promise.all(harnesses.map((h) => WRITERS[h](cwd, write)));
  return { files: perHarness.flat() };
}
