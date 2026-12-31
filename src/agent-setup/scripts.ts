/**
 * The hook scripts checkride generates into a consumer repo.
 *
 * checkride owns these files and overwrites them on every `agent-setup`/`init`,
 * so consumer customization belongs beside them, never in them. That is also why
 * the settings entry each harness gets is a stable one-liner invoking a script
 * rather than the behavior inline: a refresh rewrites the script freely without
 * ever clobbering an entry a human may have edited.
 *
 * **Every script here is one a harness's configuration could not express.** A
 * generated file in someone's repo is a standing cost — reviewed, kept in sync,
 * wondered about — so it is written only where config falls short. Claude Code
 * takes just the gate: its `protect` is a `permissions.deny` rule and its
 * `dirty` an inline command. Cursor, whose config is hooks and nothing else,
 * still takes all three. The gate is the one both need, because it alone has a
 * branch neither config can carry (see {@link gateTail}).
 */

import { posix } from 'node:path';

import { DIRTY_MARKER, GATE_RETRY_ENV, type HarnessName } from '../gate.js';
import type { EntryCommand, EntryLike } from '../launch/index.js';
import { runtime } from '../channel.js';
import { asEntry, entryCheckride, entryText } from '../launch/index.js';
import { SUITE_NAME_SOURCE } from '../suite.js';

/**
 * The repo root, however the calling harness spells it. Cursor sets
 * `CURSOR_PROJECT_DIR` (and `CLAUDE_PROJECT_DIR` as an alias); Claude Code sets
 * only the latter. The final `.` fallback keeps the script working under an
 * older harness that sets neither, where the cwd is already the project.
 */
const PROJECT_DIR = '"${CURSOR_PROJECT_DIR:-${CLAUDE_PROJECT_DIR:-.}}"';

/**
 * `checkride <args…>` the way the repo's entry command runs it: `<pm> exec
 * checkride`, spelled for the package manager's launcher, or mise's pinned
 * checkride, or the one on `PATH`. Quieted: a harness parses this command's
 * stdout, so nothing the package manager prints may sit around it.
 */
function checkrideCommand(entry: EntryCommand, args: readonly string[]): string {
  return entryCheckride(entry, args, { quiet: true });
}

/**
 * Every message this script can emit is passed to `printf` as an *argument*,
 * never inlined into a double-quoted format string, so its backticks survive:
 * `sh` runs a backtick span inside double quotes as a command, but it does not
 * re-scan the result of a variable expansion. An early draft used `echo "…"`
 * with the text inline and the shell silently ate two quoted command names.
 *
 * Two characters are therefore banned from every message here, and a test
 * enforces both: a double quote or a backslash would break {@link standDown},
 * which builds its JSON body with `printf '{"systemMessage":"%s"}'` rather than
 * carrying a second, pre-encoded copy of the same sentence out of step with the
 * first. A single quote may appear only in a message the call site passes
 * through {@link shellWord}, since a bare one would end the `'…'` around it.
 */
const NOTHING_RAN =
  'Nothing ran: no check executed and no artifact was written, so `.check/` holds nothing from this turn.';

/**
 * The gate script's second line. A shellcheck directive right after the shebang
 * covers the whole file, so a repo whose bash target lints its hooks finds none
 * of the backticks its messages quote on purpose. The reason sits in the header
 * below it rather than trailing the directive, which only some shellcheck
 * releases parse.
 */
const SHELLCHECK_DIRECTIVE = '# shellcheck disable=SC2016';

/**
 * `message` as one single-quoted shell word, each `'` in it closed, escaped and
 * reopened as `'\''`, so a message can quote a command the way a person types
 * it, as the npm channel's pin does, without ending the word early.
 */
function shellWord(message: string): string {
  return `'${message.replaceAll("'", String.raw`'\''`)}'`;
}

/**
 * What brings checkride into the repo: `<pm> install`, which is how all four
 * package managers spell it; `mise install` for the copy mise pins; or, with
 * nothing pinning one, installing it and pinning it.
 */
function installFix(entry: EntryCommand): string {
  const check = entryText(entry);
  if (entry.kind === 'script') return `Run \`${entry.pm} install\` (checkride is a devDependency of this repo), then run \`${check}\`.`;
  if (entry.kind === 'mise') return `Run \`mise install\` (mise.toml pins checkride here), then run \`${check}\`.`;
  return `Install checkride, or pin it in mise.toml with \`${runtime().pin}\`, then run \`checkride\`.`;
}

/** Why checkride could not be found, by where the entry command looks for it. */
function notInstalledCause(entry: EntryCommand): string {
  if (entry.kind === 'mise') return 'checkride: the gate could not run — the checkride mise.toml pins is not installed.';
  if (entry.kind === 'path') return 'checkride: the gate could not run — checkride is not on PATH, and nothing in this repo pins it.';
  return 'checkride: the gate could not run — checkride is not installed in this repo.';
}

/**
 * The repo has no checkride to run, because its dependencies were never
 * installed — someone pulled a branch that added checkride, or cloned fresh, and
 * started a session before installing.
 *
 * This stands the gate down instead of blocking, and it is the one case where
 * that is clearly right. Blocking exists to make an agent fix what it broke; an
 * absent toolchain is not something the turn broke, and the remedy is an install
 * rather than an edit. Blocking on it re-asks the same agent every turn, forever,
 * for a change that cannot clear it — the loop that ends with a contributor
 * removing the gate. See `../gate.ts` {@link reportStandDown} for the same
 * judgement one layer down.
 */
const notInstalled = (entry: EntryCommand): string =>
  [
    notInstalledCause(entry),
    NOTHING_RAN,
    installFix(entry),
    'Not blocking: the fix is an install rather than an edit, so blocking would only repeat this ' +
      'message. Nothing was verified this turn.',
  ].join(' ');

/**
 * mise won't read the `mise.toml` that pins checkride until someone trusts it.
 * A file that sets a tool option or an env var needs that, as the npm pin's
 * `allow_low_downloads` does, so a fresh clone of such a repo starts there; a
 * language scaffold's own `mise.toml` sets neither. Like a missing install,
 * this is not something the turn broke: the remedy is a person choosing to
 * trust a file, not an edit, so the gate stands down and names `mise trust`
 * (D82).
 */
const untrusted = (entry: EntryCommand): string =>
  [
    'checkride: the gate could not run — mise has not trusted the mise.toml that pins checkride here, so it will not run it.',
    NOTHING_RAN,
    `Review mise.toml, run \`mise trust\`, then run \`${entryText(entry)}\`.`,
    'Not blocking: the fix is trusting a file rather than an edit, so blocking would only repeat this ' +
      'message. Nothing was verified this turn.',
  ].join(' ');

/**
 * checkride *is* installed and still did not answer with one of its own two gate
 * codes — a broken launcher, a corrupt install, a crash. This one blocks: it is
 * rare, it is not self-explanatory, and unlike a missing install there is no
 * known remedy to name, so the honest move is to stop and be looked at. The
 * retry guard in {@link gatePreamble} still bounds it.
 */
const notAnswering = (entry: EntryCommand, harness: HarnessName): string =>
  [
    'checkride: the gate could not run — checkride is installed here but `checkride gate` did not answer.',
    NOTHING_RAN,
    `Run \`${entryCheckride(entry, ['gate', '--harness', harness])}\` in a terminal to see the failure directly.`,
  ].join(' ');

/**
 * The package manager refused to start, so it never reached checkride: a
 * `packageManager` pin the one on `PATH` doesn't satisfy refuses every
 * command, `exec` and `--version` alike. Like a missing install, no edit in
 * the turn changes which package manager the machine runs, so this stands
 * down, and says how to see why.
 */
const managerRefused = (pm: string): string =>
  [
    `checkride: the gate could not run — \`${pm} --version\` fails in this repo, so ${pm} refuses to run anything here, as it does when the packageManager pin of the repo names a ${pm} other than the one on PATH.`,
    NOTHING_RAN,
    `Run \`${pm} --version\` in a terminal to see why, then switch to a ${pm} the pin names.`,
    'Not blocking: the fix is the package manager on this machine rather than an edit, so blocking would only repeat this ' +
      'message. Nothing was verified this turn.',
  ].join(' ');

/** What launches checkride, the package manager or mise, isn't on the hook's `PATH`. A terminal has its own, so it shows nothing wrong. */
const launcherMissing = (launcher: string): string =>
  [
    `checkride: the gate could not run — ${launcher} is not on the PATH this hook runs with.`,
    NOTHING_RAN,
    `A harness runs its hooks in a non-login shell, which can miss a ${launcher} your terminal finds. Put the directory that holds ${launcher} on the PATH the harness starts with.`,
    'Not blocking: the fix is the environment of this machine rather than an edit, so blocking would only repeat this ' +
      'message. Nothing was verified this turn.',
  ].join(' ');

/**
 * The branch that tells a launcher the hook can't find apart from one that
 * found nothing to launch, or refused to: none of them reaches checkride. The
 * `checkride` on `PATH` has no launcher, and {@link installedTest} looks for
 * it.
 */
function launcherBranch(entry: EntryCommand): string[] {
  if (entry.kind === 'path') return [];
  const launcher = entry.kind === 'script' ? entry.pm : 'mise';
  return [`if ! command -v ${launcher} >/dev/null 2>&1; then`, `  stand_down ${shellWord(launcherMissing(launcher))}`, 'fi'];
}

/**
 * For an entry that launches checkride through the package manager, the
 * branch that tells a package manager refusing the repo apart from a
 * checkride that didn't answer, since both leave the launch with neither of
 * the gate's codes. Asked only once the launch has failed, so a working gate
 * never pays for the spawn.
 */
function refusedBranch(entry: EntryCommand): string[] {
  if (entry.kind !== 'script') return [];
  return [
    '# A package manager that refuses the repo, as one its packageManager pin',
    "# doesn't name does, refuses `--version` too, and never reached checkride.",
    `if ! ${entry.pm} --version >/dev/null 2>&1; then`,
    `  stand_down ${shellWord(managerRefused(entry.pm))}`,
    'fi',
  ];
}

/**
 * The shell test for whether the entry command's checkride is there to run:
 * the package manager's install (or a Yarn PnP map), the copy mise pins, or a
 * `checkride` on `PATH`.
 */
function installedTest(entry: EntryCommand): string {
  if (entry.kind === 'mise') return 'mise which checkride >/dev/null 2>&1';
  if (entry.kind === 'path') return 'command -v checkride >/dev/null 2>&1';
  return '[ -e node_modules/.bin/checkride ] || [ -e .pnp.cjs ] || [ -e .pnp.js ]';
}

/**
 * For the mise entry, the branch that tells an untrusted `mise.toml` apart
 * from a missing checkride, since `mise which` fails for both. The hook gets
 * here only once `mise exec` has refused the file as well. Outside paranoid
 * mode, mise 2026.10.4's `exec` trusts the config it reads, so this answers
 * paranoid mode, and any mise whose `exec` doesn't.
 */
function untrustedBranch(entry: EntryCommand): string[] {
  if (entry.kind !== 'mise') return [];
  return [
    "# mise won't read a mise.toml it hasn't trusted, so `mise which` fails for an",
    "# installed checkride too. Trusting a file is a person's call, not an edit.",
    "if mise which checkride 2>&1 | grep -q 'not trusted'; then",
    `  stand_down ${shellWord(untrusted(entry))}`,
    'fi',
  ];
}

/** What every message of the `protect` hook's guard opens with, and what a guard that didn't run leaves open. */
const GUARD_DID_NOT_RUN = 'checkride: the edit guard could not run —';
const NOT_GUARDED = 'This call was not checked, so nothing stopped it if it edits the baseline or `.check/`.';

/** The entry command's checkride is not there for the `protect` hook to call. */
function guardMissing(entry: EntryCommand): string {
  const cause = notInstalledCause(entry).replace('checkride: the gate could not run —', GUARD_DID_NOT_RUN);
  const fix = entry.kind === 'mise' ? 'Run `mise install`, and `mise trust` if mise has not trusted this mise.toml.' : installFix(entry);
  return [cause, NOT_GUARDED, fix].join(' ');
}

/** The entry command's checkride is there, and `protect` still failed: a fault of its own, or a checkride too old to have the command. */
function guardFailed(entry: EntryCommand, args: readonly string[]): string {
  return [
    `${GUARD_DID_NOT_RUN} checkride is here but \`checkride protect\` failed.`,
    NOT_GUARDED,
    `Run \`${entryCheckride(entry, [...args, '--help'])}\` in a terminal to see why: a checkride that has no such command needs upgrading.`,
  ].join(' ');
}

/**
 * Read stdin to the end and drop it, with nothing but shell builtins: the
 * `PATH` this runs on may hold no `cat`. A last line with no newline still
 * ends the loop, since `read` consumes it before it reports end of input.
 */
const DRAIN_STDIN = 'while IFS= read -r line; do :; done';

/**
 * The command form of Cursor's `protect` hook, for a repo whose entry command
 * is mise's checkride or the one on `PATH`: `checkride protect`, behind the
 * guard the gate script has for a checkride that isn't there.
 *
 * It is one shell line, since this form's point is that no file is written.
 * The command's stdout is captured and forwarded only when it exits 0, which
 * is the one case where checkride wrote it. On any other status, a missing
 * command's 127 first among them, the guard did not run, and under Cursor's
 * protocol there are three things a hook can then do. Exit non-zero, which
 * Cursor reads as a broken hook: it lets the call through and says nothing,
 * so the baseline is unguarded and nobody knows. Deny, which would refuse
 * every write in the repo over something no edit can fix. Or allow in the
 * body and say so, which is what this does: `permission: 'allow'` with the
 * reason as `user_message` and `agent_message`, and on stderr for Cursor's
 * Hooks output. It fails open, as the script does, and it is the only one of
 * the three that isn't silent.
 *
 * The messages keep to the rule above: no double quote and no backslash,
 * since `printf` builds the JSON body around them.
 *
 * Before it answers on that path, the hook reads its payload to the end
 * (`DRAIN_STDIN`). A checkride that isn't there never reads it, and a hook that
 * exits before the harness has finished writing breaks the pipe under it: the
 * writer sees EPIPE, which failed CI run 43534933010, and Cursor writes the
 * same payload.
 */
export function protectHookCommand(entryLike: EntryLike, harness: HarnessName): string {
  const entry = asEntry(entryLike);
  const args = ['protect', '--harness', harness];
  return [
    `out=$(${entryCheckride(entry, args)}) && { printf %s "$out"; exit 0; }`,
    DRAIN_STDIN,
    `if ${installedTest(entry)}; then m=${shellWord(guardFailed(entry, args))}; else m=${shellWord(guardMissing(entry))}; fi`,
    String.raw`printf '%s\n' "$m" >&2`,
    String.raw`printf '{"permission":"allow","user_message":"%s","agent_message":"%s"}\n' "$m" "$m"`,
    'exit 0',
  ].join('; ');
}

/** The harness pointed the hook at a directory that is not there. */
const noRepo =
  'checkride: the gate could not run — the project directory the harness named does not exist or ' +
  'cannot be entered, so there is no repo to check.';

/**
 * The shell functions every branch below answers through: one for a verdict that
 * blocks, one for a verdict that gives up on blocking.
 *
 * `block` consults `retry` first, which is what bounds *every* cause that keeps
 * checkride from answering rather than only the ones enumerated here. Claude Code sends
 * `stop_hook_active` on the Stop payload and Cursor sends `loop_count`; either
 * one says the harness has already auto-submitted a turn on this hook, and a
 * second identical block has been demonstrated not to help. A red pipeline never
 * reaches this — that loop is the gate working, and is deliberately unbounded.
 * Nor does a could-not-run checkride itself answers with, such as a missing
 * `check` script: an agent could make one to get past a red gate, so it blocks
 * as a red does.
 *
 * Under Cursor `stand_down` consults it too, for a different reason. Blocking
 * there is a `followup_message`, and so is the only way to reach a *user*, so
 * the same guard has to serve both: it stops `block` repeating itself, and it
 * rations `stand_down` to the single message that names the fix. `retry` is
 * conservative in exactly the direction that keeps that safe — Cursor's
 * `loop_count` counts every follow-up in the conversation rather than the
 * consecutive ones, so an over-count costs a quiet stand-down, never a loop.
 */
function gatePreamble(harness: HarnessName): string[] {
  const cursor = harness === 'cursor';
  return [
    '# The Stop payload arrives as JSON on stdin and says whether the harness has',
    '# already been round this loop once. Read it before anything else can consume',
    '# it, and only from a pipe: `cat` on a terminal would hang a hand-run forever.',
    "payload=''",
    '[ -t 0 ] || payload=$(cat)',
    '',
    '# True once the harness has already auto-submitted a turn on this hook.',
    'retry() {',
    '  printf %s "$payload" |',
    `    grep -Eq '"stop_hook_active"[[:space:]]*:[[:space:]]*true|"loop_count"[[:space:]]*:[[:space:]]*[1-9]'`,
    '}',
    '',
    '# Give up on blocking, and say so. Nothing here is silent: a turn that ended',
    '# unverified must never look like one that passed.',
    'stand_down() {',
    ...(cursor
      ? [
          '  # Cursor names no channel that shows hook stderr to a user — only a Hooks',
          '  # output panel under Customize — so stderr alone would hide this from the',
          '  # one party who can fix an environment. `followup_message` does reach the',
          '  # chat, and it also *submits a new turn*, so it goes out exactly once:',
          '  # `loop_count` says a follow-up already went, and a second is the loop.',
          '  retry || printf \'{"followup_message":"%s"}\\n\' "$1"',
          '  printf \'%s\\n\' "$1" >&2',
        ]
      : [
          '  # `systemMessage` reaches the user — the one party who can fix an',
          '  # environment. With no `decision` in the body, Claude Code does not block.',
          '  printf \'{"systemMessage":"%s"}\\n\' "$1"',
          '  printf \'%s\\n\' "$1" >&2',
        ]),
    '  exit 0',
    '}',
    '',
    '# Block the turn — unless this is the second consecutive attempt, in which',
    '# case blocking is the thing already shown not to work.',
    'block() {',
    '  retry && stand_down "$1 Standing down rather than blocking a second time on the same verdict."',
    ...(cursor
      ? [
          '  # Cursor reads any non-zero stop hook as a *broken* hook and ends the turn,',
          '  # so the block has to ride in the body with an exit of 0.',
          '  printf \'{"followup_message":"%s"}\\n\' "$1"',
          '  exit 0',
        ]
      : ['  printf \'%s\\n\' "$1" >&2', '  exit 2']),
    '}',
    ...(cursor
      ? [
          '',
          '# checkride also stands *itself* down, for a refusal it detects from inside',
          '# (an `engines` pin the hook Node fails, a corepack it cannot verify) — and',
          '# it never sees the stop payload, so hand it the one fact that bounds that',
          '# message to a single turn the same way. It sends a followup only on a 0.',
          `if retry; then ${GATE_RETRY_ENV}=1; else ${GATE_RETRY_ENV}=0; fi`,
          `export ${GATE_RETRY_ENV}`,
        ]
      : []),
  ];
}

/**
 * Translate the gate's exit status into `harness`'s protocol.
 *
 * `checkride gate` exits 0 or 2 by design, and only on those two is its stdout a
 * hook body worth forwarding. Anything else means checkride never ran, and
 * whatever is on stdout then is the *launcher's* error — pnpm writes
 * `ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL` there, ahead of a stray `undefined` on
 * pnpm 11. Forwarding that puts unparseable text on the one channel a harness
 * reads as protocol, so the status is checked first and the body is forwarded
 * only when checkride is the one that wrote it. That is why {@link invokeGate}
 * captures under both harnesses: output already streamed past the script cannot
 * be withheld by it.
 */
function gateTail(harness: HarnessName, entry: EntryCommand): string[] {
  const answered =
    harness === 'cursor'
      ? [
          '# On 0 checkride has already written its JSON body, and on 2 the followup',
          '# body. Either way it answered, so hand back what it wrote, unchanged.',
          '# A green that had nothing to do writes nothing, and that is a body too.',
          'case "$status" in',
          '  0|2)',
          '    [ -n "$body" ] && printf \'%s\\n\' "$body"',
          '    exit 0',
          '    ;;',
          'esac',
        ]
      : [
          '# Claude Code parses a hook body only on exit 0, and only a body can carry a',
          '# user-visible message alongside the block. So when checkride produced one,',
          '# forward it and exit 0: the verdict rides in `decision`, not in the status.',
          'case "$status" in',
          '  0|2)',
          '    if [ -n "$body" ]; then',
          "      printf '%s\\n' \"$body\"",
          '      exit 0',
          '    fi',
          '    # No body — an older checkride that reports only through the exit code.',
          '    exit "$status"',
          '    ;;',
          'esac',
        ];
  return [
    ...answered,
    '',
    "# Neither of checkride's two gate codes: checkride itself never ran. Which",
    '# reason it was decides whether blocking could accomplish anything.',
    ...launcherBranch(entry),
    ...refusedBranch(entry),
    `if ${installedTest(entry)}; then`,
    `  block ${shellWord(notAnswering(entry, harness))}`,
    'fi',
    ...untrustedBranch(entry),
    `stand_down ${shellWord(notInstalled(entry))}`,
  ];
}

/**
 * Characters a `gate.preflight` path may not contain, because the generated
 * script embeds it inside `'…'` and inside a message that later becomes a JSON
 * string field.
 *
 * Rejected loudly rather than escaped or stripped. Every one of these in a
 * repo-relative script path is a mistake, and a mangled path would fail later as
 * "preflight not found", pointing at the wrong thing.
 */
const PREFLIGHT_HOSTILE = /['"\\`\p{Cc}]/u;

/** Keep the path under the root. A slash also keeps `sh` from searching PATH. */
function preflightTarget(path: string): string {
  if (/^(?:\/|[a-z]:)/i.test(path) || path.split('/').includes('..') || PREFLIGHT_HOSTILE.test(path)) {
    throw new Error(
      `checkride.config.json: gate.preflight ${JSON.stringify(path)} must be a repo-relative path ` +
        'without .., quotes, backslashes, backticks or control characters.',
    );
  }
  return path.includes('/') && !path.startsWith('-') ? path : `./${path}`;
}

/**
 * The repo-owned preflight, run from the repo root before checkride is started.
 *
 * Its exit code is read in the gate's own vocabulary — 0 runs the gate, 2 blocks
 * the turn, anything else stands it down — so there is one meaning per code
 * across the whole system rather than a second convention to learn. Both
 * non-zero branches use the script's own output as the message and never start
 * checkride, which is what lets a preflight answer for a repo where checkride
 * *cannot* start.
 *
 * A configured path that is not there **blocks**, and deliberately: treating it
 * as a stand-down would mean a typo in one config key silently disarms the gate
 * forever. A missing file is repo-fixable, so blocking is the consistent answer.
 */
function preflight(path: string, root = ''): string[] {
  const target = preflightTarget(path);
  if (root !== '' && !/^\.\.(?:\/\.\.)*$/.test(root)) throw new Error('gate.preflight must run from the root above this directory.');
  return [
    '# The repo-owned preflight, from `gate.preflight` in checkride.config.json.',
    '# checkride owns this script and overwrites it; the preflight is where a repo',
    '# says something before the gate and keeps it across every refresh.',
    ...(root === '' ? [] : [`cd -P '${root}' || block '${noRepo}'`]),
    '# The checkout can change after setup. Check each directory before looking inside it.',
    'prefix=.',
    `for part in ${target.split('/').map(shellWord).join(' ')}; do`,
    '  prefix="$prefix/$part"',
    `  [ ! -L "$prefix" ] || block 'checkride: gate.preflight (${target}) uses a symlink. Name a regular file inside the repo.'`,
    'done',
    `if [ ! -e '${target}' ]; then`,
    `  block 'checkride: the gate could not run — checkride.config.json names a gate.preflight (${target}) that is not there. Add the script, or drop the key.'`,
    'fi',
    `[ -f '${target}' ] || block 'checkride: gate.preflight (${target}) must name a regular file.'`,
    '',
    '# A preflight prints for humans; this has to survive a JSON string field. The',
    '# two characters that would break one are dropped, with every control',
    '# character but a tab and a newline, and those two fold to a space.',
    'say() {',
    `  printf %s "$1" | tr -d '\\000-\\010\\013-\\037\\177\\\\"' | tr '\\n\\t' '  '`,
    '}',
    '',
    '# Honour the shebang when the file is executable, and fall back to `sh` when it',
    '# is not — a checked-in script routinely arrives without its exec bit.',
    `if [ -x '${target}' ]; then`,
    `  said=$('${target}' 2>&1)`,
    'else',
    `  said=$(sh '${target}' 2>&1)`,
    'fi',
    'code=$?',
    `[ "$code" -eq 0 ] || [ -n "$said" ] ||`,
    `  said='checkride: the gate could not run — the preflight ${target} exited non-zero and printed nothing.'`,
    '',
    '# 0 runs the gate; 2 blocks; anything else stands down. checkride is never',
    '# started on a non-zero branch.',
    'case "$code" in',
    '  0) ;;',
    '  2) block "$(say "$said")" ;;',
    '  *) stand_down "$(say "$said")" ;;',
    'esac',
    // The gate needs the hook's own directory to find its edit marker.
    ...(root === '' ? [] : [`cd - >/dev/null || block '${noRepo}'`]),
  ];
}

/**
 * Enter the repo, or report a verdict rather than a bare status.
 *
 * Spelled as a block rather than `cd … || exit 2` for two reasons: a bare status
 * tells the agent nothing, and under Cursor a non-zero stop hook is a *broken*
 * hook, so the one branch that used to exit 2 there was the one branch that
 * silently let a turn end.
 */
function enterRepo(): string[] {
  return [`if ! cd ${PROJECT_DIR}; then`, `  block '${noRepo}'`, 'fi'];
}

/**
 * How the gate's stdout is taken: captured, under both harnesses.
 *
 * Letting it stream through is tempting under Cursor, which reads the hook's own
 * stdout and would need no forwarding — but a *failed launch* writes there too,
 * and a script that never held that output cannot keep it off a channel with
 * defined semantics. Capturing is what gives {@link gateTail} the choice, and
 * `block`/`stand_down` sole ownership of stdout on the paths where checkride
 * never answered.
 *
 * It costs nothing visible: the pipeline's human-readable progress is on stderr
 * and streams live either way, and stdout carries only the one-line JSON
 * verdict, written at the very end.
 */
function invokeGate(entry: EntryCommand, args: readonly string[]): string[] {
  return [`body=$(${checkrideCommand(entry, args)})`, 'status=$?'];
}

/**
 * The gate script: `cd` to the repo, hand off to `checkride gate`, and translate
 * the result into the harness's protocol.
 *
 * `dirtyGuard` (on when the `dirty` hook is written alongside — the default)
 * makes the gate conditional on the edit marker, so pure-conversation turns
 * don't pay for a full pipeline run. Without the marker hook the guard would
 * disarm the gate entirely, so a `--hook gate` selection writes it unguarded.
 *
 * `preflight` is the repo's own script, from `gate.preflight` in
 * checkride.config.json, baked in here rather than looked up at run time — see
 * {@link preflight} and `../gate.ts` `gatePreflight`. It runs *before* the edit
 * marker is consulted, because a repo that cannot run the gate at all wants to
 * say so on every turn, not only on the ones that edited a file.
 */
export function gateScript(
  entryLike: EntryLike,
  opts: { harness: HarnessName; dirtyGuard?: boolean; preflight?: string; preflightRoot?: string },
): string {
  const entry = asEntry(entryLike);
  const args = ['gate', '--harness', opts.harness, ...((opts.dirtyGuard ?? true) ? ['--if-dirty'] : [])];
  return [
    '#!/bin/sh',
    SHELLCHECK_DIRECTIVE,
    `# checkride-gate.sh — the ${opts.harness} stop-hook gate.`,
    '#',
    '# checkride owns this file: `checkride agent-setup` (and `checkride init`)',
    '# overwrite it on every run. Customize through checkride.config.json (a `gate`',
    '# key narrows what runs) or the environment (CHECKRIDE_NODE_BIN), not by',
    '# editing here — edits are lost on the next refresh.',
    '#',
    "# Runs the repo's `check` script as a hard gate, and reports the verdict in",
    `# ${opts.harness}'s hook protocol. See \`checkride gate --help\`.`,
    '#',
    '# Its messages name commands in backticks inside single quotes, which is what',
    "# they mean: text for the agent to read, not commands to run. That's SC2016,",
    '# switched off above for the whole file.',
    '',
    ...gatePreamble(opts.harness),
    '',
    ...enterRepo(),
    '',
    ...(opts.preflight === undefined ? [] : [...preflight(opts.preflight, opts.preflightRoot), '']),
    ...invokeGate(entry, args),
    ...gateTail(opts.harness, entry),
    '',
  ].join('\n');
}

/** The directory the edit marker sits in. */
const MARKER_DIR = posix.dirname(DIRTY_MARKER);

/**
 * Touch the edit marker, from the project's directory. Only where the gate will
 * read it: `.check` may be a link, but one that leads out of the work tree gets
 * no file. `top` is the nearest directory up that holds a `.git`, else the
 * project's own, as `workTree` in `../contain.ts` finds it. The last `/` comes
 * off `here`, so a project at `/` itself is matched like any other. A link
 * can't claim another repository's marker or a file git tracks. Run git at
 * the top even when the hook sets GIT_DIR, as the gate does. Each line
 * is a whole command, so they join with a newline in a script and a `;` in a
 * config.
 */
export const MARK_EDIT: readonly string[] = [
  `mkdir -p ${MARKER_DIR} || exit 0`,
  `[ ! -L ${DIRTY_MARKER} ] || exit 0`,
  `if [ ! -L ${MARKER_DIR} ]; then touch ${DIRTY_MARKER}; exit 0; fi`,
  'here=$(pwd -P) || exit 0',
  'here=${here%/}',
  'top=$here',
  'until [ -z "$top" ] || [ -e "$top/.git" ] || [ -L "$top/.git" ]; do top=${top%/*}; done',
  `out=$(cd ./${MARKER_DIR} && pwd -P) || exit 0`,
  'root=${top:-$here}',
  'case "$out/" in "$root"/*) ;; *) exit 0;; esac',
  `marker="$out/${posix.basename(DIRTY_MARKER)}"`,
  'rel=${marker#"$root"/}',
  'case "/$rel" in */.[gG][iI][tT]/*) exit 0;; esac',
  'while [ "$out" != "$root" ] && [ -n "$out" ]; do if [ -e "$out/.git" ] || [ -L "$out/.git" ]; then exit 0; fi; out=${out%/*}; done',
  `if [ -n "$top" ]; then tracked=$(git -C "$top" ls-files -- ":(icase,literal)$rel" 2>/dev/null) || { [ ! -e ${DIRTY_MARKER} ] || exit 0; }; [ -z "$tracked" ] || exit 0; fi`,
  `touch ${DIRTY_MARKER}`,
];

/**
 * The dirty script: mark that this turn edited a file. A stop hook fires on
 * every turn, including pure-conversation ones; the marker is what lets the gate
 * skip those instead of taxing every reply with a full pipeline run.
 *
 * It exits 0 unconditionally. A failure to record an edit must never block the
 * edit itself — the cost of a missed marker is one skipped gate, and the cost of
 * a hard failure here is a repo where no file can be written.
 */
export function dirtyScript(): string {
  return [
    '#!/bin/sh',
    '# checkride-dirty.sh — record that this turn edited a file.',
    '#',
    '# checkride owns this file: `checkride agent-setup` (and `checkride init`)',
    '# overwrite it on every run.',
    '#',
    '# The gate reads this marker under `--if-dirty` and clears it on green.',
    '',
    `cd ${PROJECT_DIR} || exit 0`,
    ...MARK_EDIT,
    'exit 0',
    '',
  ].join('\n');
}

/**
 * Keys Cursor may use for the target path in a tool call's `tool_input`.
 *
 * Cursor documents the shape for `Shell` but not for `Write`/`Delete`, so the
 * list is deliberately broad: the script reads the string under every key that
 * is there, and denies on any that names accounting. It keeps Claude Code's documented `file_path` and
 * `notebook_path` too, since a harness that borrowed the schema would send
 * those. An unrecognized shape yields no target and the script fails open, which
 * is the correct failure — a protect hook that cannot read its input must not
 * become a repo where nothing can be written.
 *
 * **The Cursor half of this list is a guess, and a wrong guess is silent**: an
 * unmatched shape allows the write with no output, so `protect` would simply
 * stop protecting and nothing would say so. The tests here can only assert the
 * keys checkride *chose*, never the ones Cursor sends, so this is settled by one
 * live `preToolUse` payload and not by anything in this repo. Until it is,
 * `protect` is best-effort under Cursor — see docs/cursor.md. (A redirect is a
 * shell call, which Cursor hands this script as `beforeShellExecution`. Claude
 * Code holds one to its deny rules by itself.)
 */
export const PROTECT_PATH_KEYS: readonly string[] = ['file_path', 'notebook_path', 'path', 'target_file', 'filePath', 'relative_workspace_path'];

/**
 * Shell verbs that can destroy *any* path they are handed, so every positional
 * argument is a write target. `mv` belongs here rather than with the
 * destination-only verbs because moving an accounting file away removes it just
 * as effectively as overwriting it.
 */
export const PROTECT_ALL_ARGS_VERBS: readonly string[] = ['rm', 'unlink', 'shred', 'mv', 'truncate', 'tee', 'rmdir'];

/**
 * Shell verbs whose sources are *read* and whose last positional argument is the
 * only thing written. `cp .check/summary.json /tmp/x` has to stay allowed — it
 * is a backup, not an edit — and treating its source as a target would deny it.
 */
export const PROTECT_DEST_ONLY_VERBS: readonly string[] = ['cp', 'install', 'ln', 'rsync'];

/** The deny message, shared by both harnesses. */
const DENY_MESSAGE =
  "'checkride: ' + rel + ' is checkride-owned accounting. Never edit the baseline or .check ' +\n" +
  "    'artifacts to make a check pass — fix the finding instead (the ratchet prunes the baseline on its own).'";

/**
 * How Cursor spells "deny this tool call": a JSON body on stdout with exit 0. It
 * reads a non-zero hook as a *broken* hook and proceeds, so the denial has to
 * travel in the body, where `agent_message` is what the model sees.
 */
function denyTail(): string[] {
  return [
    '  const message = ' + DENY_MESSAGE + ';',
    '  process.stdout.write(JSON.stringify({',
    "    permission: 'deny',",
    '    user_message: message,',
    '    agent_message: message,',
    '  }));',
    '  process.exit(0);',
  ];
}

/**
 * The `protect` deny script: "never add to the baseline to make a check pass" as
 * enforcement, not README advice. A Node script (not sh) because the hook
 * protocol is JSON on stdin, and every checkride repo has node by construction;
 * `.cjs` so it runs regardless of the repo's module type. Only edit tools are
 * matched — reads are never denied, because triage depends on reading `.check/`
 * artifacts.
 *
 * Two Cursor events land here. `preToolUse` carries a file-tool call, whose
 * target is read from {@link PROTECT_PATH_KEYS}. `beforeShellExecution` carries a
 * command line, which is scanned for a write *to* an accounting path — the gap
 * a tool-name matcher cannot close, since `echo … > checkride.baseline.json` is
 * a shell call and not a `Write`.
 *
 * The command scan is deliberately timid, because a guard that fires on a wrong
 * parse is worse than a known hole. It denies only on demonstrated write intent
 * — a `>`/`>>` redirect target, or a positional argument of a known mutating
 * verb — and anything it cannot read that way is allowed. `cat`, `grep`, `jq`
 * and `cp … /tmp/x` over `.check/` all pass, which they must: triage reads those
 * artifacts. The hook's own `matcher` narrows the input further, so a command
 * that never names an accounting path is not parsed at all.
 *
 * **The decision has a second implementation, and a table binds the two.**
 * `checkride protect` (`../protect.ts`) is the same decision as typed
 * functions, for a repo with no Node to run this script on. Neither is made
 * from the other: this is text, and the command calls its own code. What holds
 * them together is the case table in `src/__tests__/protect.test.ts`, which
 * puts every payload to both and requires the same exit code and the same bytes
 * on stdout. A change to the decision here is a change there, and a new case in
 * that table.
 *
 * **Cursor only.** Claude Code enforces the same paths through
 * `permissions.deny`, which is checked below the hook layer and costs nothing
 * per tool call, so it needs no script. Cursor has no documented equivalent —
 * its config is hooks — so the script survives for the harness that still
 * requires one. If Cursor grows a file-path deny list, this file goes away.
 * (Claude Code holds a shell command to those rules too, where it can tell
 * which file the command writes. docs/cursor.md says what still gets through.)
 */
export function protectScript(): string {
  return [
    '#!/usr/bin/env node',
    "// checkride-protect.cjs — deny agent edits to checkride's accounting files.",
    '// checkride owns this file: `checkride agent-setup` (and `checkride init`)',
    '// overwrite it on every run.',
    '//',
    '// Guard hook for Cursor. Reads the hook payload as JSON on stdin and denies',
    '// the call when it *writes* to the baseline or .check/. Reads are never',
    '// denied — triage depends on reading .check artifacts.',
    "'use strict';",
    "const { readdirSync, readlinkSync } = require('node:fs');",
    "const { basename, dirname, isAbsolute, relative, resolve, sep } = require('node:path');",
    '',
    `const PATH_KEYS = ${JSON.stringify(PROTECT_PATH_KEYS)};`,
    `const ALL_ARGS_VERBS = ${JSON.stringify(PROTECT_ALL_ARGS_VERBS)};`,
    `const DEST_ONLY_VERBS = ${JSON.stringify(PROTECT_DEST_ONLY_VERBS)};`,
    '',
    '// Keep `..` until the directory before it is known. A symlink there changes which parent it means.',
    'const fromDirectory = (base, p) => isAbsolute(p) ? p : [base, p].join(sep);',
    '',
    '// `p` with the first symlink on it followed, or undefined when there is none.',
    '// `p` need not exist: this hook runs *before* the write, and the target is',
    '// often a file (or a whole directory) that is about to be created.',
    'function followed(p) {',
    '  const parts = p.split(sep);',
    "  // The first part is the filesystem's root, which is no link.",
    '  for (let end = 2; end <= parts.length; end += 1) {',
    '    const here = parts.slice(0, end).join(sep);',
    '    try {',
    '      return [fromDirectory(dirname(here), readlinkSync(here)), ...parts.slice(end)].join(sep);',
    '    } catch (error) {',
    "      // Nothing is below what isn't there. Any other error is a folder or a file that is no link.",
    "      if (error.code === 'ENOENT') return undefined;",
    '    }',
    '  }',
    '  return undefined;',
    '}',
    '',
    '// Every name the file at `p` has, its real path first: then each path it had',
    '// with one symlink fewer followed, back to `p` itself. 40 is as many as Linux',
    '// follows on one path before it calls them a loop.',
    'function namesOf(p, links = 40) {',
    '  const next = links > 0 ? followed(p) : undefined;',
    '  return next === undefined ? [resolve(p)] : [...namesOf(next, links - 1), p];',
    '}',
    '',
    '// Resolve symlinks in `p`, so a symlinked prefix cannot make an in-repo path',
    '// look external. On macOS the repo root routinely arrives in two spellings —',
    '// the harness passes /var/…, the environment reports /private/var/… — and a',
    '// raw string comparison across the two rejects every path in the repo.',
    'const canon = (p) => namesOf(fromDirectory(process.cwd(), p))[0];',
    '',
    '// Split a command line into tokens, keeping quoted spans whole and emitting',
    '// each unquoted operator as a token of its own — so `echo x>f` and `echo x > f`',
    '// tokenize alike, and a `>` inside quotes is never mistaken for a redirect.',
    'function tokenize(line) {',
    "  // A heredoc's body is text a command is fed, and no command of this line, unless a shell is what it's fed to.",
    '  const command = line.replace(/(?<!<)<<-?[ \\t]*(?:(["\'])([^"\'\\n]+)\\1|\\\\?([^\\s"\'\\\\<>|&;()]+))([^\\n]*)\\n(?:[\\s\\S]*?\\n)?[ \\t]*\\2\\3(?=\\n|$)/g, (heredoc, quote, quoted, bare, rest, at) => {',
    "    const opens = line.slice(line.lastIndexOf('\\n', at) + 1, at) + ' ' + rest;",
    '    return /(?:^|[\\s;|&(/])(?:ba|da|k|z)?sh(?=[\\s;|&)]|$)/.test(opens) ? heredoc : rest;',
    '  });',
    '  const tokens = [];',
    "  let cur = '';",
    '  let quote = null;',
    '  // A quoted operator is a word, so it stays in quotes: `grep ">" f` redirects nothing.',
    "  const flush = () => { if (cur !== '') { tokens.push(isOperator(cur) ? '\"' + cur + '\"' : cur); cur = ''; } };",
    '  for (let i = 0; i < command.length; i += 1) {',
    '    const c = command[i];',
    '    if (quote !== null) {',
    '      if (c === quote) quote = null;',
    '      else cur += c;',
    '    } else if (/["\']/.test(c)) {',
    '      quote = c;',
    "    } else if (c === '\\\\') {",
    "      i += 1; if (command[i] !== '\\n') cur += command[i] || '';",
    "    } else if (c === '#' && cur === '' && !/[\"']/.test(command[i - 1] || '')) {",
    "      // A comment runs to the end of its line. After a quote the `#` is inside a word, as in `''#x`, and starts none.",
    "      while (i + 1 < command.length && command[i + 1] !== '\\n') i += 1;",
    "    } else if (c === '\\n') {",
    '      // A newline ends a command as `;` does.',
    "      flush(); tokens.push(';');",
    '    } else if (/\\s/.test(c)) {',
    '      flush();',
    '    } else if (/[<>|&;]/.test(c)) {',
    '      // `2>f`: the number names the stream that moves, and is no word of the command.',
    "      if (/[<>]/.test(c) && /^\\d+$/.test(cur)) cur = '';",
    '      flush();',
    '      let op = c;',
    '      while (command[i + 1] === c) { op += c; i += 1; }',
    '      tokens.push(op);',
    '      // `>|` writes a file `noclobber` would keep, and pipes nothing.',
    "      if (c === '>' && command[i + 1] === '|') i += 1;",
    '    } else {',
    '      cur += c;',
    '    }',
    '  }',
    '  flush();',
    '  return tokens;',
    '}',
    '',
    'const isOperator = (t) => /^[<>|&;]+$/.test(t);',
    '',
    '// Break a token stream at the operators that start a new command, so the verb',
    '// of `cat x | tee .check/f` is read as `tee` and not as `cat`.',
    'function segments(tokens) {',
    '  const out = [[]];',
    '  for (const t of tokens) {',
    '    if (/^[|&;]+$/.test(t)) out.push([]);',
    '    else out[out.length - 1].push(t);',
    '  }',
    '  return out;',
    '}',
    '',
    '// Every path a command line demonstrably writes to. Anything this cannot read',
    '// as a write yields nothing, and the caller then allows the command.',
    'function commandTargets(command) {',
    '  const targets = [];',
    '  for (const segment of segments(tokenize(command))) {',
    '    for (let i = 0; i < segment.length; i += 1) {',
    "      if (segment[i] !== '>' && segment[i] !== '>>') continue;",
    '      const next = segment[i + 1];',
    '      if (next !== undefined && !isOperator(next)) targets.push(next);',
    '    }',
    '    // What a redirect names is not an argument: `cp a b 2>/dev/null` writes `b`, and `tee a < b` reads `b`.',
    "    const words = segment.filter((t, at) => !isOperator(t) && !/^[<>]+$/.test(segment[at - 1] || ''));",
    '    // Step over any leading `VAR=value` assignments to reach the verb itself.',
    '    let i = 0;',
    '    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i += 1;',
    "    const verb = (words[i] || '').split('/').pop();",
    '    const rest = words.slice(i + 1);',
    "    const args = rest.filter((a) => !a.startsWith('-'));",
    '    if (ALL_ARGS_VERBS.indexOf(verb) >= 0) targets.push(...args);',
    '    else if (DEST_ONLY_VERBS.indexOf(verb) >= 0 && args.length > 0) targets.push(args[args.length - 1]);',
    "    else if ((verb === 'sed' || verb === 'perl') && rest.some((a) => /^-(?:-in-place|(?:(?![eFIMm])[a-zA-Z0-9])*i)/.test(a))) targets.push(...args);",
    "    else if (verb === 'dd') targets.push(...rest.filter((a) => a.startsWith('of=')).map((a) => a.slice(3)));",
    '  }',
    '  return targets;',
    '}',
    '',
    "// A baseline file, checkride.baseline.json or a named suite's checkride.<name>.baseline.json, by its",
    "// name at any depth: the repo root's, and a local target's at its own root, which only the config names.",
    '// In any case: a filesystem that ignores case opens the same file under another spelling.',
    `const isBaseline = (name) => /^checkride\\.(?:${SUITE_NAME_SOURCE}\\.)?baseline\\.json$/i.test(name);`,
    '',
    "const fromRoot = (root, p) => relative(root, p).split(sep).join('/');",
    '',
    "// `p` from `root` when that is a baseline's name or a place in .check, else undefined.",
    'function byName(root, p) {',
    '  const rel = fromRoot(root, p);',
    "  if (rel === '..' || rel.startsWith('../')) return undefined;",
    '  const lower = rel.toLowerCase();',
    "  return isBaseline(basename(rel)) || lower === '.check' || lower.startsWith('.check/') ? rel : undefined;",
    '}',
    '',
    "// The real path of each baseline at `root`, in lower case. None for a folder that can't be read.",
    'function baselineFiles(root) {',
    '  try {',
    '    return readdirSync(root).filter(isBaseline).map((name) => canon(resolve(root, name)).toLowerCase());',
    '  } catch {',
    '    return [];',
    '  }',
    '}',
    '',
    "// `target`'s repo-relative path when it is checkride accounting, else undefined. A symlink gives a file",
    '// one more name, so go by every name the path has on the way to the file. A baseline at the root is also',
    '// known by the file it leads to, whatever that is called. The files in a folder a linked .check leads to',
    '// are not known that way, since the repo may keep files of its own there. A `..` is read both ways: after',
    '// the link before it, as the filesystem does, and by the text alone, as an editor that tidies a path does.',
    'function accounting(target, root, base, baselines) {',
    '  const given = fromDirectory(base, target);',
    '  const readings = [namesOf(given), namesOf(resolve(given))];',
    '  const named = readings.flat().map((name) => byName(root, name)).find((rel) => rel !== undefined);',
    '  const real = readings.map((names) => names[0]).find((p) => baselines.includes(p.toLowerCase()));',
    '  return named || (real === undefined ? undefined : fromRoot(root, real));',
    '}',
    '',
    "let raw = '';",
    "process.stdin.on('data', (chunk) => { raw += chunk; });",
    "process.stdin.on('end', () => {",
    '  let input;',
    '  try {',
    '    input = JSON.parse(raw);',
    '  } catch {',
    '    process.exit(0); // fail open: a broken hook must not brick every edit',
    '  }',
    "  if (input === null || typeof input !== 'object') process.exit(0);",
    '  const root = canon(process.env.CURSOR_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || process.cwd());',
    '  // A relative path is read from the cwd the payload carries, as a shell',
    "  // event's does, and from the repo root when it carries none.",
    "  const base = typeof input.cwd === 'string' && input.cwd.length > 0 ? canon(input.cwd) : root;",
    '  const tool = input.tool_input || {};',
    "  const targets = input.hook_event_name === 'beforeShellExecution'",
    "    ? commandTargets(typeof input.command === 'string' ? input.command : '')",
    "    : PATH_KEYS.map((k) => tool[k]).filter((v) => typeof v === 'string' && v.length > 0);",
    '  const baselines = baselineFiles(root);',
    '  const rel = targets.map((t) => accounting(t, root, base, baselines)).find((r) => r !== undefined);',
    '  if (rel === undefined) process.exit(0);',
    ...denyTail(),
    '});',
    '',
  ].join('\n');
}
