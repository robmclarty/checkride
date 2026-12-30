/**
 * Exec-prefix translation.
 *
 * The adapter registry keeps its canonical `pnpm exec <tool>` / `pnpm run
 * <script>` form; this is the single seam that rewrites that prefix for
 * whichever package manager a repo actually uses. Only the `pnpm exec` and `pnpm
 * run` prefixes are translated — `pnpm audit`, custom-check commands, and
 * built-ins pass through untouched. Under pnpm itself the prefix is unchanged
 * and only {@link VERIFY_DEPS_OFF} is prepended.
 */

import type { PackageManager } from './package-manager.js';

/**
 * What each non-pnpm PM uses in place of `pnpm exec`, and the flags that ride
 * along. `--no-install` is load-bearing: `npx` and `bunx` otherwise fetch a
 * missing tool from the registry and run it, and a check has no TTY to be
 * prompted through — so the gate would silently execute an unpinned `latest`.
 * It bounds the download, not every fallback: a copy already in the launcher's
 * global cache still runs (see `docs/tools.md` §Package managers). `yarn`
 * neither auto-installs nor accepts the flag.
 */
const EXEC: Record<Exclude<PackageManager, 'pnpm'>, { command: string; flags: readonly string[] }> = {
  npm: { command: 'npx', flags: ['--no-install'] },
  yarn: { command: 'yarn', flags: [] },
  bun: { command: 'bunx', flags: ['--no-install'] },
};

/**
 * Keeps pnpm's dependency-check narration (`Already up to date`) off **stdout**,
 * where it would land in front of a tool's JSON and make it unparseable.
 *
 * This exact spelling, in this position, is the only form that works — not
 * `--silent`, not the environment variable, and not after `exec`. Applied to
 * every supported pnpm rather than version-gated. The full account, including
 * the failure that found it, is in `docs/tools.md` §Launcher quirks; read it
 * before touching this line.
 */
const VERIFY_DEPS_OFF = '--config.verify-deps-before-run=false';

/**
 * Keeps the lines yarn 1 prints above and below a command's output off
 * **stdout**, where they would wrap its JSON. Later yarns print none, and take
 * `--silent` for yarn 1's sake, though only after `run`: `yarn --silent <tool>`
 * is an error there.
 */
const YARN_QUIET: readonly string[] = ['run', '--silent'];

/**
 * Rewrite a canonical `pnpm exec <tool> …` or `pnpm run <script>` invocation for
 * `pm`. Anything that is not one of those prefixes (a `pnpm audit`, a custom
 * check's own command, a built-in) is returned unchanged, and so is every
 * invocation under `pnpm` itself — the default stays exactly as it was.
 *
 * `exec` swaps the launcher, drops the keyword, and prepends the launcher's own
 * flags (`pnpm exec oxlint` → `npx --no-install oxlint`); `run` keeps its
 * keyword and only swaps the launcher, since all four package managers spell it
 * `<pm> run <script>` (`pnpm run build` → `npm run build`). Under pnpm the
 * invocation is unchanged but for `VERIFY_DEPS_OFF`, which keeps pnpm's
 * dependency-check narration off the tool's stdout.
 */
export function translateExec(
  command: string,
  args: readonly string[],
  pm: PackageManager,
): { command: string; args: string[] } {
  if (command !== 'pnpm') return { command, args: [...args] };
  if (pm === 'pnpm') return { command, args: quieted(args) };
  // Drop 'exec'; keep <tool> and its arguments, for example `npx --no-install oxlint --type-aware`.
  if (args[0] === 'exec') return { command: EXEC[pm].command, args: [...EXEC[pm].flags, ...args.slice(1)] };
  // `<pm> run <script>` is universal, but npm hands a script only the flags after a `--`.
  if (args[0] === 'run') {
    const own = pm === 'npm' && args.length > 2 && !args.includes('--') ? ['--'] : [];
    return { command: pm, args: [...args.slice(0, 2), ...own, ...args.slice(2)] };
  }
  return { command, args: [...args] };
}

/**
 * How `pm` invokes a package.json script, as a command line.
 *
 * Bare `pnpm <script>` is pnpm's own shorthand and the form checkride's docs
 * use; the other three need the `run` keyword, and not merely for tidiness —
 * `npm check` is not a command at all, and `yarn check` resolves to Yarn 1's
 * built-in integrity checker rather than the repo's script, so both fail in a
 * way that looks like checkride is broken. `<pm> run <script>` is correct
 * everywhere, which is why it is the fallback for all of them.
 */
export function runScript(pm: PackageManager, script: string): string {
  return pm === 'pnpm' ? `${pm} ${script}` : `${pm} run ${script}`;
}

/**
 * A canonical `pnpm exec <tool> …` rendered as one command line for `pm`.
 *
 * `quiet` decides whether the flags that keep a package manager's own lines off
 * stdout, {@link VERIFY_DEPS_OFF} and {@link YARN_QUIET}, are in the rendered
 * string, and the two callers want opposite answers. A generated script whose
 * stdout a harness parses needs them, or those lines land around the JSON.
 * Prose — the AGENTS.md stanza, a doc — does not: nothing parses that output,
 * and a documented command carrying `--config.verify-deps-before-run=false` is
 * a line nobody wants to retype. `npx` and `bunx` print nothing of their own.
 */
export function execCommand(pm: PackageManager, args: readonly string[], opts: { quiet?: boolean } = {}): string {
  const translated = translateExec('pnpm', ['exec', ...args], pm);
  if (opts.quiet !== true) return [translated.command, ...translated.args.filter((a) => a !== VERIFY_DEPS_OFF)].join(' ');
  return [translated.command, ...(pm === 'yarn' ? YARN_QUIET : []), ...translated.args].join(' ');
}

/**
 * Prepend `VERIFY_DEPS_OFF` to the two pnpm subcommands that verify first.
 * `pnpm audit` and `pnpm pack` never do, so they are left exactly as written —
 * the flag is added where it changes something, not everywhere it is harmless.
 */
function quieted(args: readonly string[]): string[] {
  const verifies = args[0] === 'exec' || args[0] === 'run';
  return verifies ? [VERIFY_DEPS_OFF, ...args] : [...args];
}

/**
 * Can this adapter run under `pm`? Audit is package-manager-specific — its
 * flags and JSON shape don't port — so `pnpm audit` (the `security` slot) is
 * unavailable on a non-pnpm PM until a per-PM audit adapter lands. The
 * `pack` slot's built-in speaks only npm's and pnpm's `pack --dry-run --json`
 * (yarn/bun pack differently) — unavailable-until-adapter, same precedent.
 * Everything else is PM-agnostic once its exec prefix is translated.
 */
export function isAvailableUnder(command: string, args: readonly string[], pm: PackageManager): boolean {
  if (command === 'pnpm' && args[0] === 'audit') return pm === 'pnpm';
  if (command === 'pnpm' && args[0] === 'pack') return pm === 'pnpm' || pm === 'npm';
  return true;
}
