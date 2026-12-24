/**
 * The spawn environment a check runs with (R6.4): the variables its pack sets
 * over the user's own, so no launcher downloads a toolchain, a module or a
 * crate on a check's behalf (D14). A pack's variables apply to every check of
 * that pack that spawns, a target's custom checks included, and they come from
 * the pack's own data in `PACKS`, so a new pack is a new row here, not a new
 * branch.
 *
 * A check whose tool needs the network, an advisory scan, runs without the
 * variables that block downloads and keeps the rest. And when a tool fails
 * because one of those variables stopped it, the message it prints names the
 * variable but not the way out, so a red check gets one line that does.
 */

import { PACKS } from '../packs/index.js';

/**
 * The variables that stop a tool reaching the network, which a check whose
 * adapter is marked `network: true` runs without. The others a pack sets, the
 * ones that pin a toolchain or switch off an install, it keeps.
 */
const NETWORK_BLOCKING: ReadonlySet<string> = new Set(['GOPROXY', 'CARGO_NET_OFFLINE', 'PIP_NO_INDEX', 'UV_OFFLINE']);

/**
 * The variables a check of `pack` spawns with, over the user's own: the
 * pack's `env`, less the network-blocking ones when `network` is set. A check
 * with no pack, every check in a repo without targets, sets none.
 */
export function packEnv(pack: string | undefined, network = false): Readonly<Record<string, string>> {
  const env = (pack === undefined ? undefined : Object.values(PACKS).find((p) => p.name === pack)?.env) ?? {};
  return network ? Object.fromEntries(Object.entries(env).filter(([name]) => !NETWORK_BLOCKING.has(name))) : env;
}

/**
 * What a tool prints when a piece of its setup is missing, and the line a red
 * check prints beneath its status to say what to do, from what the message
 * matched. The tool's own message names the variable that blocked a download,
 * or the missing piece, not the command that provides it.
 */
const SETUP_HINTS: readonly { printed: RegExp; hint: (match: RegExpExecArray) => string }[] = [
  {
    // Go 1.27.2, a module missing from the module cache under GOPROXY=off.
    printed: /module lookup disabled by GOPROXY=off/,
    hint: () => 'a Go module is missing from the module cache, and checks never download one: run `go mod download` first',
  },
  {
    // rustup 1.29.1, under RUSTUP_AUTO_INSTALL=0, names the toolchain with its host.
    printed: /toolchain '([^']+)' is not installed/,
    hint: ([, toolchain = '']) => `the toolchain the repo pins isn't installed, and checks never install one: run \`rustup toolchain install ${toolchain}\` first`,
  },
  {
    // cargo 1.99.0, a crate missing from cargo's cache under CARGO_NET_OFFLINE.
    printed: /offline mode \(via `--offline`\)/,
    hint: () => "a crate is missing from cargo's cache, and checks never fetch one: run `cargo fetch` first",
  },
  {
    // uv 0.13.1, a `uv run` or `uv sync` that needs a package its cache lacks, under UV_OFFLINE.
    printed: /Network connectivity is disabled, but the requested data wasn't found in the cache/,
    hint: () => "a Python package is missing from uv's cache, and checks never download one: run `uv sync` first",
  },
  {
    // pnpm 11.28.5, `pnpm exec <tool>` where the project declares the tool and nothing installed it.
    printed: /ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL\]?\s+Command "([^"]+)" not found/,
    hint: ([, tool = '']) => `\`${tool}\` isn't in node_modules/.bin, and checks never install a tool: run \`pnpm install\` first`,
  },
  {
    // pnpm 11.28.5 on one line, and pnpm 12.14.0 wrapped as `Your current pnpm is\n  │ v12.14.0`: the
    // repo's `packageManager` or `devEngines.packageManager` names a pnpm this one doesn't satisfy.
    printed: /configured to use (\S+) of pnpm\. Your current pnpm is[\s│]*v(\d\S*)/,
    hint: ([, wanted = '', running = '']) =>
      `the repo pins pnpm ${wanted}, and pnpm ${running} refuses to run under that pin: switch to a pnpm it names (corepack or mise can), or change the pin`,
  },
  {
    // oxlint, type-aware (`--type-aware`, or `options.typeAware` in its config) with no tsgolint to run:
    // 1.87.0 prints `Failed to find tsgolint executable`, and 1.94.0, which also runs tsrs,
    // `Failed to find type-aware linter executable`.
    printed: /Failed to find (?:tsgolint|type-aware linter) executable/,
    hint: () =>
      "oxlint's type-aware rules need the oxlint-tsgolint package: install it, or turn type-aware linting off (`--type-aware` in the check's args, `options.typeAware` in .oxlintrc.json)",
  },
];

/**
 * The line a failed check prints to say what to do before it can pass, when
 * its output shows a piece of its setup missing, a variable that blocks
 * downloads among them, or `null`. The raw output is left as the tool wrote
 * it; this only reads it.
 */
export function setupHint(outcome: { stdout: string; stderr: string }): string | null {
  for (const { printed, hint } of SETUP_HINTS) {
    const match = printed.exec(outcome.stderr) ?? printed.exec(outcome.stdout);
    if (match !== null) return hint(match);
  }
  return null;
}

/**
 * The one line a failed outcome owes the terminal, when it owes one. A red
 * slot otherwise prints an excerpt of its output beneath its status line —
 * the whole of it is in `.check/` — but -1 (could not verify) means the tool
 * never reached a verdict, and the reader's next move (fix the network, raise the timeout)
 * depends on why. A built-in states its cause on a `check-<slot>:` line;
 * `spawnCheck` appends its `timed out after Ns` / `Failed to spawn` note
 * *last*, after whatever the tool managed to print. A tool that something else
 * killed owes its `signal`, then its last stderr line, which may say why. A tool
 * that exited on its own prints the move a pack's download block asks for, when
 * its output shows one stopped it, or a missing piece of its setup
 * ({@link setupHint}). Any other outcome prints nothing extra.
 */
export function failureLine(outcome: { ok: boolean; exit_code: number; signal?: string; stdout: string; stderr: string }): string | null {
  if (outcome.ok) return null;
  if (outcome.exit_code !== -1) return setupHint(outcome);
  const lines = outcome.stderr.split('\n').map((l) => l.trim()).filter(Boolean);
  const said = lines.find((l) => /^check-[a-z-]+: /.test(l)) ?? lines.at(-1) ?? null;
  if (outcome.signal === undefined) return said;
  return `killed by ${outcome.signal}${said === null ? '' : `; on stderr: ${said}`}`;
}
