/**
 * `checkride init` — set up a project (new or existing, auto-detected).
 *
 * New-project mode generates a complete, green-out-of-the-box repo for one of
 * three shapes (flat / monorepo / hybrid); the shapes differ only in
 * tsconfig.json, fallow.toml, and pnpm-workspace.yaml. Existing-project mode,
 * for a root with a `package.json` or another shipped pack's marker such as a
 * `go.mod`, is additive: it inventories detectable tools, writes only what is
 * missing (checkride.config.json, the AGENTS stanza, the `check` alias) and
 * never touches an existing tool config.
 *
 * Generation, not transformation: every file is written once; the project owns
 * it afterward.
 */

import { createHash } from 'node:crypto';
import { existsSync, lstatSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix } from 'node:path';

import type { Adapter, Slot } from './adapters.js';
import { ADAPTERS, SLOTS, TARGET_SLOTS } from './adapters.js';
import { discoverDocs, planSnippets } from './snippets.js';
import type { HookFile, HookName } from './agent-setup/index.js';
import { detectHarnesses, readSetupFile, writeCursorSkills, writeHooks } from './agent-setup/index.js';
import type { HarnessName } from './gate.js';
import { writeFileAtomic } from './atomic.js';
import type { Tally } from './baseline/index.js';
import { assertBaselineWrites, BASELINE_FILE, isFingerprintable, shardMap, tallied } from './baseline/index.js';
import { observedChecks, runBaseline, stoppedShort } from './baseline-command.js';
import type { Host } from './channel.js';
import { currentHost, hasBinary, hostName, MISE_IDS } from './channel.js';
import { claudeMd, claudeMdEdit, STANZA_BEGIN_PREFIX } from './claude-md.js';
import type { CheckrideConfig, Claim, CustomCheck, ResolvedCheck, SlotConfig } from './config.js';
import { composedConfig, configSchemaUrl, configuredBy, loadConfig, resolveChecks, tsTargets, validateConfigObject } from './config.js';
import { assertSeparate, writablePath, writeIdentity } from './contain.js';
import { errorMessage } from './errors.js';
import type { JsonRecord } from './json.js';
import { inStyleOf, isRecord, keysOf, withoutMark } from './json.js';
import type { CheckOutcome } from './links.js';
import type { CheckRun, Out, SummaryCheck } from './orchestrator/index.js';
import { NULL_OUT, runChecks, selectChecks } from './orchestrator/index.js';
import type { EntryCommand, EntryLike, PackageManager } from './launch/index.js';
import { detectPackageManager, entryCheckride, entryText, entryTextWith, failureLine, jsLockfileDeclares, nearestPackageManager, resolveEntry, setupHint } from './launch/index.js';
import { packNamed, PACKS } from './packs/index.js';
import { readTextAsync } from './read.js';
import { packageVersion, readResource } from './resources.js';
import { readRawConfig, writeTargetChange } from './target-files.js';
import type { ProposedTarget, Target, TargetChange, Unreached } from './targets/index.js';
import {
  addTarget,
  checkName,
  configuredTargets,
  declaresTargets,
  discoverTargets,
  findUnreached,
  ignoreToolsRoot,
  implicitPack,
  isImplicit,
  liftDiscovered,
  markedPack,
  markerAt,
  rootRunsTsTool,
  takesTarget,
  unreachedLine,
  unreachedNote,
} from './targets/index.js';

/**
 * A new project's shape: `flat`, `monorepo` or `hybrid` for `ts`, `module` or
 * `workspace` for `go`, and `crate` or `workspace` for `rust`.
 */
export type Shape = 'flat' | 'monorepo' | 'hybrid' | 'module' | 'workspace' | 'crate';

/** The language a new project is scaffolded for (`--lang`). */
export type Lang = 'ts' | 'go' | 'rust';

/** The shapes each language takes, its default first. */
export const LANG_SHAPES: Readonly<Record<Lang, readonly Shape[]>> = {
  ts: ['flat', 'monorepo', 'hybrid'],
  go: ['module', 'workspace'],
  rust: ['crate', 'workspace'],
};

export type InitOptions = {
  cwd?: string;
  /** New mode: the language to scaffold (`--lang`). Omitted, `ts`. */
  lang?: Lang;
  /** New mode: one of {@link LANG_SHAPES} for the language. Omitted, its first. */
  shape?: Shape;
  /** New mode, `go`: the module path (`--module`). Omitted, `example.com/<name>`. */
  module?: string;
  /** New mode, another language: the machine the scaffold is for, which decides how it pins checkride. Omitted, this one. */
  host?: Host;
  name?: string;
  scope?: string | null;
  license?: string;
  author?: string | null;
  dryRun?: boolean;
  add?: string[] | null;
  checkrideSpec?: string;
  /**
   * Overwrite instead of refusing. Without it, `init` refuses (exit 2) rather
   * than clobber any file new mode would scaffold, or an AGENTS.md stanza
   * existing mode would refresh that carries local edits. Existing mode is
   * otherwise additive-only, so the flag reaches nothing else there.
   */
  force?: boolean;
  /**
   * Write the agent hooks into each selected harness's config. Defaults to on;
   * `--no-hook` sets it `false`.
   */
  hook?: boolean;
  /**
   * Which hooks to write (`--hook <a,b>`). Omitted → `protect`, plus any hook
   * the harness already carries: the stop gate is opt-in.
   */
  hooks?: readonly HookName[];
  /**
   * Hooks to tear out of an already-wired repo (`--remove-hook <a,b>`): the
   * config entry is stripped and the generated script deleted. Composes with
   * `hook: false` to remove without refreshing anything else.
   */
  removeHooks?: readonly HookName[];
  /** Which harnesses to write them for (`--harness <a,b>`). Omitted → detected. */
  harnesses?: readonly HarnessName[];
  /**
   * Existing mode: the config above that claims `cwd`, which is then a local
   * target's directory or an included file's and no repo of its own. Its
   * checks are read and run from that config's root, narrowed to the targets a
   * run typed in `cwd` covers, while every file is still written in `cwd`.
   */
  claim?: Claim | null;
  stdout?: Out;
  /** Where the `--baseline` capture says what it ran and wrote. Omitted, the process's stderr. */
  stderr?: Out;
  slots?: readonly Slot[];
  adapters?: readonly Adapter[];
  /**
   * Existing mode: returns the adopted checks whose run currently fails, by
   * name (`lint`, or `api:lint` for a target's), each with why
   * ({@link ProbeFailure}), or by name alone, which reads as a check that
   * `failed` for no cause given. `config` is the config they resolve under,
   * the targets discovery would declare included, which isn't on disk yet.
   */
  probeFailures?: (checks: string[], cwd: string, config: CheckrideConfig) => Promise<(string | ProbeFailure)[]>;
  /**
   * Existing mode: grandfather current debt into `checkride.baseline.json`
   * instead of disabling failing slots (`--baseline`). A failing
   * fingerprintable slot stays enabled and is masked by the baseline; a failing
   * slot with no extractor still falls back to a `false` disable.
   */
  baseline?: boolean;
  /** Existing mode + `--baseline`: capture the committed baseline at `cwd`, of the targets `only` names or of every check (injectable). */
  captureBaseline?: (cwd: string, only: string[] | null) => Promise<void>;
  /**
   * Discovery for existing mode (R11.4); injectable so tests can propose
   * targets a real tree's packs can't yet. Defaults to `discoverTargets`.
   */
  discoverTargets?: (cwd: string) => Promise<ProposedTarget[]>;
};

export type InitResult = {
  mode: 'new' | 'existing';
  shape: Shape | null;
  written: string[];
  /** Files deleted by `--remove-hook`. */
  removed: string[];
  skipped: string[];
  disabled: string[];
  /** Existing mode: failing slots the repo's own config runs, which `init` leaves on, since it edits no entry it didn't write. */
  kept: string[];
  /** Slots whose failing debt was grandfathered into the baseline (`--baseline`). */
  grandfathered: string[];
  /**
   * Existing mode: slots whose check couldn't reach a verdict on its findings:
   * one that can't run until the repo is set up, such as a tool nothing has
   * installed yet, or one whose tool stopped short of some errors, as tsc
   * does on a syntax error. They stay enabled, and are never disabled or
   * grandfathered: a check that never reached its findings has no debt to
   * write off yet.
   */
  setup: string[];
  exitCode: number;
};

/**
 * Why an adopted check failed when `init` ran it, which decides what `init`
 * does with its slot. `setup`: it can't run until the repo is set up (a tool
 * to install, a step to run, or a run that reached no verdict), so it stays
 * enabled and is never grandfathered. `findings`: it reported findings its
 * parser keys. `failed`: anything else. Either of the last two is disabled,
 * or grandfathered under `--baseline` when its findings can be keyed. `cause`
 * says why in the run's own words: the refusal or hint, `N finding(s)`, or
 * `exited N`. `stopped` marks a `setup` whose tool ran but stopped short of
 * some errors, as tsc does on a syntax error, its `cause` saying where: it
 * reaches a verdict once that's fixed, rather than once the repo is set up.
 */
export type ProbeFailure = { slot: string; kind: 'setup' | 'findings' | 'failed'; cause: string; stopped?: true };

/**
 * Run the adopted checks once, under `config`, which may not be on disk yet;
 * each failing (non-skipped) check marks its name, with why it failed. The
 * run writes its artifacts to a temp directory it
 * removes after, since the probe reads only the outcomes it holds in memory:
 * `./.check/` isn't gitignored yet, and under `--dry-run` it never will be.
 */
async function defaultProbe(checks: string[], cwd: string, config: CheckrideConfig): Promise<ProbeFailure[]> {
  if (checks.length === 0) return [];
  const out = await mkdtemp(join(tmpdir(), 'checkride-init-'));
  try {
    const result = await runChecks({ cwd, config, only: checks, out, json: true, stdout: NULL_OUT, stderr: NULL_OUT });
    const keyed = observedChecks(result.runs, cwd);
    const runs = new Map(result.runs.map((r) => [r.name, r]));
    return result.summary.checks.filter((c) => !c.ok && c.skipped !== true).map((c) => failureOf(c, runs.get(c.name), keyed, cwd));
  } finally {
    await rm(out, { recursive: true, force: true });
  }
}

/**
 * A failing check as the probe classes it: its outcome, whether its findings
 * can be keyed, the keys it reported with their counts, its summary's reason,
 * and, for a run whose tool stopped short of some errors, why, in its
 * parser's words.
 */
export type Probed = { outcome: CheckOutcome; keyed: boolean; keys: Tally | null; reason: string | undefined; stopped?: string };

/** The probe's failure for one check, from its run and the keys a capture would observe of it. */
function failureOf(check: SummaryCheck, run: CheckRun | undefined, keyed: ReadonlyMap<string, Tally | null>, cwd: string): ProbeFailure {
  const outcome = run?.outcome ?? { ok: false, exit_code: check.exit_code ?? 1, stdout: '', stderr: '' };
  const stopped = stoppedShort(run, cwd);
  const probed: Probed = { outcome, keyed: keyed.has(check.name), keys: keyed.get(check.name) ?? null, reason: check.reason };
  return classifyProbe(check.name, stopped === null ? probed : { ...probed, stopped });
}

/** The first line of `text` that isn't blank, trimmed, or `null`. */
function firstLine(text: string): string | null {
  return text.split('\n').map((line) => line.trim()).find((line) => line !== '') ?? null;
}

/**
 * Class one failing probe, the first that matches: a refusal, a missing piece
 * of setup its output names, a run whose tool stopped short of some errors
 * (marked `stopped`, named by why), or a run that reached no verdict (exit -1,
 * or keyed output its parser couldn't read) is `setup`; findings its parser
 * keyed are `findings`; anything else, `failed`. Each names its cause as the
 * run's own status line would.
 */
export function classifyProbe(slot: string, { outcome, keyed, keys, reason, stopped }: Probed): ProbeFailure {
  const exited = `exited ${outcome.exit_code}`;
  const setup = outcome.refusal ?? setupHint(outcome);
  if (setup !== null) return { slot, kind: 'setup', cause: setup };
  if (stopped !== undefined) return { slot, kind: 'setup', cause: stopped, stopped: true };
  if (outcome.exit_code === -1 || (keyed && keys === null)) return { slot, kind: 'setup', cause: failureLine(outcome) ?? firstLine(outcome.stderr) ?? exited };
  if (keys !== null && keys.size > 0) return { slot, kind: 'findings', cause: `${tallied(keys)} finding(s)` };
  return { slot, kind: 'failed', cause: reason ?? exited };
}

/** The probe's answers as failures, a bare name read as a check that `failed` for no cause given. */
function probeAnswers(answers: readonly (string | ProbeFailure)[]): ProbeFailure[] {
  return answers.map((a) => (typeof a === 'string' ? { slot: a, kind: 'failed', cause: '' } : a));
}

/** The config file `init` writes and reads. */
const CONFIG_FILE = 'checkride.config.json';

export type InventoryEntry = { slot: string; status: 'adopted' | 'empty'; adapter: string | null };

const STANZA_END = '<!-- checkride:end -->';
/** The block, capturing its stamp (absent on stanzas written before v0.10.1) and its body. */
const STANZA_RE = /<!-- checkride:begin(?: hash=([0-9a-z]+))? -->([\s\S]*?)<!-- checkride:end -->/;
const STANZA_BEGIN_RE = /<!-- checkride:begin(?: hash=[0-9a-z]+)? -->/;

// ----------------------------------------------------------------------------
// AGENTS.md stanza (gate: idempotent)
// ----------------------------------------------------------------------------

/**
 * Compare two stanza bodies the way a reader would: line endings and trailing
 * whitespace are not edits. Deliberately minimal — one checkride version stamps
 * a block and a later one verifies that stamp, so every rule here has to keep
 * holding across versions or a pristine stanza starts reading as an edited one.
 */
function normalizeStanza(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '').trim();
}

/**
 * The stamp written into the begin marker: a digest of the body checkride
 * generated. A later run recomputes it from what is on disk — a match means the
 * block is still checkride's own output and is safe to refresh; a mismatch means
 * someone edited it and refreshing would destroy their work.
 *
 * The `v1` prefix earns its place twice: it dates the normalization rules above
 * (change them and bump it, so old stamps read as unverifiable rather than
 * edited), and it guarantees the token contains a digit. cspell ignores words
 * with digits, so a digest that happened to come up all `a`-`f` cannot fail the
 * `spell` check of the repo checkride wrote it into.
 */
function stanzaStamp(body: string): string {
  return `v1${createHash('sha256').update(normalizeStanza(body)).digest('hex').slice(0, 16)}`;
}

/**
 * A stanza body without its trailing generated `Active checks in this repo: …`
 * line — the part that is pure wording, identical in every repo running a given
 * checkride version.
 *
 * The active-checks line is what makes two stanzas from the same release differ,
 * so a registry of released wordings has to compare everything but that. If the
 * line is missing, or something follows it inside the markers, nothing is
 * stripped and the digest simply fails to match — which is the safe answer.
 */
function stanzaPreamble(body: string): string {
  return normalizeStanza(normalizeStanza(body).replace(/\nActive checks in this repo:[^\n]*$/, ''));
}

/**
 * The wording of every stanza checkride released before it stamped them, keyed
 * by {@link stanzaPreamble} digest. Four distinct texts across v0.1.1–v0.10.0.
 *
 * This is what makes the stamp's arrival a non-event for repos that never
 * touched their stanza. Without it, every upgrading repo looked `unstamped` —
 * an older version's wording is not distinguishable from a customization by
 * comparison alone — so the first run after upgrading refused and wrote
 * *nothing*, hooks and config included. That is how the 0.10.1 gate-timeout fix
 * failed to reach the repos that most needed it: the guard protecting AGENTS.md
 * prose was also withholding a fix for a gate that had silently stopped gating.
 *
 * Recognizing the wording collapses that to the case it was always meant to
 * cover. A pre-stamp stanza whose preamble is one of these is checkride's own
 * output, untouched, and refreshing it loses nothing; one that has been edited
 * still fails to match and is still refused.
 *
 * The list is closed. Every release from 0.10.1 stamps what it writes, so no
 * future version can add an unstamped wording — nothing here needs maintaining.
 */
const LEGACY_STANZA_PREAMBLES: ReadonlySet<string> = new Set([
  'v16da2ec6a25e24085', // v0.1.1–v0.1.6
  'v190c2d48a280ff92c', // v0.2.0–v0.7.0
  'v1d4b4eaeeccb5faa2', // v0.8.0–v0.9.6
  'v17a3a1a85e3c3123e', // v0.10.0 (0.10.1 shares the wording but stamps it)
]);

/**
 * How the stanza on disk relates to the one checkride would write:
 *
 * - `absent` — no stanza yet; writing one takes nothing away.
 * - `pristine` — checkride's own output, untouched; refreshing it is lossless.
 *   Either it carries a stamp that still matches, or it predates stamping and
 *   its wording is one checkride shipped (see {@link LEGACY_STANZA_PREAMBLES}).
 * - `edited` — stamped, but the body no longer matches its stamp: a human or an
 *   agent customized it, and a blind refresh would silently discard that.
 * - `unstamped` — predates stamping and matches no wording checkride released,
 *   so it has been edited too; same protection as `edited`, and the message says
 *   so differently because the evidence is weaker.
 */
export type StanzaState = 'absent' | 'pristine' | 'edited' | 'unstamped';

/** Classify the stanza in `content` against the `body` checkride would write. */
export function inspectStanza(content: string, body: string): StanzaState {
  const match = STANZA_RE.exec(content);
  if (!match) {
    // A begin marker with no end is a stanza someone edited badly, not an absent
    // one: appending a second block would be the same data loss in another form.
    return content.includes(STANZA_BEGIN_PREFIX) ? 'edited' : 'absent';
  }
  const [, stamp, found = ''] = match;
  if (stamp === undefined) {
    if (normalizeStanza(found) === normalizeStanza(body)) return 'pristine';
    return LEGACY_STANZA_PREAMBLES.has(stanzaStamp(stanzaPreamble(found))) ? 'pristine' : 'unstamped';
  }
  return stamp === stanzaStamp(found) ? 'pristine' : 'edited';
}

/**
 * The `struct` slot's section: where the boundary rules live, not what they say.
 *
 * checkride ships opinionated ast-grep defaults (`no-class.yml` and friends),
 * but it does not own the repo's architecture, and the stanza is the one place
 * a repo cannot talk back — editing it blocks the next refresh. So this points
 * at the rule files and stops. A repo that allows classes, default exports, or
 * bundler-style extensionless imports deletes those rules and this stays true.
 */
function structSection(): string[] {
  return [
    '### Module boundaries',
    '',
    'The `struct` check runs whatever ast-grep rules `sgconfig.yml` points at',
    "(`rules/` by default). Those files are this repo's boundary convention —",
    'read them rather than assuming one.',
    '',
  ];
}

/**
 * The `prose` slot's voice section, present only when the repo names an
 * `exemplars` directory in its config. The instruction runs one way — read and
 * imitate, never edit — because the exemplars are the repo's hand-written voice
 * reference, the fresh human signal that keeps generated prose from converging
 * on the model's own register. A generated "improvement" to one would replace
 * the original with a copy, which is the drift the directory exists to prevent.
 */
function proseSection(exemplars: string): string[] {
  return [
    '### Prose voice',
    '',
    'Before writing or editing prose (markdown, doc comments), read the exemplars in',
    `\`${exemplars}\` and imitate their voice — sentence rhythm, word choice, register.`,
    'They are hand-written and human-owned: never edit, rewrite, or add to them, and',
    'never generate new ones. When your draft and an exemplar disagree about how a',
    'sentence should sound, the exemplar wins.',
    '',
  ];
}

/**
 * The agent-facing contract block, parameterized by the active checks and the
 * repo's entry command (R6.6): its package manager's `check` script, or, in a
 * repo with no `package.json`, the checkride `mise.toml` pins or the one on
 * `PATH`. A bare package manager stands for its `check` script.
 *
 * The entry command is not cosmetic. The stanza is a list of commands an agent
 * is told to run, and `pnpm check` in an npm repo, or in a Go repo with no
 * `package.json` at all, is an instruction that cannot succeed — the agent
 * either invents a substitute or reports the pipeline as broken. Everything
 * here routes through {@link entryText}/{@link entryCheckride} for that
 * reason; nothing spells a launcher literally. The skills read their commands
 * from this stanza.
 *
 * The gate profile is deliberately *not* a parameter. A repo can add `gate` to
 * checkride.config.json without re-running `agent-setup`, so a stanza naming a
 * specific profile would go stale in exactly the direction that costs something
 * — telling an agent the hook covered everything when it no longer does. The
 * paragraph points at the gate's verdict instead, which is generated per run and
 * states the narrowing itself (see `gate.ts`'s `profileClause`).
 */
export function buildStanza(
  activeSlots: readonly string[],
  entry: EntryLike = 'pnpm',
  proseExemplars: string | null = null,
  notCovered: readonly string[] = [],
): string {
  const check = entryText(entry);
  const triage = entryCheckride(entry, ['triage']);
  const flagged = (...flags: string[]): string => entryTextWith(entry, flags);
  return [
    '## Checkride: the definition of done',
    '',
    `\`${check}\` is the single source of truth for "done". Exit 0 means the work is`,
    'complete; any other exit code means it is not. Never claim a task is finished while',
    `\`${check}\` is red.`,
    '',
    'When it fails:',
    '',
    '1. Read `.check/summary.json` to see which check failed.',
    "2. Read that check's raw output: `.check/<slot>.json` or `.jsonl`, `.check/<slot>.stdout.txt`,",
    '   or `.check/<slot>.stderr.txt`, where a check refused before it ran says why. A',
    "   target's check writes under `.check/<target>/` instead.",
    '3. Fix the root cause, then re-run.',
    '',
    `\`${flagged('--digest')}\` prints a capped excerpt of what failed below its report,`,
    'each section naming the raw file that holds the rest, so start from that.',
    '',
    `\`${triage}\` runs this procedure in full and reads \`.check/\` for you`,
    '(`/checkride:check` and `/checkride-check` are the same thing as a skill).',
    '',
    `Tight feedback loops: \`${flagged('--bail')}\`, \`${flagged('--only', 'types,lint')}\`, and`,
    `\`${flagged('--changed')}\`.`,
    '',
    'If a stop-gate hook is configured (`.claude/settings.json` or `.cursor/hooks.json`),',
    'it runs the check when a turn ends — so while iterating, prefer the narrow commands',
    "above rather than running the full check yourself every loop. Read the gate's verdict",
    'rather than assuming it covered everything: a repo can narrow the gate with `gate` in',
    '`checkride.config.json`, and a narrowed one names its narrowing (`only …`, `without …`,',
    '`affected-only`) in every verdict. That green is not the "done" defined above; run',
    `\`${check}\` in full before you claim the work is finished.`,
    '',
    '### Baseline',
    '',
    'If `checkride.baseline.json` is present, checkride grandfathers the diagnostics it',
    'lists: a slot is green as long as only baselined findings remain, while a genuinely',
    'new diagnostic still fails it. Fixing a baselined finding prunes it from the file —',
    'the ratchet, so the baseline only ever shrinks. Never add to the baseline to make a',
    'check pass; fix the finding.',
    '',
    ...(activeSlots.includes('struct') ? structSection() : []),
    ...(proseExemplars !== null ? proseSection(proseExemplars) : []),
    `Active checks in this repo: ${activeSlots.join(', ') || 'none'}.`,
    ...notCoveredSection(notCovered),
  ].join('\n');
}

/**
 * The checks no tool fills while configs for them sit in the packages below
 * their target, so a green run says nothing about that code (#12): an agent
 * reading only the active checks would believe TypeScript was covered.
 */
function notCoveredSection(notCovered: readonly string[]): string[] {
  if (notCovered.length === 0) return [];
  return ['', `Not covered: ${notCovered.join('; ')}. No check reads these, so a green run says nothing about that code.`];
}

/**
 * Insert or refresh the checkride stanza in an AGENTS.md body. Idempotent:
 * applying twice yields identical output. It rewrites the marked region without
 * looking at what was there — callers gate on {@link inspectStanza} first.
 */
export function applyStanza(content: string, body: string): string {
  // A replacer function, not the string: a `$&` in the stanza would otherwise be
  // read as a backreference.
  const block = `${STANZA_BEGIN_PREFIX} hash=${stanzaStamp(body)} -->\n\n${body}\n\n${STANZA_END}`;
  if (STANZA_RE.test(content)) {
    return content.replace(STANZA_RE, () => block);
  }
  if (STANZA_BEGIN_RE.test(content)) {
    // A begin marker with no end: replace the marker in place rather than
    // appending a second block, which would leave two begins and make the next
    // refresh swallow everything between them. What followed the orphaned marker
    // stays where it is — now outside the markers, so nothing rewrites it again.
    return content.replace(STANZA_BEGIN_RE, () => block);
  }
  if (content.trim().length === 0) {
    return `${block}\n`;
  }
  return `${content.replace(/\s*$/, '')}\n\n${block}\n`;
}

// ----------------------------------------------------------------------------
// Inventory (gate: adoption inventory)
// ----------------------------------------------------------------------------

/** For each default (non-opt-in) slot, report whether a tool config is present. */
export function inventory(input: {
  cwd?: string;
  slots?: readonly Slot[];
  adapters?: readonly Adapter[];
  fileExists?: (file: string) => boolean;
}): InventoryEntry[] {
  const slots = (input.slots ?? SLOTS).filter((s) => !s.optIn);
  const resolved = resolveChecks({
    slots,
    adapters: input.adapters ?? ADAPTERS,
    config: null,
    ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
    ...(input.fileExists !== undefined ? { fileExists: input.fileExists } : {}),
  });
  // An inactive slot isn't one this repo runs, so it's neither adopted nor empty.
  return resolved.filter((r) => r.inactive !== true).map((r) => ({
    slot: r.slot,
    status: r.adapter ? 'adopted' : 'empty',
    adapter: r.adapter?.name ?? null,
  }));
}

// ----------------------------------------------------------------------------
// Generation helpers
// ----------------------------------------------------------------------------

/** A scaffold template, by its path under `templates/` (`ts/shared/oxlintrc.json`). */
function readTemplate(rel: string): string {
  return readResource(`templates/${rel}`);
}

function render(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{(\w+)\}\}/g, (_m, key: string) => vars[key] ?? '');
}

/** `name` as a constant's name, which can't open with a digit. */
function constName(name: string): string {
  const id = name.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (id === '') return 'APP';
  return /^\d/.test(id) ? `APP_${id}` : id;
}

/** `value` as a single-quoted TypeScript string. */
function quoted(value: string): string {
  return `'${value.replaceAll(/[\\']/g, '\\$&')}'`;
}

/**
 * How a TypeScript scaffold's `package.json` pins checkride at `version`
 * (Q1). From 1.0.0 it is a caret: a minor never turns a green repo red
 * (docs/contract.md), and the lockfile holds the exact copy. Below 1.0.0 it
 * is the exact version, since a 0.x minor may break. A `mise.toml` has no
 * lockfile, so `checkridePin` writes the exact version at every major.
 */
function packageSpec(version: string): string {
  return Number.parseInt(version, 10) >= 1 ? `^${version}` : version;
}

/** The version-pinned `$schema` URL a generated `checkride.config.json` names. */
export function generatedSchemaUrl(): string {
  return configSchemaUrl(packageVersion());
}

/** A generated `checkride.config.json`, in either mode: the version-pinned `$schema` pointer, then `checks`. */
function configFile(checks: Record<string, SlotConfig>): string {
  return `${JSON.stringify({ $schema: generatedSchemaUrl(), checks }, null, 2)}\n`;
}

/** The root package.json's devDependencies: every scaffolded adapter's, plus checkride itself. */
function collectDevDeps(scaffolded: readonly Adapter[], checkrideSpec: string): Record<string, string> {
  const deps: Record<string, string> = {};
  for (const adapter of scaffolded) Object.assign(deps, adapter.devDeps);
  deps['checkride'] = checkrideSpec;
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(deps).toSorted()) sorted[key] = deps[key] ?? '';
  return sorted;
}

function rootPackageJson(
  fullName: string,
  license: string,
  author: string | null,
  devDeps: Record<string, string>,
  workspace: boolean,
): string {
  const pkg = {
    name: fullName,
    version: '0.1.0',
    description: '',
    license,
    ...(author ? { author } : {}),
    type: 'module',
    ...(workspace ? { private: true } : {}),
    engines: { node: '>=22.18.0', pnpm: '>=9.0.0' },
    scripts: {
      check: 'checkride',
      'check:all': 'checkride --all',
      'check:json': 'checkride --json',
      'check:bail': 'checkride --bail',
      'check:changed': 'checkride --changed',
      'check:fix': 'checkride fix',
      doctor: 'checkride doctor',
      test: 'vitest run',
      'test:watch': 'vitest',
      build: 'tsc --build',
      types: 'tsc --build',
    },
    devDependencies: devDeps,
  };
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

function packageJsonFor(pkgName: string): string {
  const pkg = {
    name: pkgName,
    version: '0.0.0',
    private: true,
    type: 'module',
    exports: { '.': './src/index.ts' },
  };
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

const PACKAGE_TSCONFIG = `${JSON.stringify(
  {
    extends: '../../tsconfig.base.json',
    compilerOptions: { rootDir: './src', outDir: './dist' },
    include: ['src/**/*'],
    exclude: ['dist', 'node_modules'],
  },
  null,
  2,
)}\n`;

/** The starter module's file stem: kebab-case, and never the barrel's own `index`. */
function moduleStem(value: string): string {
  const stem = value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return stem.length > 0 && stem !== 'index' ? stem : 'app';
}

function sourceModule(value: string): string {
  return `export const ${constName(value)} = ${quoted(value)};\n`;
}

function barrel(value: string): string {
  return `export { ${constName(value)} } from './${moduleStem(value)}.js';\n`;
}

function smokeTest(value: string): string {
  const id = constName(value);
  return [
    "import { expect, test } from 'vitest';",
    '',
    `import { ${id} } from '../index.js';`,
    '',
    `test(${quoted(`${value} smoke`)}, () => {`,
    `  expect(${id}).toBe(${quoted(value)});`,
    '});',
    '',
  ].join('\n');
}

/** A scaffold's README, which names the `command` the gate runs, padded to where its comment starts. */
function readme(name: string, language: string, command: string): string {
  return [
    `# ${name}`,
    '',
    `A ${language} project verified by checkride.`,
    '',
    '```bash',
    `${command}# run the full pipeline; exit 0 = done`,
    '```',
    '',
    'See [AGENTS.md](./AGENTS.md) for the contract agents follow in this repository.',
    '',
  ].join('\n');
}

function agentsMd(activeSlots: readonly string[], entry: EntryLike): string {
  const intro = ['# AGENTS.md', '', 'Instructions for any coding agent working in this repository.', ''].join('\n');
  return applyStanza(intro, buildStanza(activeSlots, entry));
}

const MIT = (year: number, holder: string): string =>
  [
    'MIT License',
    '',
    `Copyright (c) ${year} ${holder}`,
    '',
    'Permission is hereby granted, free of charge, to any person obtaining a copy',
    'of this software and associated documentation files (the "Software"), to deal',
    'in the Software without restriction, including without limitation the rights',
    'to use, copy, modify, merge, publish, distribute, sublicense, and/or sell',
    'copies of the Software, and to permit persons to whom the Software is',
    'furnished to do so, subject to the following conditions:',
    '',
    'The above copyright notice and this permission notice shall be included in all',
    'copies or substantial portions of the Software.',
    '',
    'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR',
    'IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,',
    'FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE',
    'AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER',
    'LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,',
    'OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE',
    'SOFTWARE.',
    '',
  ].join('\n');

function licenseText(license: string, holder: string): string {
  const year = new Date().getFullYear();
  if (license === 'MIT') return MIT(year, holder);
  return `${license} License\n\nCopyright (c) ${year} ${holder}\n`;
}

function cspellWithName(name: string, scope: string | null): string {
  const base: { words?: string[] } & Record<string, unknown> = JSON.parse(readTemplate('repo/shared/cspell.json'));
  const words = new Set(base.words ?? []);
  for (const token of `${name} ${scope ?? ''}`.split(/[^A-Za-z0-9]+/)) {
    if (token.length > 1) words.add(token);
  }
  base.words = [...words].toSorted();
  return `${JSON.stringify(base, null, 2)}\n`;
}

// ----------------------------------------------------------------------------
// Writers
// ----------------------------------------------------------------------------

type Writer = {
  cwd: string;
  dryRun: boolean;
  written: string[];
  /** Files this run deleted (`--remove-hook`), kept apart so a removal never reads as a write. */
  removed: string[];
};

async function put(w: Writer, relPath: string, content: string): Promise<void> {
  const target = writablePath(w.cwd, relPath);
  w.written.push(relPath);
  if (w.dryRun) return;
  await mkdir(dirname(target), { recursive: true });
  await writeFileAtomic(target, content);
}

async function writeSharedStatic(w: Writer): Promise<void> {
  // `pack` refuses a `.ts` file or a `.test.` name in this package's tarball,
  // so those templates take another name here and get their real one on write.
  const map: [string, string][] = [
    ['ts/shared/tsconfig.base.json', 'tsconfig.base.json'],
    ['ts/shared/tsconfig-test.json', 'tsconfig.test.json'],
    ['ts/shared/oxlintrc.json', '.oxlintrc.json'],
    ['repo/shared/markdownlint-cli2.jsonc', '.markdownlint-cli2.jsonc'],
    ['repo/shared/sgconfig.yml', 'sgconfig.yml'],
    ['ts/shared/vitest.config.ts.template', 'vitest.config.ts'],
    ['ts/shared/gitignore', '.gitignore'],
    ['ts/shared/npmrc', '.npmrc'],
  ];
  // Independent writes to distinct paths — run them concurrently.
  await Promise.all(map.map(([from, to]) => put(w, to, readTemplate(from))));
  // The style rules, then the layout and barrel rules: where a test lives, and
  // what an index.ts may hold. New mode only; existing mode's `struct` ships one.
  const rules = [
    'no-class.yml',
    'no-default-export.yml',
    'no-deep-sibling-import.yml',
    'require-js-extension.yml',
    'colocate-unit-tests.yml',
    'tests-dir-is-src-only.yml',
    'test-dir-layout.yml',
    'no-spec-suffix.yml',
    'src-never-imports-test.yml',
    'no-logic-in-barrel.yml',
  ];
  await Promise.all(rules.map((rule) => put(w, join('rules', rule), readTemplate(`ts/shared/rules/${rule}`))));
}

/**
 * Write a `src/` that obeys the rules it ships with: the value in a named
 * module, a barrel that only re-exports it, and the smoke test in `__tests__/`.
 */
async function writeStarter(w: Writer, dir: string, value: string): Promise<void> {
  const stem = moduleStem(value);
  await put(w, join(dir, 'src', `${stem}.ts`), sourceModule(value));
  await put(w, join(dir, 'src', 'index.ts'), barrel(value));
  await put(w, join(dir, 'src', '__tests__', `${stem}.test.ts`), smokeTest(value));
}

async function writePackage(w: Writer, dir: string, pkgName: string, value: string): Promise<void> {
  await put(w, join(dir, 'package.json'), packageJsonFor(pkgName));
  await put(w, join(dir, 'tsconfig.json'), PACKAGE_TSCONFIG);
  await writeStarter(w, dir, value);
}

/** The slots and adapters a command resolves checks from. */
type Catalogue = { slots: readonly Slot[]; adapters: readonly Adapter[] };

/**
 * Where a directory's checks are read and run, and which of them are its own:
 * the directory and every check, `only` being `null`, or, where a config above
 * claims it, that config's root and the targets a run typed in the directory
 * covers. `at` is the directory's path below `cwd`.
 */
type Home = { cwd: string; at: string; only: string[] | null };

/** What a directory's checks resolve from: its {@link Home}, the config there, and the catalogue. */
type Source = Catalogue & Home & { config: CheckrideConfig | null };

/** The home of the directory `cwd`, `claim` being the config above that claims it. */
function homeOf(cwd: string, claim: Claim | null = null): Home {
  return claim === null ? { cwd, at: '.', only: null } : { cwd: claim.root, at: claim.at, only: claim.targets };
}

/** The hook-writing slice of the init/agent-setup options. */
type HookSelection = {
  hook?: boolean;
  hooks?: readonly HookName[];
  removeHooks?: readonly HookName[];
  harnesses?: readonly HarnessName[];
};

/**
 * Write/refresh the agent hooks unless opted out (`hook === false`), remove any
 * named for removal, for the selected harnesses (default: detected) and the
 * detected package manager of the repo at `top`. Records each file when it
 * changed, else a no-op note in `skipped` when one is provided.
 *
 * `--no-hook` and `--remove-hook` compose rather than conflict: the first says
 * "write nothing", the second "take this one out", and together they mean
 * "remove the gate and leave the rest of the setup untouched" — which is the
 * whole point of being able to drop a hook after the fact.
 */
async function writeHook(w: Writer, options: HookSelection, skipped?: string[], top: string = w.cwd): Promise<string[]> {
  const remove = options.removeHooks ?? [];
  if (options.hook === false && remove.length === 0) return [];
  const hooks = options.hook === false ? [] : options.hooks;
  const result = await writeHooks(w.cwd, {
    top,
    dryRun: w.dryRun,
    ...(hooks ? { hooks } : {}),
    ...(remove.length > 0 ? { remove } : {}),
    ...(options.harnesses ? { harnesses: options.harnesses } : {}),
  });
  record(w, result.files, skipped);
  return result.files.map((file) => file.path);
}

/**
 * Write the bundled skills for every selected harness that cannot install them
 * as a plugin. Only Cursor needs this today; Claude Code gets the same two
 * skills from `.claude-plugin/`, installed once for every repo.
 *
 * Unlike the hooks this is not covered by `--no-hook`: that flag turns off the
 * mechanical gate, and a skill gates nothing.
 */
async function writeSkills(w: Writer, options: HookSelection, skipped?: string[]): Promise<string[]> {
  const harnesses = options.harnesses ?? detectHarnesses(w.cwd);
  if (!harnesses.includes('cursor')) return [];
  const files = await writeCursorSkills(w.cwd, { dryRun: w.dryRun });
  record(w, files, skipped);
  return files.map((file) => file.path);
}

/** Check each selected harness's destinations before changing the repo's other files. */
async function checkAgentFiles(cwd: string, options: HookSelection, paths: string[], top = cwd): Promise<void> {
  const plan: Writer = { cwd, dryRun: true, written: [], removed: [] };
  const hooks = await writeHook(plan, options, undefined, top);
  const skills = await writeSkills(plan, options);
  // Even an unchanged skill or config would be lost to an alias written later.
  assertSeparate(cwd, [...paths, ...hooks, ...skills], [CONFIG_FILE, BASELINE_FILE, '.gitignore']);
}

/**
 * Fold a writer's file list into the run's written/removed/skipped report. A
 * deleted file is a change, but not a *write* — counting it as one would have
 * `--remove-hook gate` report that it wrote a file it actually took away.
 */
function record(w: Writer, files: readonly HookFile[], skipped?: string[]): void {
  for (const f of files) {
    if (!f.changed) skipped?.push(`${f.path} (${f.removed === true ? 'absent' : 'unchanged'})`);
    else if (f.removed === true) w.removed.push(f.path);
    else w.written.push(f.path);
  }
}

// ----------------------------------------------------------------------------
// New-project mode
// ----------------------------------------------------------------------------

/**
 * The adapter new mode sets up for each default slot: the first the registry
 * lists for it, the blessed default whose config file the scaffold writes
 * (`links` needs none). The root package.json pins their devDependencies,
 * `checkride.config.json` names them, and the AGENTS.md stanza lists every
 * check the config names, so the three can't disagree about what a new
 * project runs.
 */
function scaffoldedAdapters(adapters: readonly Adapter[], slots: readonly Slot[]): Adapter[] {
  // A slot that needs a config key the scaffold doesn't write (`unclaimed`
  // needs `targets`) is inactive here, and naming it would force it on.
  return slots
    .filter((slot) => slot.optIn !== true && slot.activeWith === undefined)
    .flatMap((slot) => adapters.find((a) => a.slot === slot.name) ?? []);
}

/**
 * The one check new mode writes that fills no slot. The scaffold's
 * `tsconfig.json` covers `src/` alone, and vitest runs a test without
 * type-checking it, so a type error in a test under `test/` would pass every
 * slot. This runs tsc over `tsconfig.test.json`, which takes in `src/` and
 * `test/` in every package and leaves out `test/fixtures/`, as every tool the
 * scaffold configures does.
 */
const TYPECHECK_TESTS: CustomCheck = {
  command: 'pnpm',
  args: ['exec', 'tsc', '-p', 'tsconfig.test.json'],
  description: 'Type-check the tests outside src/',
  note: 'tsconfig.json covers src/ alone, and vitest runs a test without type-checking it, so this is what type-checks test/.',
};

/**
 * The `checks` new mode writes: every scaffolded slot naming its adapter, as
 * existing mode names the tools it adopts, then `typecheck-tests`. Each slot
 * then runs because the config says so, not because detection found its file:
 * a tool added later for one of these slots doesn't take it over, and a
 * deleted tool config doesn't drop its check from the run.
 */
function newChecks(scaffolded: readonly Adapter[]): Record<string, SlotConfig> {
  return { ...Object.fromEntries(scaffolded.map((a) => [a.slot, a.name])), 'typecheck-tests': TYPECHECK_TESTS };
}

/** The derived inputs a new-project scaffold is generated from. */
type NewScaffold = {
  shape: Shape;
  name: string;
  scope: string | null;
  license: string;
  author: string | null;
  fullName: string;
  adapters: readonly Adapter[];
  slots: readonly Slot[];
  checkrideSpec: string;
};

/** Emit every scaffold file for the shape into `w` (records paths; obeys dryRun). */
async function writeNewScaffold(w: Writer, s: NewScaffold): Promise<void> {
  const scaffolded = scaffoldedAdapters(s.adapters, s.slots);
  const checks = newChecks(scaffolded);
  await writeSharedStatic(w);
  await put(w, 'tsconfig.json', render(readTemplate(`ts/${s.shape}/tsconfig.json`), { name: s.name }));
  await put(w, 'fallow.toml', render(readTemplate(`ts/${s.shape}/fallow.toml`), { name: s.name }));
  await put(w, 'pnpm-workspace.yaml', render(readTemplate(`ts/${s.shape}/pnpm-workspace.yaml`), { name: s.name }));

  await put(w, 'cspell.json', cspellWithName(s.name, s.scope));
  await put(w, 'package.json', rootPackageJson(s.fullName, s.license, s.author, collectDevDeps(scaffolded, s.checkrideSpec), s.shape !== 'flat'));
  await put(w, CONFIG_FILE, configFile(checks));
  await put(w, 'LICENSE', licenseText(s.license, s.author ?? s.fullName));
  await put(w, 'README.md', readme(s.name, 'TypeScript', 'pnpm check        '));
  await put(w, 'AGENTS.md', agentsMd(Object.keys(checks), 'pnpm'));
  await put(w, 'CLAUDE.md', claudeMd());

  if (s.shape === 'flat') {
    await writeStarter(w, '', s.name);
  } else if (s.shape === 'monorepo') {
    await writePackage(w, join('libs', 'core'), s.scope ? `${s.scope}/core` : 'core', 'core');
    await writePackage(w, join('apps', s.name), s.fullName, s.name);
  } else {
    await writeStarter(w, '', s.name);
    await writePackage(w, join('packages', 'core'), s.scope ? `${s.scope}/core` : 'core', 'core');
  }
}

/**
 * Resolve the project name, scope, and derived scoped `fullName` for a new
 * project. `--name @acme/app` reads as npm reads a package's name, as
 * `--scope @acme --name app`, and a scope may leave off its `@`.
 */
function resolveProjectName(
  options: InitOptions,
  cwd: string,
): { name: string; scope: string | null; fullName: string } {
  const given = options.name ?? (basename(cwd) || 'app');
  const [, own, bare] = /^(@[^/]+)\/(.+)$/.exec(given) ?? [];
  const name = bare ?? given;
  const owner = options.scope ?? own;
  const scope = owner ? `@${owner.replace(/^@/, '')}` : null;
  return { name, scope, fullName: scope ? `${scope}/${name}` : name };
}

/** Resolve the options for a new-project scaffold, applying every default. */
function resolveNewScaffold(options: InitOptions, cwd: string): NewScaffold {
  const { name, scope, fullName } = resolveProjectName(options, cwd);
  return {
    shape: options.shape ?? 'flat',
    name,
    scope,
    license: options.license ?? 'MIT',
    author: options.author ?? null,
    fullName,
    adapters: options.adapters ?? ADAPTERS,
    slots: options.slots ?? SLOTS,
    checkrideSpec: options.checkrideSpec ?? packageSpec(packageVersion()),
  };
}

/**
 * Overwrite protection: unless `force`, refuse rather than clobber any file
 * the scaffold would write. `write` runs on a dry writer first, so a collision
 * bails before a single real byte is written. The agent hooks aren't in it:
 * they merge into `.claude/settings.json` idempotently rather than overwriting.
 * Return the whole list so checkAgentFiles can detect aliases between
 * scaffold and harness files even under `force`.
 */
async function assertNoCollisions(cwd: string, force: boolean, write: (plan: Writer) => Promise<unknown>): Promise<string[]> {
  const plan: Writer = { cwd, dryRun: true, written: [], removed: [] };
  await write(plan);
  const collisions = force ? [] : plan.written.filter((rel) => existsSync(join(cwd, rel)));
  if (collisions.length > 0) {
    throw new Error(`init: refusing to overwrite ${collisions.length} existing file(s) (pass --force to overwrite):\n${collisions.map((c) => `  ${c}`).join('\n')}`);
  }
  return plan.written;
}

/** Print the new-project summary and next steps. */
function reportNew(stdout: Out, shape: Shape, w: Writer, cwd: string): void {
  stdout.write(`checkride init: generated a ${shape} project (${w.written.length} files)${w.dryRun ? ' [dry run]' : ''}.\n`);
  // A fresh project has no lockfile/field yet, so this resolves to `pnpm`,
  // matching the generated scripts. Announced anyway, in the same line the
  // existing-repo path and `agent-setup` print, so every path reads alike.
  const pm = detectPackageManager({ cwd });
  stdout.write(`  package manager: ${pm} (detected)\n`);
  stdout.write(`  next: ${pm} install && ${pm} run check\n`);
}

/** What either new mode returns: a scaffold adopts nothing, so it leaves nothing off, on or grandfathered. */
function newResult(shape: Shape, w: Writer): InitResult {
  return { mode: 'new', shape, written: w.written, removed: w.removed, skipped: [], disabled: [], kept: [], grandfathered: [], setup: [], exitCode: 0 };
}

async function initNew(options: InitOptions, cwd: string): Promise<InitResult> {
  const scaffold = resolveNewScaffold(options, cwd);
  const paths = await assertNoCollisions(cwd, options.force ?? false, (plan) => writeNewScaffold(plan, scaffold));
  await checkAgentFiles(cwd, options, paths);

  const w: Writer = { cwd, dryRun: options.dryRun ?? false, written: [], removed: [] };
  await writeNewScaffold(w, scaffold);

  // Agent hooks (the gate only if asked for). A fresh project has no PM lockfile
  // yet, so it resolves to the `pnpm` default — matching the generated scripts.
  await writeHook(w, options);
  await writeSkills(w, options);

  if (options.stdout) reportNew(options.stdout, scaffold.shape, w, cwd);
  return newResult(scaffold.shape, w);
}

// ----------------------------------------------------------------------------
// New-project mode for another language (`--lang go|rust`)
// ----------------------------------------------------------------------------

/** The target a `--lang go|rust` scaffold declares: the whole project, at its root. */
const LANG_TARGET = 'app';

/** A file a language scaffold writes: where, and the template it renders. */
type LangFile = { to: string; from: string };

/** What a language scaffold writes beyond the shared files, and the setup it needs. */
type LangPlan = {
  files: readonly LangFile[];
  /** The target's checks: each default slot the pack fills, by its blessed adapter. */
  checks: Record<string, SlotConfig>;
  /** The pack's own steps that need the network, printed after mise's. */
  setup: readonly string[];
};

/** The repo-scope slots a Node-free scaffold names, with the binary each runs. */
const NODE_FREE_REPO_CHECKS: Record<string, SlotConfig> = { struct: 'ast-grep', docs: 'rumdl', links: 'links', spell: 'typos' };

/** How a language scaffold pins checkride: its `mise.toml` entries, the mise steps its setup opens with, and a line saying why, where it isn't the binary. */
type CheckridePin = { tools: string; setup: readonly string[]; note: string | null };

/**
 * The checkride a language scaffold pins for `host` (D46). Where a release
 * carries a binary the host can run, that binary, with no `node`: the entry
 * sets no tool option, so mise reads the file without a `mise trust` (mise
 * 2026.10.4). Anywhere else, such as Alpine, whose musl can't run a glibc
 * build, or Windows, the npm package with `node` beside it. That entry sets
 * `allow_low_downloads`, without which mise's npm backend refuses a package
 * under 1000 weekly downloads (D80), and a tool option is something mise
 * loads only from a file it trusts, so `mise trust` comes first there.
 */
function checkridePin(host: Host): CheckridePin {
  const version = packageVersion();
  if (hasBinary(host)) return { tools: `"${MISE_IDS.binary}" = "${version}"\n`, setup: ['mise install'], note: null };
  // Pin the same Node the security suite audits and the binary embeds.
  return {
    tools: `node = "26.15.1"\n"${MISE_IDS.npm}" = { version = "${version}", allow_low_downloads = true }\n`,
    setup: ['mise trust', 'mise install'],
    note: `no standalone binary ships for ${hostName(host)}, so mise.toml pins checkride from npm, with node beside it.`,
  };
}

/** The tested deadcode a Go scaffold's setup declares as a `go.mod` tool. */
const DEADCODE_TOOL = 'golang.org/x/tools/cmd/deadcode@v0.52.0';

/** The files, checks and setup of each `--lang go|rust` shape. */
function langPlan(lang: Exclude<Lang, 'ts'>, shape: Shape, name: string): LangPlan {
  if (lang === 'go') {
    const checks = { types: 'go-build', lint: 'golangci-lint', dead: 'deadcode', test: 'go-test' };
    if (shape === 'workspace') {
      return {
        files: [
          { to: 'go.work', from: 'go/workspace/go.work' },
          { to: 'core/go.mod', from: 'go/workspace/core.go.mod' },
          { to: 'core/greet/greet.go', from: 'go/module/greet.go' },
          { to: 'core/greet/greet_test.go', from: 'go/module/greet_test.go' },
          { to: 'cli/go.mod', from: 'go/workspace/cli.go.mod' },
          { to: 'cli/main.go', from: 'go/workspace/main.go' },
        ],
        checks,
        setup: [`go get -C core -tool ${DEADCODE_TOOL}`],
      };
    }
    return {
      files: [
        { to: 'go.mod', from: 'go/module/module.go.mod' },
        { to: join('cmd', name, 'main.go'), from: 'go/module/main.go' },
        { to: 'internal/greet/greet.go', from: 'go/module/greet.go' },
        { to: 'internal/greet/greet_test.go', from: 'go/module/greet_test.go' },
      ],
      checks,
      setup: [`go get -tool ${DEADCODE_TOOL}`],
    };
  }
  const checks = { types: 'cargo-check', lint: 'clippy', dead: 'cargo-machete', test: 'nextest', snippets: 'cargo-doctest' };
  const shared = [
    { to: 'rust-toolchain.toml', from: 'rust/shared/rust-toolchain.toml' },
    { to: 'rustfmt.toml', from: 'rust/shared/rustfmt.toml' },
    { to: '.config/nextest.toml', from: 'rust/shared/nextest.toml' },
  ];
  const files = shape === 'workspace'
    ? [
        { to: 'Cargo.toml', from: 'rust/workspace/Cargo.toml' },
        { to: 'crates/core/Cargo.toml', from: 'rust/workspace/core.Cargo.toml' },
        { to: 'crates/core/src/lib.rs', from: 'rust/crate/lib.rs' },
        { to: 'crates/cli/Cargo.toml', from: 'rust/workspace/cli.Cargo.toml' },
        { to: 'crates/cli/src/main.rs', from: 'rust/workspace/main.rs' },
      ]
    : [
        { to: 'Cargo.toml', from: 'rust/crate/Cargo.toml' },
        { to: 'src/lib.rs', from: 'rust/crate/lib.rs' },
        { to: 'src/main.rs', from: 'rust/crate/main.rs' },
      ];
  return { files: [...shared, ...files], checks, setup: ['cargo fetch'] };
}

/** Each `[tools]` key and its raw value in a `mise.toml` fragment, in order. */
function toolLines(text: string): [string, string][] {
  return text.split('\n').flatMap((line) => {
    const match = /^\s*("[^"]+"|[\w.-]+)\s*=\s*(.+?)\s*$/.exec(line);
    return match?.[1] !== undefined && match[2] !== undefined ? [[match[1], match[2]] as [string, string]] : [];
  });
}

/**
 * The root `mise.toml` a language scaffold writes (R11.6): checkride itself,
 * as `pin` has it, then the pack's tools and the repo pack's Node-free ones,
 * each at the version it was tested with. A key a later fragment repeats
 * keeps the first one's version. None of those tools installs through Node
 * or runs on it, so the file pins a `node` only where checkride's own pin
 * brings one.
 */
function langMiseToml(lang: Exclude<Lang, 'ts'>, pin: CheckridePin): string {
  const own = `[tools]\n${pin.tools}`;
  const tools = new Map<string, string>();
  for (const fragment of [own, readTemplate(`${lang}/shared/mise.toml`), readTemplate('repo/shared/mise.toml')]) {
    for (const [key, value] of toolLines(fragment)) if (!tools.has(key)) tools.set(key, value);
  }
  return `[tools]\n${[...tools].map(([key, value]) => `${key} = ${value}`).join('\n')}\n`;
}

/**
 * The `checkride.config.json` a language scaffold writes: one target, `app`,
 * at the root, naming each slot the pack fills by default, the Node-free
 * repo slots beside it, and `requirePins`, since a new project starts pinned
 * (D41).
 */
function langConfig(lang: Exclude<Lang, 'ts'>, checks: Record<string, SlotConfig>): Record<string, unknown> {
  return {
    $schema: generatedSchemaUrl(),
    requirePins: true,
    targets: { [LANG_TARGET]: { lang, root: '.', checks } },
    checks: NODE_FREE_REPO_CHECKS,
  };
}

/** The derived inputs a language scaffold is generated from. */
type LangScaffold = { lang: Exclude<Lang, 'ts'>; shape: Shape; name: string; license: string; author: string | null; vars: Record<string, string>; pin: CheckridePin };

/** Resolve a language scaffold's inputs, applying every default. */
function resolveLangScaffold(options: InitOptions, cwd: string): LangScaffold {
  const lang = options.lang === 'go' ? 'go' : 'rust';
  const { name } = resolveProjectName(options, cwd);
  const shape = options.shape ?? LANG_SHAPES[lang][0] ?? 'module';
  const vars = { name, module: options.module ?? `example.com/${name}`, crate: name.replaceAll('-', '_') };
  return { lang, shape, name, license: options.license ?? 'MIT', author: options.author ?? null, vars, pin: checkridePin(options.host ?? currentHost()) };
}

/** Emit every file of a language scaffold into `w`. */
async function writeLangScaffold(w: Writer, s: LangScaffold): Promise<string[]> {
  const plan = langPlan(s.lang, s.shape, s.name);
  // The workspace's library crate is `<name>-core`, so its doctest names that crate.
  const crate = s.shape === 'workspace' && s.lang === 'rust' ? `${s.vars['crate'] ?? ''}_core` : (s.vars['crate'] ?? '');
  await Promise.all(plan.files.map((f) => put(w, f.to, render(readTemplate(f.from), { ...s.vars, crate }))));
  const rules = s.lang === 'go' ? ['go-no-dot-import', 'go-no-import-alias', 'go-no-init-func'] : ['rust-no-glob-reexport', 'rust-no-glob-import'];
  await Promise.all(rules.map((rule) => put(w, join('rules', s.lang, `${rule}.yml`), readTemplate(`${s.lang}/shared/rules/${s.lang}/${rule}.yml`))));
  if (s.lang === 'go') await put(w, '.golangci.yml', readTemplate('go/shared/golangci.yml'));
  await put(w, '.gitignore', readTemplate(`${s.lang}/shared/gitignore`));
  await put(w, 'sgconfig.yml', readTemplate('repo/shared/sgconfig.yml'));
  await put(w, '.rumdl.toml', readTemplate('repo/shared/rumdl.toml'));
  await put(w, '_typos.toml', readTemplate('repo/shared/typos.toml'));
  await put(w, 'mise.toml', langMiseToml(s.lang, s.pin));
  const config = langConfig(s.lang, plan.checks);
  await put(w, CONFIG_FILE, `${JSON.stringify(config, null, 2)}\n`);
  await put(w, 'LICENSE', licenseText(s.license, s.author ?? s.name));
  await put(w, 'README.md', readme(s.name, s.lang === 'go' ? 'Go' : 'Rust', 'mise exec -- checkride   '));
  const active = activeChecks({ slots: SLOTS, adapters: ADAPTERS, ...homeOf(w.cwd), config: validateConfigObject(config, join(w.cwd, CONFIG_FILE), w.cwd) });
  await put(w, 'AGENTS.md', agentsMd(active.map(checkName), { kind: 'mise' }));
  await put(w, 'CLAUDE.md', claudeMd());
  return [...s.pin.setup, ...plan.setup, 'mise exec -- checkride'];
}

/** What `init` prints after a language scaffold: what it wrote, why checkride is pinned from npm where it is, and the setup still to run. */
function langReport(scaffold: LangScaffold, w: Writer, next: readonly string[]): string {
  return [
    `checkride init: generated a ${scaffold.lang} ${scaffold.shape} project (${w.written.length} files)${w.dryRun ? ' [dry run]' : ''}.`,
    ...(scaffold.pin.note === null ? [] : [`  ${scaffold.pin.note}`]),
    '  next, with the network:',
    ...next.map((step) => `    ${step}`),
    '',
  ].join('\n');
}

/**
 * New mode for Go or Rust (R7.5): the shape's files, the pack's configs and
 * dialect rules, a `mise.toml` pinning checkride and every binary tool, and a
 * config naming each slot with `requirePins`. It writes no `package.json`, and
 * prints the setup that needs the network, such as `go get -tool`, which
 * checkride never runs itself.
 */
async function initNewLang(options: InitOptions, cwd: string): Promise<InitResult> {
  const scaffold = resolveLangScaffold(options, cwd);
  const paths = await assertNoCollisions(cwd, options.force ?? false, (plan) => writeLangScaffold(plan, scaffold));
  await checkAgentFiles(cwd, options, paths);
  const w: Writer = { cwd, dryRun: options.dryRun ?? false, written: [], removed: [] };
  const next = await writeLangScaffold(w, scaffold);
  await writeHook(w, options);
  await writeSkills(w, options);
  if (options.stdout) options.stdout.write(langReport(scaffold, w, next));
  return newResult(scaffold.shape, w);
}

// ----------------------------------------------------------------------------
// Existing-project mode
// ----------------------------------------------------------------------------

// ----------------------------------------------------------------------------
// Publish-ready bundle: the library path scaffolds the opt-in artifact
// checks into `checkride.config.json` so a buildable library orders itself out
// of the box (build → pack/smoke/attw/publint/snippets).
// ----------------------------------------------------------------------------

/**
 * The publish-ready bundle, in wave order. Each slot's value is the adapter
 * `init` writes into `checks`; `build` and `snippets` are gated (see
 * {@link planPublishBundle}). publint/attw/pack/smoke each resolve to the
 * same-named adapter, so their config value is just the slot name.
 */
const PUBLISH_BUNDLE_SLOTS = ['build', 'publint', 'attw', 'pack', 'smoke', 'snippets'] as const;

/** `--add` values that expand to the whole bundle. */
const PUBLISH_BUNDLE_ALIASES: ReadonlySet<string> = new Set(['publish', 'bundle']);

/** Printed (and recorded in `skipped`) when snippets is requested but no tagged fence exists. */
const SNIPPETS_POINTER =
  'snippets-dist: no tagged fences found — add a `<!-- snippet: check -->` marker above a ' +
  'ts/typescript fence in README.md or docs/*.md to enable the doc-snippet typecheck';

/** What the publish bundle asks of `package.json`: whether it has a `build` script, and whether it's a library that has one. */
type InitManifest = { hasBuild: boolean; buildsLibrary: boolean };

/** The root `package.json` as the bundle reads it: a publishable library declares an `exports`/`main` entry and isn't private. */
function initManifest(root: RootPackage | null): InitManifest {
  const pkg = root?.pkg ?? {};
  const hasEntry = pkg['exports'] !== undefined || (typeof pkg['main'] === 'string' && pkg['main'].length > 0);
  const hasBuild = keysOf(pkg['scripts']).includes('build');
  return { hasBuild, buildsLibrary: hasBuild && hasEntry && pkg['private'] !== true };
}

/**
 * True when README.md or a non-recursive docs/*.md carries at least one tagged
 * snippet fence — the signal that gates scaffolding `snippets-dist`. It reads
 * and plans the docs as the slot itself does.
 */
async function hasTaggedSnippets(cwd: string): Promise<boolean> {
  return planSnippets(await discoverDocs(cwd)).checked > 0;
}

type PublishBundle = {
  /** slot -> adapter entries to merge into `checks`. */
  checks: Record<string, string>;
  /** The pointer to surface when snippets was requested but no tagged fence exists. */
  snippetsPointer: string | null;
};

/** The bundle as existing mode plans it, with the entries `--add` asked for that a repo's own config lacks and `init` leaves to it. */
type InitBundle = PublishBundle & { unwritten: Record<string, string> };

/**
 * Fold the requested publish slots into config entries, gating `build` on a
 * build script and `snippets` (→ `snippets-dist`) on a tagged fence — the
 * two slots that would otherwise stand down as a skip (`build`) or hard-error on
 * zero snippets (`snippets`).
 */
function planPublishBundle(
  requested: ReadonlySet<string>,
  hasBuildScript: boolean,
  taggedSnippets: boolean,
): PublishBundle {
  const checks: Record<string, string> = {};
  let snippetsPointer: string | null = null;
  for (const slot of PUBLISH_BUNDLE_SLOTS) {
    if (!requested.has(slot)) continue;
    if (slot === 'build') {
      if (hasBuildScript) checks['build'] = 'build';
    } else if (slot === 'snippets') {
      if (taggedSnippets) checks['snippets'] = 'snippets-dist';
      else snippetsPointer = SNIPPETS_POINTER;
    } else {
      checks[slot] = slot; // publint / attw / pack / smoke — adapter name == slot name.
    }
  }
  return { checks, snippetsPointer };
}

/**
 * Partition the `--add` list into (a) the publish slots to scaffold into
 * `checks`, each by name or the whole bundle by its `publish`/`bundle` alias,
 * and (b) the file-scaffold names left for {@link addConfigs}.
 */
function splitAdd(add: readonly string[]): { publishAdds: Set<string>; fileAdds: string[] } {
  const publishAdds = new Set<string>();
  const fileAdds: string[] = [];
  const bundleNames: ReadonlySet<string> = new Set(PUBLISH_BUNDLE_SLOTS);
  for (const name of add) {
    if (PUBLISH_BUNDLE_ALIASES.has(name)) for (const slot of PUBLISH_BUNDLE_SLOTS) publishAdds.add(slot);
    else if (bundleNames.has(name)) publishAdds.add(name);
    else fileAdds.push(name);
  }
  return { publishAdds, fileAdds };
}

/** The checks a `checkride` typed in the directory of `source` selects, the ones that sit out with no tool among them. */
function selectedChecks(source: Source): ResolvedCheck[] {
  return selectChecks(resolveChecks(source), { only: source.only });
}

/**
 * The ts slots a run of `source` leaves to no tool while configs for them sit
 * in the packages below their target (#12), or none when the file list can't
 * be read.
 */
async function unreachedChecks(source: Source): Promise<Unreached[]> {
  return findUnreached(source.cwd, tsTargets(selectedChecks(source)), source.config?.unclaimed?.ignore ?? []).catch(() => []);
}

/**
 * The checks a `checkride` typed in the directory of `source` runs, which the
 * stanza lists. `inventory()` is the wrong input here — it has detection
 * semantics and never reads checkride.config.json, so it under-reports the gate
 * (opt-in slots the config opts in, custom checks) to the exact audience the
 * stanza exists to inform. Mirrors `doctor`'s `defaultActive` derivation.
 */
function activeChecks(source: Source): ResolvedCheck[] {
  return selectedChecks(source).filter((r) => r.adapter !== null);
}

/**
 * The voice-exemplars directory the config of `source` names on its `prose`
 * entry, or `null`, as in a directory narrowed to targets, whose checks never
 * hold a repo-scope one.
 */
function proseExemplarsDir({ config, only }: Source): string | null {
  if (only !== null) return null;
  const entry = config?.checks?.['prose'];
  return entry && typeof entry === 'object' && 'use' in entry && typeof entry.exemplars === 'string'
    ? entry.exemplars
    : null;
}

const STANZA_REFUSALS: Record<'edited' | 'unstamped', string> = {
  edited: 'it has been edited since checkride wrote it',
  unstamped:
    'it predates the stanza stamp and matches no wording checkride has released, so it has been changed since it was written',
};

/**
 * Refuse to refresh a stanza that is not checkride's own output, so a repo's
 * edge-case additions survive the next `init`/`agent-setup` instead of being
 * silently overwritten. `opts.force` overrides.
 *
 * Called before either entry point writes anything, so a refusal leaves the repo
 * exactly as it found it (the same rule `assertNoCollisions` follows in new
 * mode). In existing mode that puts it ahead of the config write, so `body` here
 * reflects the config as it is on disk now rather than as this run will leave
 * it — which no longer costs anything: a stamped stanza is checked against its
 * own stamp, and an unstamped one against a registry of released wordings that
 * ignores the active-checks line entirely. Neither reads `body`'s slot list.
 *
 * Hook management deliberately does not come through here — see the `hooks`
 * command, which never touches AGENTS.md and so has nothing to refuse.
 */
async function assertStanzaUnedited(cwd: string, body: string, opts: { force?: boolean }): Promise<void> {
  if (opts.force === true) return;
  const existing = await readSetupFile(cwd, 'AGENTS.md');
  if (existing === null) return;
  const state = inspectStanza(existing, body);
  if (state === 'absent' || state === 'pristine') return;
  const remedy =
    state === 'edited'
      ? 'Move your additions outside the markers — checkride never rewrites what is outside them — or re-run with --force to discard them and refresh.'
      : 'If you have not edited it, re-run with --force: the refreshed stanza carries a stamp, and later runs tell an edit from a refresh on their own.';
  throw new Error(
    `refusing to overwrite the checkride stanza in AGENTS.md: ${STANZA_REFUSALS[state]}.\n  ${remedy}`,
  );
}

/** How the directory of `repo` runs checkride (R6.6), which a `check` script `init` adds can change. */
function entryOf({ w, pm, source }: ExistingRepo): EntryCommand {
  return resolveEntry(w.cwd, pm, { top: source.cwd });
}

/** The stanza of the directory of `repo`, for the checks `source` resolves. */
function stanzaOf(repo: ExistingRepo, source: Source, notCovered: readonly string[] = []): string {
  return buildStanza(activeChecks(source).map(checkName), entryOf(repo), proseExemplarsDir(source), notCovered);
}

/**
 * Write (or refresh) the AGENTS.md stanza for the checks on disk, idempotently:
 * it writes only when the applied stanza differs from the current file, records
 * the outcome on `w`/`skipped`, and honours dry-run.
 *
 * It rewrites the marked region unconditionally; whether that is allowed is
 * {@link assertStanzaUnedited}'s call, made before either caller writes anything.
 */
async function writeAgentsStanza(repo: ExistingRepo): Promise<void> {
  const { w, skipped } = repo;
  const existing = await readSetupFile(w.cwd, 'AGENTS.md');
  // Read again, since `init` writes a config between opening the repo and here, and the stanza describes that one.
  const source = { ...repo.source, config: loadConfig(repo.source.cwd) };
  const notCovered = (await unreachedChecks(source)).map(unreachedNote);
  const nextAgents = applyStanza(existing ?? '', stanzaOf(repo, source, notCovered));
  if (nextAgents !== existing) {
    if (!w.dryRun) await writeFileAtomic(writablePath(w.cwd, 'AGENTS.md'), nextAgents);
    w.written.push(existing === null ? 'AGENTS.md' : 'AGENTS.md (refreshed stanza)');
  } else {
    skipped.push('AGENTS.md (stanza unchanged)');
  }
}

// Blessed-default config files `--add <slot>` scaffolds for an empty slot.
// Shape-specific slots (types, dead) use the flat variant — existing repos
// adopting checkride incrementally are overwhelmingly single-package.
const ADD_CONFIGS: Record<string, [string, string][]> = {
  types: [['ts/shared/tsconfig.base.json', 'tsconfig.base.json'], ['ts/flat/tsconfig.json', 'tsconfig.json']],
  format: [['ts/shared/prettierrc.json', '.prettierrc.json']],
  lint: [['ts/shared/oxlintrc.json', '.oxlintrc.json']],
  // `struct` scaffolds the boundary rule and stops. New-mode `init` writes all
  // ten (`writeSharedStatic`), and that is a different bargain: there checkride
  // is creating the package, so its house style has nobody to override. Here the
  // repo already exists and has already decided. `no-class`, `no-default-export`
  // and `require-js-extension` are style and module-system opinions — a repo
  // with classes, default exports, or bundler resolution goes red on adoption
  // for writing the code it always wrote, which reads as checkride being broken.
  // The six layout and barrel rules are the same kind of call, about where tests
  // live and what an `index.ts` may hold.
  // `no-deep-sibling-import` is the one that makes `struct` the slot it is, and
  // failing it means what it says. The other nine stay one copy away, as
  // `docs/deep-modules.md` says.
  struct: [
    ['repo/shared/sgconfig.yml', 'sgconfig.yml'],
    ['ts/shared/rules/no-deep-sibling-import.yml', 'rules/no-deep-sibling-import.yml'],
  ],
  dead: [['ts/flat/fallow.toml', 'fallow.toml']],
  // dupes/health are the same fallow tool + config as `dead`, just other slots.
  dupes: [['ts/flat/fallow.toml', 'fallow.toml']],
  health: [['ts/flat/fallow.toml', 'fallow.toml']],
  test: [['ts/shared/vitest.config.ts.template', 'vitest.config.ts']],
  docs: [['repo/shared/markdownlint-cli2.jsonc', '.markdownlint-cli2.jsonc']],
  spell: [['repo/shared/cspell.json', 'cspell.json']],
  // `prose` is the one slot whose config alone scaffolds nothing usable: vale's
  // .vale.ini is a pointer at a StylesPath, and an empty StylesPath lints
  // nothing. The rules are the deliverable, so they come with it. They are the
  // repo's from the moment they land — plain YAML, no `vale sync`, no upstream
  // to track — which is also why `struct`'s restraint does not apply here:
  // ast-grep's extra rules assert what the repo's code already is, while these
  // assert nothing about code at all, and a prose rule the author disagrees
  // with is deleted in one line.
  prose: [
    ['repo/shared/vale.ini', '.vale.ini'],
    ['repo/shared/styles/Repo/Drift.yml', '.vale/styles/Repo/Drift.yml'],
    ['repo/shared/styles/Repo/Latin.yml', '.vale/styles/Repo/Latin.yml'],
    ['repo/shared/styles/Repo/LyHyphen.yml', '.vale/styles/Repo/LyHyphen.yml'],
    ['repo/shared/styles/Repo/Minted.yml', '.vale/styles/Repo/Minted.yml'],
    ['repo/shared/styles/Repo/ThereIs.yml', '.vale/styles/Repo/ThereIs.yml'],
    ['repo/shared/styles/Repo/Weasel.yml', '.vale/styles/Repo/Weasel.yml'],
  ],
};

/**
 * The blessed configs `--add` scaffolds for a pack whose target-scope slots
 * aren't the ts pack's, by pack, then slot. A slot missing here scaffolds
 * `ADD_CONFIGS`' entry unless that entry is the ts pack's own, so a python
 * root's `docs` still gets the repo pack's markdownlint config.
 */
const PACK_ADD_CONFIGS: Readonly<Record<string, Record<string, [string, string][]>>> = {
  // One ruff.toml configures both ruff check and ruff format.
  python: {
    lint: [['python/shared/ruff.toml', 'ruff.toml']],
    format: [['python/shared/ruff.toml', 'ruff.toml']],
    types: [['python/shared/mypy.ini', 'mypy.ini']],
    test: [['python/shared/pytest.ini', 'pytest.ini']],
  },
  terraform: {
    lint: [['terraform/shared/tflint.hcl', '.tflint.hcl']],
  },
};

/** The files `--add <slot>` scaffolds in a root of `pack`, each with the template it comes from, or none when the pack has no blessed config for it. */
function addFiles(pack: string, slot: string): readonly [string, string][] {
  const own = PACK_ADD_CONFIGS[pack]?.[slot];
  if (own !== undefined) return own;
  return pack !== PACKS.ts.name && addsTsOnly(slot) ? [] : (ADD_CONFIGS[slot] ?? []);
}

/** The adapter whose config `--add <slot>` scaffolds in a root of `pack`: the first its pack fills the slot with, else the repo pack's. */
function blessedAdapter(pack: string, slot: string): Adapter | undefined {
  return [...(packNamed(pack)?.adapters ?? []), ...PACKS.repo.adapters].find((a) => a.slot === slot);
}

/**
 * The slots a tool other than the blessed one fills in the directory of
 * `source`, a root of `pack`, each with that tool's name: `lint`, say, where a
 * `biome.json` is, or the config names eslint. A config for the blessed tool
 * would take the slot from it.
 */
function takenSlots(source: Source, pack: string): Map<string, string> {
  const here = resolveChecks(source).filter((r) => (r.root ?? '.') === source.at && [undefined, pack, PACKS.repo.name].includes(r.pack));
  return new Map(here.flatMap(({ slot, adapter }) => (adapter === null || adapter.name === blessedAdapter(pack, slot)?.name ? [] : [[slot, adapter.name]])));
}

/**
 * Why `--add <slot>` leaves a root of `pack` at `dir` as it is, or `null`
 * when the slot is empty: `taken` names the tool that fills it, or the root
 * configures the blessed tool already, in a file a new one would hide, as a
 * `ruff.toml` hides `pyproject.toml`'s `[tool.ruff]`.
 */
function leftAlone(dir: string, pack: string, slot: string, taken: string | undefined): string | null {
  if (taken !== undefined) return `--add ${slot} (${taken} fills it already)`;
  const blessed = blessedAdapter(pack, slot);
  const by = blessed === undefined || addFiles(pack, slot).length === 0 ? null : configuredBy(blessed, dir);
  return by === null ? null : `--add ${slot} (${by} configures it already)`;
}

/**
 * `--add <slots>`: scaffold blessed-default configs for the named empty slots
 * into `w`'s directory, a root of `pack`, never over a file that's there.
 * `taken` names the tool that fills a slot already. Returns a line for each
 * slot it left alone. Every slot is read before the first write, so a file
 * two of them share is written once and counts for both.
 */
async function addConfigs(w: Writer, add: readonly string[], skipped: string[], opts: { pack: string; taken?: ReadonlyMap<string, string> }): Promise<string[]> {
  const plans = add.map((slot) => ({ slot, left: leftAlone(w.cwd, opts.pack, slot, opts.taken?.get(slot)) }));
  const files = new Map(plans.filter(({ left }) => left === null).flatMap(({ slot }) => addFiles(opts.pack, slot).map(([from, to]) => [to, from])));
  for (const to of files.keys()) writablePath(w.cwd, to);
  for (const [to, from] of files) {
    if (existsSync(join(w.cwd, to))) skipped.push(`${to} (exists)`);
    // oxlint-disable-next-line no-await-in-loop -- one-shot `--add` scaffolding: writes are independent and perf-irrelevant, kept sequential for a deterministic progress list.
    else await put(w, to, readTemplate(from));
  }
  const left = plans.flatMap((plan) => plan.left ?? []);
  skipped.push(...left);
  return left;
}

/**
 * Scaffold `--add`'s blessed-default configs for `slots` into `dir`, a
 * target's root of `pack` ({@link addConfigs}). Returns the files it wrote,
 * relative to `dir`, and a line for each slot whose tool the root configures
 * already. The target's config names the blessed tool, so another tool's
 * config there doesn't stop it.
 */
export async function scaffoldSlotConfigs(dir: string, slots: readonly string[], opts: { dryRun: boolean; pack: string }): Promise<{ written: string[]; configured: string[] }> {
  const w: Writer = { cwd: dir, dryRun: opts.dryRun, written: [], removed: [] };
  const configured = await addConfigs(w, slots, [], { pack: opts.pack });
  return { written: w.written, configured };
}

/** The root `package.json`: its text, and the object it holds. */
type RootPackage = { raw: string; pkg: JsonRecord };

/**
 * The root `package.json`, or `null` when there is none. One that isn't a
 * JSON object throws, its file named, as `invalidConfig` in `config.ts`
 * names a config, so `init` reads it before its first write.
 */
async function readRootPackage(cwd: string): Promise<RootPackage | null> {
  const raw = await readSetupFile(cwd, 'package.json');
  if (raw === null) return null;
  let pkg: unknown;
  try {
    pkg = JSON.parse(withoutMark(raw));
  } catch (err) {
    throw new Error(`invalid package.json: ${errorMessage(err)}`, { cause: err });
  }
  if (!isRecord(pkg)) throw new Error('invalid package.json: not a JSON object');
  return { raw, pkg };
}

/**
 * What the report says of `check`, the repo's own script of that name among
 * `scripts`, when it doesn't name checkride: the stanza calls that script the
 * whole check, and the gate runs it. `null` when it does, itself or through
 * a script it names.
 */
function checkScriptNote(check: unknown, scripts: JsonRecord): string | null {
  if (typeof check !== 'string') return null;
  const named = Object.entries(scripts).filter(([name]) => check.includes(name)).map(([, text]) => text);
  if ([check, ...named].some((text) => typeof text === 'string' && text.includes('checkride'))) return null;
  return `kept its own check script, \`${check}\`, which doesn't name checkride. The stanza and the gate run that script, so make sure it runs \`checkride\`.`;
}

/**
 * Add the `check: checkride` alias to an existing package.json (never
 * overwrites). Where `mise.toml` pins the only checkride the repo declares,
 * it adds none, since the script would name a command nothing installs, and
 * the stanza and the hooks run mise's copy instead (R6.6). Returns
 * {@link checkScriptNote}'s line for a script it keeps.
 */
async function addCheckAlias(repo: ExistingRepo): Promise<string | null> {
  const { w, skipped } = repo;
  const found = await readRootPackage(w.cwd);
  if (found === null) return null;
  const { raw, pkg } = found;
  const scripts = recordAt(pkg, 'scripts');
  if (scripts['check']) {
    skipped.push('package.json (check script exists)');
    return checkScriptNote(scripts['check'], scripts);
  }
  if (entryOf(repo).kind === 'mise' && !jsLockfileDeclares(w.cwd, w.cwd, 'checkride')) {
    skipped.push('package.json (mise.toml pins checkride)');
    return null;
  }
  pkg['scripts'] = { ...scripts, check: 'checkride' };
  if (!w.dryRun) await writeFileAtomic(writablePath(w.cwd, 'package.json'), inStyleOf(raw, pkg));
  w.written.push('package.json (added check script)');
  return null;
}

/**
 * Classify each failing adopted slot. One that failed for want of setup stays
 * enabled, and is never grandfathered: it never ran, so it has no debt to
 * write off, and the baseline a capture takes then would hold nothing for it.
 * `--baseline` grandfathers any other failing *fingerprintable* slot (kept
 * enabled; the baseline masks its debt and the ratchet carries the cleanup);
 * a failing slot with no extractor can't be grandfathered, so it still falls
 * back to a `false` disable. Without `--baseline`, every other failing slot is
 * disabled (re-enable as you fix). Either way only a check whose entry `init`
 * writes, as `writes` says, is disabled: one a repo's own config runs is
 * `kept` on.
 */
function resolveAdoptionPlan(
  adopted: readonly InventoryEntry[],
  failures: readonly ProbeFailure[],
  useBaseline: boolean,
  writes: (check: string) => boolean,
): { grandfathered: string[]; disabled: string[]; kept: string[]; setup: string[] } {
  const needsSetup = new Set(failures.filter((f) => f.kind === 'setup').map((f) => f.slot));
  const failing = new Set(failures.filter((f) => f.kind !== 'setup').map((f) => f.slot));
  const grandfathered = useBaseline
    ? adopted
        .filter((i) => failing.has(i.slot) && i.adapter !== null && isFingerprintable(i.adapter))
        .map((i) => i.slot)
    : [];
  const grandfatheredSet = new Set(grandfathered);
  const rest = adopted.filter((i) => failing.has(i.slot) && !grandfatheredSet.has(i.slot)).map((i) => i.slot);
  return {
    grandfathered,
    disabled: rest.filter(writes),
    kept: rest.filter((check) => !writes(check)),
    setup: adopted.filter((i) => needsSetup.has(i.slot)).map((i) => i.slot),
  };
}

/**
 * Capture a fresh baseline when any slot was grandfathered (a no-op on
 * dry-run): every check's, or a claimed directory's targets', as `checkride
 * baseline --only <targets>` captures them from the root, in the files a run
 * reads.
 */
async function captureBaselineIfNeeded(
  options: InitOptions,
  { cwd, only }: Home,
  grandfathered: readonly string[],
  dryRun: boolean,
): Promise<void> {
  if (grandfathered.length === 0 || dryRun) return;
  const stderr = options.stderr ?? process.stderr;
  const capture = options.captureBaseline ?? (() => runBaseline({ cwd, only, stderr }).then(() => undefined));
  await capture(cwd, only);
}

/**
 * What existing mode would write, held in memory until the probe has run:
 * the config file for the adopted tools, `null` when the repo has one, which
 * is never clobbered; the targets discovery would declare in it, or found
 * where none can be declared; and what every adopted check resolves from,
 * under the config the first two make, or the one that claims the directory.
 */
type AdoptionPlan = {
  fresh: Record<string, unknown> | null;
  discovery: { proposed: ProposedTarget[]; change: TargetChange } | null;
  undeclared: readonly ProposedTarget[];
  source: Source & { config: CheckrideConfig };
  raw: Record<string, unknown>;
};

/** Plan the config and targets existing mode writes, from the adopted tools and the publish-ready bundle. */
async function planAdoption({ w: { cwd }, source }: ExistingRepo, options: InitOptions, adopted: readonly InventoryEntry[], bundleChecks: Record<string, string>): Promise<AdoptionPlan> {
  const fresh = existsSync(join(cwd, CONFIG_FILE)) ? null : adoptedConfig(adopted, bundleChecks);
  const own = fresh ?? readRawConfig(cwd, () => ({}));
  const { discovery, undeclared } = await planDiscovery(cwd, source, options, own);
  const raw = discovery?.change.config ?? own;
  // A claimed directory's file is one part of the config above, which is the whole.
  const config = source.only === null ? validateConfigObject(raw, join(cwd, CONFIG_FILE), cwd) : (source.config ?? {});
  return { fresh, discovery, undeclared, raw, source: { ...source, config } };
}

/**
 * The config for the adopted tools plus the publish-ready bundle: each
 * adopted slot names its tool, and the opt-in bundle follows, its explicit
 * entries opting those slots into the run (the library orders itself).
 */
function adoptedConfig(adopted: readonly InventoryEntry[], bundleChecks: Record<string, string>): Record<string, unknown> {
  const checks: Record<string, string> = {};
  for (const i of adopted) if (i.adapter) checks[i.slot] = i.adapter;
  for (const [slot, adapter] of Object.entries(bundleChecks)) checks[slot] = adapter;
  return { $schema: generatedSchemaUrl(), checks };
}

/**
 * The checks existing mode probes of `source`: every target's, by the name
 * `--only` takes (`api:lint`), and the repo's own, each with the adapter that
 * fills it, for the default-on catalogue slots {@link inventory} reads. Never
 * an opt-in slot, the publish bundle among them, an ordered pipeline the user
 * opted into by naming it, a custom check, which is the config's own, or
 * `unclaimed`, which runs once targets are declared to report what discovery
 * left unclaimed, so a failing probe must not switch it off.
 */
function adoptedChecks(source: Source): InventoryEntry[] {
  const probed = new Set(source.slots.filter((s) => s.optIn !== true && s.activeWith === undefined).map((s) => s.name));
  return selectedChecks(source).flatMap((r) => (r.adapter === null || r.skip !== null || !probed.has(r.slot) ? [] : [{ slot: checkName(r), status: 'adopted' as const, adapter: r.adapter.name }]));
}

/** Whether `init` writes the config entry of the check `name` under `plan`: every one in a config of its own, and in a repo's, those of the targets it declares there. */
function writesEntry(plan: AdoptionPlan, name: string): boolean {
  return plan.fresh !== null || (plan.discovery?.proposed.some((t) => name.startsWith(`${t.name}:`)) ?? false);
}

/**
 * Write the planned config: the fresh one with each disabled check `false`,
 * a target's under its own `checks`, or, when the repo has one, nothing but
 * the targets discovery declares, each discovered check that failed `false`,
 * unless `--dry-run`. Returns what discovery declared, for the report.
 */
async function writeAdoptedConfig(w: Writer, cwd: string, plan: AdoptionPlan, disabled: readonly string[], skipped: string[]): Promise<Discovery | null> {
  if (plan.fresh === null) skipped.push(`${CONFIG_FILE} (exists)`);
  const config = withDisabled(plan.raw, disabled);
  if (plan.discovery === null) {
    if (plan.fresh !== null) await put(w, CONFIG_FILE, `${JSON.stringify(config, null, 2)}\n`);
    return null;
  }
  const files = await writeTargetChange(cwd, { ...plan.discovery.change, config }, { dryRun: w.dryRun, command: 'init' });
  w.written.push(...files.files.map((file) => `${file} (targets)`));
  return { proposed: plan.discovery.proposed, changes: [...plan.discovery.change.changes, ...files.changes] };
}

/** `config` with each of `names` switched off: a target's check under its own `checks`, any other at the top level. */
function withDisabled(config: Record<string, unknown>, names: readonly string[]): Record<string, unknown> {
  return names.reduce((next, name) => {
    const at = name.indexOf(':');
    return at === -1 ? { ...next, checks: { ...recordAt(next, 'checks'), [name]: false } } : disabledInTarget(next, name.slice(0, at), name.slice(at + 1));
  }, config);
}

/** `config` with `slot` of target `target` switched off. */
function disabledInTarget(config: Record<string, unknown>, target: string, slot: string): Record<string, unknown> {
  const targets = recordAt(config, 'targets');
  const entry = recordAt(targets, target);
  return { ...config, targets: { ...targets, [target]: { ...entry, checks: { ...recordAt(entry, 'checks'), [slot]: false } } } };
}

/** The object `key` holds in `parent`, or an empty one. */
function recordAt(parent: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = parent[key];
  return isRecord(value) ? value : {};
}

/** Ensure `.check/` is gitignored: create the file, append to it, or note it's already there. */
async function ensureGitignore(w: Writer, cwd: string, skipped: string[]): Promise<void> {
  const gi = await readSetupFile(cwd, '.gitignore');
  if (gi === null) {
    await put(w, '.gitignore', '.check/\n');
  } else if (!/^\.check\/?\s*$/m.test(gi)) {
    if (!w.dryRun) await writeFileAtomic(writablePath(cwd, '.gitignore'), `${gi.replace(/\s*$/, '')}\n.check/\n`);
    w.written.push('.gitignore (appended .check/)');
  } else {
    skipped.push('.gitignore (.check/ already ignored)');
  }
}

/**
 * Make CLAUDE.md load AGENTS.md, so the stanza reaches Claude Code (see
 * `claude-md.ts`): write the pointer when there is none, and otherwise apply
 * {@link claudeMdEdit}, which leaves a file that already loads AGENTS.md as
 * it is. Called after the stanza is written, so a refused stanza leaves
 * CLAUDE.md alone too. Returns the line the report prints for an edit.
 */
async function ensureClaudeImport(w: Writer, skipped: string[]): Promise<string | null> {
  const path = join(w.cwd, 'CLAUDE.md');
  if (!isSymlink(path) && !existsSync(path)) {
    await put(w, 'CLAUDE.md', claudeMd());
    return null;
  }
  const edit = await claudeEditFor(w.cwd, path);
  if (edit === null) {
    skipped.push('CLAUDE.md (left as it is)');
    return null;
  }
  if (!w.dryRun) await writeFileAtomic(writablePath(w.cwd, 'CLAUDE.md'), edit.content);
  w.written.push(`CLAUDE.md (${edit.change})`);
  return edit.note;
}

/**
 * The edit CLAUDE.md at `path` needs, or `null`. A symlink is left alone: one
 * to AGENTS.md already loads it (appending would make AGENTS.md import
 * itself), and one to anywhere else points at a file that may not be the
 * repo's, which `init` never edits. `doctor` still says when it doesn't load
 * the stanza. So is the file AGENTS.md is a symlink to, which holds the
 * stanza itself, and an unreadable CLAUDE.md.
 */
async function claudeEditFor(cwd: string, path: string): Promise<ReturnType<typeof claudeMdEdit>> {
  if (isSymlink(path) || writeIdentity(cwd, 'CLAUDE.md') === writeIdentity(cwd, 'AGENTS.md')) return null;
  const existing = await readTextAsync(path);
  return existing === null ? null : claudeMdEdit(existing);
}

/**
 * Wire the agent contract into an existing repo, as `init` and
 * `agent-setup` both do: the `check` alias the hooks run, unless they run
 * the checkride `mise.toml` pins, the AGENTS.md
 * stanza for the checks the config on disk runs, the CLAUDE.md import that
 * loads it in Claude Code, the agent hooks (the stop gate only when asked for
 * or already installed), and the skills a harness can't get from the bundled
 * plugin. Returns what the report says of the repo's own files.
 */
async function writeAgentContract(repo: ExistingRepo, options: HookSelection): Promise<FileNotes> {
  const { w, skipped } = repo;
  const checkNote = await addCheckAlias(repo);
  await writeAgentsStanza(repo);
  const claudeNote = await ensureClaudeImport(w, skipped);
  await writeHook(w, options, skipped, repo.source.cwd);
  await writeSkills(w, options, skipped);
  return { checkNote, claudeNote };
}

/** Whether `path` is a symlink itself, dangling or not. */
function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Print the existing-repo adoption summary: the adopted count, the package
 * manager the alias/stanza/hooks were spelled for (`doctor`'s wording, so one
 * string to pin), what became of each failing slot, the slots `--add` left
 * alone, and what there is to say of the repo's own `package.json` and
 * CLAUDE.md.
 */
function reportExisting(
  stdout: Out,
  pm: PackageManager,
  adopted: readonly InventoryEntry[],
  w: Writer,
  outcome: AdoptionOutcome,
): void {
  stdout.write(
    `checkride init: adopted ${adopted.length} slot(s); wrote ${w.written.length} file(s)${w.dryRun ? ' [dry run]' : ''}.\n`,
  );
  // A root with no package.json, such as a Go module's, has no package
  // manager in play, and detection would only name its pnpm default.
  if (existsSync(join(w.cwd, 'package.json'))) stdout.write(`  package manager: ${pm} (detected)\n`);
  writeSlotLine(stdout, `grandfathered failing slots into ${BASELINE_FILE}`, outcome.grandfathered, outcome.causes);
  writeSlotLine(stdout, 'disabled failing slots (enable as you fix)', outcome.disabled, outcome.causes);
  writeSlotLine(stdout, `failing, left on as ${CONFIG_FILE} has them`, outcome.kept, outcome.causes);
  const [stopped, unset] = [outcome.setup.filter((slot) => outcome.stopped.has(slot)), outcome.setup.filter((slot) => !outcome.stopped.has(slot))];
  writeSlotLine(stdout, "left on, can't run until set up (then `checkride baseline` grandfathers what it finds)", unset, outcome.causes);
  writeSlotLine(stdout, 'left on, stopped short of some errors (fix what stopped it, then `checkride baseline` grandfathers the rest)', stopped, outcome.causes);
  for (const line of outcome.left) stdout.write(`  not scaffolded: ${line}\n`);
  writeNotes(stdout, outcome);
}

/** What the report says of the repo's own files, when there's something to say: its `check` script, and an edit to its CLAUDE.md. */
type FileNotes = { checkNote: string | null; claudeNote: string | null };

/** What adoption did with each failing slot, why each failed, and what `--add` left alone, as the report prints them. */
type AdoptionOutcome = FileNotes & {
  grandfathered: readonly string[];
  disabled: readonly string[];
  kept: readonly string[];
  setup: readonly string[];
  /** A line for each `--add` slot a tool or a config of the repo's fills already. */
  left: readonly string[];
  /** The `setup` slots whose tool ran but stopped short of some errors. */
  stopped: ReadonlySet<string>;
  /** Each failing slot's cause, by slot, where the probe gave one. */
  causes: ReadonlyMap<string, string>;
};

/** One report line naming `slots` after `label`, each with its cause, or nothing when there are none. */
function writeSlotLine(stdout: Out, label: string, slots: readonly string[], causes: ReadonlyMap<string, string>): void {
  if (slots.length === 0) return;
  const named = slots.map((slot) => {
    const cause = causes.get(slot);
    return cause === undefined || cause === '' ? slot : `${slot} (${cause})`;
  });
  stdout.write(`  ${label}: ${named.join(', ')}\n`);
}

/** The report's lines about the repo's own files. */
function writeNotes(stdout: Out, notes: FileNotes): void {
  if (notes.checkNote !== null) stdout.write(`  package.json: ${notes.checkNote}\n`);
  if (notes.claudeNote !== null) stdout.write(`  CLAUDE.md: ${notes.claudeNote}\n`);
}

/** What existing-mode discovery proposed and changed, or `null` when the repo stays as it is. */
type Discovery = { proposed: ProposedTarget[]; changes: string[] };

/**
 * `raw` with `proposed` declared one by one, as `target add` declares each:
 * the root target first, so it takes the implicit target over rather than
 * nesting beside one, and otherwise the implicit target named `app`. Where
 * the root is no project of its own (`marked` false, {@link rootIsProject}),
 * as in a repo whose projects all sit below it, the implicit target becomes
 * one only when an entry picks it a tool, as `target add` decides it, so
 * `init` never invents a ts target at `.` that checks nothing.
 */
function addedInOrder(raw: Record<string, unknown>, proposed: readonly ProposedTarget[], pack: string, marked: boolean): TargetChange {
  const ordered = proposed.toSorted((a, b) => Number(b.root === '.') - Number(a.root === '.'));
  const rules = { rootName: ordered[0]?.root === '.' ? ordered[0].name : 'app', implicitPack: pack, targetSlots: TARGET_SLOTS, marked };
  let change: TargetChange = { config: raw, renames: new Map(), changes: [] };
  for (const target of ordered) {
    const next = addTarget(change.config, target, rules);
    change = { config: next.config, renames: new Map([...change.renames, ...next.renames]), changes: [...change.changes, ...next.changes] };
  }
  return change;
}

/**
 * Whether the repo root is a project of its own, which existing mode keeps
 * as the implicit target when it declares the discovered ones: its root
 * marks a pack (R2.1), and for a ts root, one that runs a ts tool of its own.
 * A root that marks nothing, or a workspace root whose `package.json` only
 * installs tools, is no project, so no ts target that checks nothing is
 * invented at `.`.
 */
function rootIsProject(cwd: string, raw: Record<string, unknown>): boolean {
  const pack = markedPack(markerAt(cwd));
  return pack !== null && (pack !== PACKS.ts.name || rootRunsTsTool(cwd, raw));
}

/**
 * True when naming the implicit target, rooted at `.`, would nest one of
 * `proposed` of its own pack, which two targets of one pack can't do (V4).
 * Discovery proposes no root target of `pack` exactly when an inner root of
 * it won, as a `go.work` below a root `go.mod`.
 */
function nestsImplicit(proposed: readonly ProposedTarget[], pack: string): boolean {
  const ofPack = proposed.filter((t) => t.lang === pack);
  return ofPack.length > 0 && ofPack.every((t) => t.root !== '.');
}

/**
 * The targets the repo around a local target's own file declares, that target
 * among them, or `null` where the config in the directory of `source` is no
 * such file. With no `claim` on the directory, as outside git, the file still
 * shows itself, since it alone sets a top-level `lang`, itself or in a preset,
 * and its own target is all there is to know.
 */
function targetsAround({ cwd, config }: Source, claim: Claim | null = null): Target[] | null {
  if (claim !== null) return claim.local === null ? null : configuredTargets(composedConfig(config, cwd));
  const own: Record<string, unknown> | null = config;
  const lang = own?.['lang'];
  return typeof lang === 'string' ? [{ name: lang, pack: lang, root: '.' }] : null;
}

/**
 * Existing mode's discovery (R11.4, R7.5): when the repo's files propose more
 * than its one implicit target, the change that declares them in `raw`, the
 * config init writes or the repo's own, converting it the way `target add`
 * does (the root target, of the pack the root marks (R2.1), takes the
 * top-level slot entries and the baseline's entries). Where an inner root of
 * the root's pack won, no target sits at the root to take those entries, so
 * they're dropped, as `--discover` drops them, and each is printed. A config
 * that already declares targets has made its choice, and is left alone. So is
 * a local target's file, which can't declare any: each target discovery found
 * there that the repo around it could take comes back `undeclared`, for the
 * report.
 */
async function planDiscovery(cwd: string, source: Source, options: InitOptions, raw: Record<string, unknown>): Promise<Pick<AdoptionPlan, 'discovery' | 'undeclared'>> {
  const around = targetsAround(source, options.claim);
  // A local target's `include` lists its files, and any other config's lists the ones that declare its targets.
  if (around === null && declaresTargets(raw)) return { discovery: null, undeclared: [] };
  const proposed = await (options.discoverTargets ?? ((dir: string) => discoverTargets(dir, undefined, raw)))(cwd);
  const pack = implicitPack(markerAt(cwd));
  if (isImplicit(proposed, pack)) return { discovery: null, undeclared: [] };
  if (around !== null) return { discovery: null, undeclared: proposed.filter((t) => takesTarget(around, { ...t, root: posix.join(source.at, t.root) })) };
  // Where an inner root won, the root is no target's, as `--discover` reads it.
  const lifted = nestsImplicit(proposed, pack)
    ? liftDiscovered(raw, proposed, { implicitPack: pack, targetSlots: TARGET_SLOTS })
    : addedInOrder(raw, proposed, pack, rootIsProject(cwd, raw));
  const ignored = ignoreToolsRoot(lifted.config, cwd);
  return { discovery: { proposed, change: { ...lifted, config: ignored.config, changes: [...lifted.changes, ...ignored.changes] } }, undeclared: [] };
}

/** Print each ts slot the adopted config leaves no tool to while its packages hold configs for one (#12), with the fix. */
function reportUnreached(stdout: Out, unreached: readonly Unreached[]): void {
  for (const u of unreached) stdout.write(`  not covered: ${unreachedLine(u)}\n`);
}

/** Print the `targets` block discovery proposed, and each change it made, or would have. */
function reportDiscovery(stdout: Out, discovery: Discovery | null, dryRun: boolean): void {
  if (discovery === null) return;
  const block = Object.fromEntries(discovery.proposed.map(({ name, ...entry }) => [name, entry]));
  const json = `"targets": ${JSON.stringify(block, null, 2)}`.split('\n').map((line) => `    ${line}`).join('\n');
  stdout.write(`  discovered targets${dryRun ? ' (not written: --dry-run)' : ''}:\n${json}\n`);
  for (const line of discovery.changes) stdout.write(`    ${line}\n`);
}

/** Print the targets discovery found where a local target's file can't declare them, with the fix. */
function reportUndeclared(stdout: Out, undeclared: readonly ProposedTarget[]): void {
  if (undeclared.length === 0) return;
  const found = undeclared.map((t) => `${t.name} (${t.lang} at ${t.root})`).join(', ');
  stdout.write(`  not declared, since a local target's ${CONFIG_FILE} can't hold targets: ${found}; add any the repo's own config lacks from its root, with checkride target add\n`);
}

/**
 * Plan the publish-ready bundle for existing-repo init: the whole of it for a
 * library that builds, and otherwise the slots `--add` names. It's scaffolded
 * *enabled* — not probed/disabled like adopted tools ({@link adoptedChecks}
 * leaves opt-in slots out) — because it is an ordered pipeline (build →
 * artifacts) the user opts into by naming it. `writeAdoptedConfig` never
 * edits an entry of a repo's own config, so there nothing is enabled, and
 * what `--add` asked for beyond the slots in `active` is `unwritten`.
 */
async function planInitBundle(
  cwd: string,
  publishAdds: ReadonlySet<string>,
  manifest: InitManifest,
  active: ReadonlySet<string>,
): Promise<InitBundle> {
  const own = existsSync(join(cwd, CONFIG_FILE));
  const requested = manifest.buildsLibrary && !own ? new Set<string>(PUBLISH_BUNDLE_SLOTS) : publishAdds;
  const plan = planPublishBundle(requested, manifest.hasBuild, requested.has('snippets') && (await hasTaggedSnippets(cwd)));
  if (!own) return { ...plan, unwritten: {} };
  return { ...plan, checks: {}, unwritten: Object.fromEntries(Object.entries(plan.checks).filter(([slot]) => !active.has(slot))) };
}

/** Append the enabled publish-bundle slots, the ones left to a repo's own config, and any snippets pointer to the summary. */
function reportInitBundle(stdout: Out, bundle: InitBundle): void {
  const enabled = Object.keys(bundle.checks);
  if (enabled.length > 0) stdout.write(`  enabled publish bundle: ${enabled.join(', ')}\n`);
  const unwritten = Object.entries(bundle.unwritten).map(([slot, adapter]) => `"${slot}": "${adapter}"`);
  if (unwritten.length > 0) stdout.write(`  not enabled, since ${CONFIG_FILE} is the repo's own: add ${unwritten.join(', ')} to its checks\n`);
  if (bundle.snippetsPointer) stdout.write(`  ${bundle.snippetsPointer}\n`);
}

/** An existing repo as `init` and `agent-setup` work on it: what it holds, and what the command has written, removed and skipped so far. */
type ExistingRepo = {
  w: Writer;
  skipped: string[];
  pm: PackageManager;
  root: RootPackage | null;
  /** What its checks resolve from, with the config on disk as the command found it. */
  source: Source;
};

/**
 * Read the repo at `cwd` before anything is written to it: a `package.json`
 * that isn't one stops the command, and so does a stanza this repo has
 * customized, rather than being clobbered by the refresh to come.
 */
async function openRepo(cwd: string, options: Partial<Catalogue> & HookSelection & { claim?: Claim | null; dryRun?: boolean; force?: boolean }, extra: string[] = []): Promise<ExistingRepo> {
  for (const path of extra) writablePath(cwd, path);
  const paths = ['AGENTS.md', 'package.json', ...extra];
  const agents = writeIdentity(cwd, 'AGENTS.md');
  // A single file holding both instructions gets the stanza once, with no import.
  if (!isSymlink(join(cwd, 'CLAUDE.md')) && writeIdentity(cwd, 'CLAUDE.md') !== agents) paths.push('CLAUDE.md');
  const root = await readRootPackage(cwd);
  const home = homeOf(cwd, options.claim);
  const source = { slots: options.slots ?? SLOTS, adapters: options.adapters ?? ADAPTERS, ...home, config: loadConfig(home.cwd) };
  const w: Writer = { cwd, dryRun: options.dryRun ?? false, written: [], removed: [] };
  const repo = { w, skipped: [], pm: nearestPackageManager(cwd, home.cwd), root, source };
  await assertStanzaUnedited(cwd, stanzaOf(repo, source), options);
  await checkAgentFiles(cwd, options, paths, source.cwd);
  return repo;
}

async function initExisting(options: InitOptions, cwd: string): Promise<InitResult> {
  const repo = await openRepo(cwd, options, ['.gitignore', CONFIG_FILE]);
  const { w, skipped, source } = repo;
  if (options.baseline) {
    const map = shardMap(BASELINE_FILE, composedConfig(source.config, source.cwd)?.targets);
    assertBaselineWrites(source.cwd, map, [BASELINE_FILE]);
  }
  const active = new Set(activeChecks(source).map((r) => r.slot));

  // Route --add: publish slots (and the library path) opt into the bundle; the
  // rest scaffold blessed configs before inventory, so they're detected this run.
  const { publishAdds, fileAdds } = splitAdd(options.add ?? []);
  const pack = implicitPack(markerAt(cwd));
  const left = await addConfigs(w, fileAdds, skipped, { pack, taken: takenSlots(source, pack) });

  const items = inventory({ cwd, slots: source.slots, adapters: source.adapters });
  const adopted = items.filter((i) => i.status === 'adopted');

  const bundle = await planInitBundle(cwd, publishAdds, initManifest(repo.root), active);
  if (bundle.snippetsPointer) skipped.push(bundle.snippetsPointer);

  // The config init would write and the targets discovery would declare in
  // it, held in memory, so every check they resolve runs once, a dry run's
  // included, to see what currently fails, and why.
  const plan = await planAdoption(repo, options, adopted, bundle.checks);
  const checks = adoptedChecks(plan.source);
  const probe = options.probeFailures ?? defaultProbe;
  const failures = probeAnswers(await probe(checks.map((c) => c.slot), plan.source.cwd, plan.source.config));

  const { grandfathered, disabled, kept, setup } = resolveAdoptionPlan(checks, failures, options.baseline ?? false, (name) => writesEntry(plan, name));
  const discovery = await writeAdoptedConfig(w, cwd, plan, disabled, skipped);
  // Captured once the config declares every target, so each one's keys are.
  await captureBaselineIfNeeded(options, source, grandfathered, w.dryRun);
  await ensureGitignore(w, cwd, skipped);
  // After the config above, which the stanza reads its checks from.
  const notes = await writeAgentContract(repo, options);

  if (options.stdout) {
    const stopped = new Set(failures.filter((f) => f.stopped === true).map((f) => f.slot));
    // What detection finds in a claimed directory isn't what the repo runs there.
    reportExisting(options.stdout, repo.pm, source.only === null ? adopted : checks, w, { grandfathered, disabled, kept, setup, stopped, causes: new Map(failures.map((f) => [f.slot, f.cause])), left, ...notes });
    reportDiscovery(options.stdout, discovery, w.dryRun);
    reportUndeclared(options.stdout, plan.undeclared);
    reportUnreached(options.stdout, await unreachedChecks(plan.source));
    reportInitBundle(options.stdout, bundle);
  }
  return {
    mode: 'existing',
    shape: null,
    written: w.written,
    removed: w.removed,
    skipped,
    disabled,
    kept,
    grandfathered,
    setup,
    exitCode: 0,
  };
}

// ----------------------------------------------------------------------------
// Entry
// ----------------------------------------------------------------------------

/**
 * The root file that makes `cwd` an existing project for init to adopt: a
 * `package.json`, or a root marker of another pack that ships, such as a
 * `go.mod` or a `Cargo.toml` (R2.1). `null` for a directory init scaffolds a
 * new project into.
 */
function existingMarker(cwd: string): string | null {
  const others = Object.values(PACKS).filter((p) => p.name !== PACKS.ts.name).flatMap((p) => p.markers);
  const marker = ['package.json', ...others].find(markerAt(cwd));
  // A glob marker names a kind of file: `*.tf` reads as a `.tf file`.
  return marker === undefined ? null : marker.startsWith('*') ? `${marker.slice(1)} file` : marker;
}

/**
 * Where `cwd` holds no root marker, the projects discovery finds below it, as
 * a message names them after `has a`: `go project in api/`, and how many
 * more. `null`
 * when it finds none, as in the empty directory a new project starts from.
 * A repo whose languages all live in subdirectories, its root holding only a
 * `README.md` or a `mise.toml`, is an existing repo all the same, and new
 * mode would scaffold a TypeScript project into it.
 */
async function projectsBelow(cwd: string, discover: (cwd: string) => Promise<ProposedTarget[]>): Promise<string | null> {
  const [first, ...rest] = await discover(cwd);
  if (first === undefined) return null;
  const where = first.root === '.' ? 'at its root' : `in ${first.root}/`;
  return `${first.lang} project ${where}${rest.length > 0 ? ` and ${rest.length} more` : ''}`;
}

/**
 * What makes `cwd` an existing project, as a message names it: its root
 * marker, else the projects discovery finds below it, else `null` for a
 * directory a new project is scaffolded into.
 */
async function existingProject(cwd: string, discover: (cwd: string) => Promise<ProposedTarget[]>): Promise<string | null> {
  return existingMarker(cwd) ?? (await projectsBelow(cwd, discover));
}

/**
 * Detect new vs existing: existing when the root holds a `package.json` or
 * another shipped pack's marker, or when discovery finds a project below a
 * root that holds none.
 */
export async function detectMode(cwd: string, discover: (cwd: string) => Promise<ProposedTarget[]> = discoverTargets): Promise<'new' | 'existing'> {
  return (await existingProject(cwd, discover)) === null ? 'new' : 'existing';
}

/**
 * The usage error for a `--lang` and `--shape` pair that doesn't go
 * together, or a `--lang` other than `ts` where `marker` puts init in
 * existing mode, which reads the repo's languages for itself; `null` when
 * they fit.
 */
function langProblem(options: InitOptions, marker: string | null): string | null {
  const lang = options.lang ?? 'ts';
  const shapes = LANG_SHAPES[lang];
  if (options.shape !== undefined && !shapes.includes(options.shape)) {
    return `init: --lang ${lang} takes --shape ${shapes.join(' | ')}, not '${options.shape}'`;
  }
  if (marker !== null && lang !== 'ts') {
    return `init: --lang ${lang} scaffolds a new project, and this directory has a ${marker}; run it in an empty directory`;
  }
  return null;
}

/**
 * The names a scaffold can take, by language: a ts one names a directory
 * under `apps/`, a Go one is the last element of a module's path, and a Rust
 * one is a crate's, in the snake or kebab case clippy asks for.
 */
const NAMES: Readonly<Record<Lang, RegExp>> = { ts: /^[^/]+$/, go: /^[A-Za-z0-9](?:[\w.~-]*[\w~-])?$/, rust: /^[a-z][a-z0-9_-]*$/ };

/** What a Go module's path can't end in: the directory vendored packages go in, a device name Windows reserves, and the end of one of its short file names. */
const GO_RESERVED = /^vendor$|^(?:aux|con|nul|prn|com[1-9]|lpt[1-9])(?:\.|$)|~\d+$/i;

/** The directories cargo builds in, whose names it lets no binary take. */
const CARGO_RESERVED = /^(?:build|deps|examples|incremental)$/;

/** What a crate the scaffold's own code names can't be called: a keyword, or a crate that comes with Rust and shadows it. */
const CRATE_RESERVED =
  /^(?:abstract|as|async|await|become|box|break|const|continue|crate|do|dyn|else|enum|extern|false|final|fn|for|gen|if|impl|in|let|loop|macro|match|mod|move|mut|override|priv|pub|ref|return|self|static|struct|super|trait|true|try|type|typeof|unsafe|unsized|use|virtual|where|while|yield|std|test)$/;

/** Whether `name`, of a form `lang` takes, is one it keeps for itself. A Rust workspace's crates add to the name, so only its binary takes it whole. */
function reservedName(name: string, lang: Lang, shape: Shape | undefined): boolean {
  if (lang === 'go') return GO_RESERVED.test(name);
  return lang === 'rust' && (CARGO_RESERVED.test(name) || (shape !== 'workspace' && CRATE_RESERVED.test(name)));
}

/** The usage error for a new project whose name, given or its directory's, the language can't take, or `null` when it can. */
function nameProblem(options: InitOptions, cwd: string): string | null {
  const lang = options.lang ?? 'ts';
  const { name } = resolveProjectName(options, cwd);
  return NAMES[lang].test(name) && !reservedName(name, lang, options.shape) ? null : `init: '${name}' can't name a ${lang} project; give it a name with --name, such as --name my-app`;
}

/** Whether `--add <name>` scaffolds or enables something only the ts pack runs: a `templates/ts/` config, or the publish bundle. */
function addsTsOnly(name: string): boolean {
  if (PUBLISH_BUNDLE_ALIASES.has(name) || (PUBLISH_BUNDLE_SLOTS as readonly string[]).includes(name)) return true;
  return (ADD_CONFIGS[name] ?? []).some(([from]) => from.startsWith('ts/'));
}

/** Every name `--add` takes in a ts root. */
const ADD_NAMES: readonly string[] = [...Object.keys(ADD_CONFIGS), ...PUBLISH_BUNDLE_SLOTS, ...PUBLISH_BUNDLE_ALIASES];

/**
 * The usage error for an `--add` that names nothing to scaffold, or, in a
 * root whose implicit pack (R2.1) isn't `ts`, a slot whose blessed config is
 * the ts pack's: an `.oxlintrc.json` or a `tsconfig.json` beside a `go.mod`
 * configures a tool the root's pack never runs. `null` when every name fits.
 */
function addProblem(options: InitOptions, cwd: string): string | null {
  const pack = implicitPack(markerAt(cwd));
  const own = PACK_ADD_CONFIGS[pack] ?? {};
  const fits = ADD_NAMES.filter((name) => pack === PACKS.ts.name || Object.hasOwn(own, name) || !addsTsOnly(name));
  const refused = (options.add ?? []).filter((name) => !fits.includes(name));
  if (refused.length === 0) return null;
  const unknown = refused.filter((name) => !ADD_NAMES.includes(name));
  const why = unknown.length > 0 ? `${unknown.join(', ')} names nothing to scaffold` : `${refused.join(', ')} scaffolds the ts pack's config, and this root's pack is ${pack}`;
  return `init: --add ${why}; --add takes ${fits.join(', ')} here`;
}

/** Run `checkride init` against `cwd`. */
export async function runInit(options: InitOptions): Promise<InitResult> {
  const cwd = options.cwd ?? process.cwd();
  // A directory the config above claims is part of that repo, whatever its files look like.
  const marker = options.claim ? CONFIG_FILE : await existingProject(cwd, options.discoverTargets ?? discoverTargets);
  const problem = langProblem(options, marker) ?? (marker === null ? nameProblem(options, cwd) : null) ?? addProblem(options, cwd);
  if (problem !== null) throw new Error(problem);
  if (marker !== null) return initExisting(options, cwd);
  return (options.lang ?? 'ts') === 'ts' ? initNew(options, cwd) : initNewLang(options, cwd);
}

export type AgentSetupOptions = {
  cwd?: string;
  dryRun?: boolean;
  /** Write the agent hooks (opt-out; `--no-hook`). Defaults to on. */
  hook?: boolean;
  /**
   * Which hooks to write (`--hook <a,b>`). Omitted → `protect`, plus any hook
   * the harness already carries: the stop gate is opt-in.
   */
  hooks?: readonly HookName[];
  /**
   * Hooks to tear out (`--remove-hook <a,b>`): the config entry is stripped and
   * the generated script deleted. With `hook: false` it removes those and
   * refreshes nothing else.
   */
  removeHooks?: readonly HookName[];
  /** Which harnesses to write them for (`--harness <a,b>`). Omitted → detected. */
  harnesses?: readonly HarnessName[];
  /**
   * Refresh the AGENTS.md stanza even when it carries local edits. Without it a
   * customized stanza stops the run (exit 2) instead of being overwritten.
   */
  force?: boolean;
  /** The config above that claims `cwd`, whose checks the stanza then lists as a run typed in `cwd` runs them ({@link InitOptions.claim}). */
  claim?: Claim | null;
  stdout?: Out;
  slots?: readonly Slot[];
  adapters?: readonly Adapter[];
};

export type AgentSetupResult = {
  written: string[];
  /** Files deleted by `--remove-hook`. */
  removed: string[];
  skipped: string[];
  exitCode: number;
};

/**
 * `checkride agent-setup` — wire the agent contract into an *existing* repo
 * without a full `init` ({@link writeAgentContract}). Every write is additive
 * and idempotent — a second run is a no-op — and the hooks are opt-out
 * (`hook: false`).
 */
export async function runAgentSetup(options: AgentSetupOptions): Promise<AgentSetupResult> {
  const repo = await openRepo(options.cwd ?? process.cwd(), options);
  const { w, skipped } = repo;
  const notes = await writeAgentContract(repo, options);
  if (options.stdout) reportAgentSetup(options.stdout, w, repo.pm, notes);
  return { written: w.written, removed: w.removed, skipped, exitCode: 0 };
}

/** Print `agent-setup`'s summary: what it wrote and removed, the package manager, and what there is to say of the repo's own files. */
function reportAgentSetup(stdout: Out, w: Writer, pm: PackageManager, notes: FileNotes): void {
  const removed = w.removed.length > 0 ? `, removed ${w.removed.length}` : '';
  stdout.write(`checkride agent-setup: wrote ${w.written.length} file(s)${removed}${w.dryRun ? ' [dry run]' : ''}.\n`);
  stdout.write(`  package manager: ${pm} (detected)\n`);
  writeNotes(stdout, notes);
}
