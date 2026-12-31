import { existsSync, realpathSync } from 'node:fs';
import { link, mkdir, mkdtemp, readdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { ADAPTERS, SLOTS } from '../adapters.js';
import { CLAUDE_SETTINGS_FILE, GATE_SCRIPT_FILE, runHooks } from '../agent-setup/index.js';
import { runBaseline } from '../baseline-command.js';
import { currentHost, hasBinary } from '../channel.js';
import type { CheckrideConfig, ResolvedCheck } from '../config.js';
import { claimingConfig, configSchemaUrl, loadConfig, resolveChecks } from '../config.js';
import type { ProbeFailure, Probed } from '../init.js';
import { applyStanza, buildStanza, classifyProbe, detectMode, inspectStanza, inventory, runAgentSetup, runInit } from '../init.js';
import type { CheckRunner } from '../orchestrator/index.js';
import { selectChecks } from '../orchestrator/index.js';
import { configProblem } from '../targets/index.js';
import { RELEASED_STANZAS } from './fixtures/released-stanzas.js';

/** The product version `init` pins in place of this package's own, or null for the real one. */
const product = vi.hoisted((): { version: string | null } => ({ version: null }));

vi.mock('../resources.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../resources.js')>();
  return { ...real, packageVersion: (): string => product.version ?? real.packageVersion() };
});

afterEach(() => { product.version = null; });

/** A capturing stdout for the few tests that read init's summary lines. */
function sink(): { write: (text: string) => boolean; text: () => string } {
  const chunks: string[] = [];
  return { write: (text) => { chunks.push(text); return true; }, text: () => chunks.join('') };
}

describe('AGENTS stanza (idempotency)', () => {
  const body = buildStanza(['types', 'lint', 'spell']);

  test('inserts a stanza into existing content', () => {
    const out = applyStanza('# AGENTS.md\n\nintro\n', body);
    expect(out).toMatch(/<!-- checkride:begin hash=v1[0-9a-f]{16} -->/);
    expect(out).toContain('<!-- checkride:end -->');
    expect(out.startsWith('# AGENTS.md')).toBe(true);
  });

  test('creates a body when content is empty', () => {
    const out = applyStanza('', body);
    expect(out.startsWith('<!-- checkride:begin hash=')).toBe(true);
  });

  test('applying twice is a no-op (refresh in place)', () => {
    const once = applyStanza('# AGENTS.md\n\nintro\n', body);
    expect(applyStanza(once, body)).toBe(once);

    const fromEmpty = applyStanza('', body);
    expect(applyStanza(fromEmpty, body)).toBe(fromEmpty);
  });

  test('names the fuller path without displacing the prose procedure', () => {
    // The stanza lands in repos that will never install the plugin, so the
    // standalone procedure stays primary and the reader is one added line.
    expect(body).toContain('1. Read `.check/summary.json` to see which check failed.');
    expect(body).toContain("2. Read that check's raw output");
    expect(body).toContain('3. Fix the root cause, then re-run.');
    // The command works in every harness; the two skill spellings are asides.
    expect(body).toContain('`pnpm exec checkride triage` runs this procedure in full');
  });

  /**
   * An agent that runs the check as told got one line beneath each red check
   * and never the excerpt, since the `check` script passes no `--digest` (#22).
   */
  test('says the check run with --digest prints a capped excerpt of what failed', () => {
    expect(body).toContain(
      '`pnpm check --digest` prints a capped excerpt of what failed below its report,\neach section naming the raw file that holds the rest, so start from that.',
    );
  });

  test('names both harnesses’ gate config, since the stanza is harness-neutral', () => {
    expect(body).toContain('.claude/settings.json');
    expect(body).toContain('.cursor/hooks.json');
    // AGENTS.md is the one contract file every harness reads; it must not
    // assume the reader is Claude Code.
    expect(body).not.toContain('Claude Code');
  });

  test('never promises the gate ran everything, since a profile can narrow it', () => {
    // A repo can set `gate` in checkride.config.json, and then the hook's green
    // covers a subset. The stanza is written once and the config moves on
    // without it, so it must not name a profile or call any gate run
    // authoritative — it points at the verdict, which is generated per run and
    // names its narrowing when there was one.
    expect(body).toContain('names its narrowing');
    expect(body).toContain('`pnpm check` in full before you claim');
    expect(body).not.toMatch(/authoritative|runs the full `pnpm check` as the final gate/);
  });

  test('prescribes no house style: struct points at the rules, it does not restate them', () => {
    // The stanza is the one region a repo cannot edit back, so it must not
    // dictate architecture. checkride's ast-grep defaults ban classes and
    // default exports; a repo that wants either just deletes those rule files,
    // and the stanza has to stay true when it does.
    const struct = buildStanza(['types', 'struct']);
    expect(struct).toContain('### Module boundaries');
    expect(struct).toContain('whatever ast-grep rules `sgconfig.yml` points at');
    for (const s of [struct, body]) {
      expect(s).not.toMatch(/no classes|Named exports only|barrel `index\.ts`/);
    }
  });

  test('omits the struct section entirely when struct is not an active check', () => {
    expect(body).not.toContain('### Module boundaries');
    expect(body).not.toContain('sgconfig.yml');
  });

  test('names the voice exemplars, read-and-imitate but never edit, when config carries them', () => {
    // The exemplars are hand-written anchor texts — the human original the
    // stanza tells sessions to copy. An agent "improving" one would replace
    // that original with model output, so the instruction must run one way.
    const voiced = buildStanza(['types', 'prose'], 'pnpm', 'docs/voice');
    expect(voiced).toContain('### Prose voice');
    expect(voiced).toContain('`docs/voice`');
    expect(voiced).toContain('never edit, rewrite, or add to them');
    // Without a configured directory the section has nothing to point at.
    expect(buildStanza(['types', 'prose'])).not.toContain('### Prose voice');
  });

  test('spells every command for the repo’s package manager, not pnpm’s', () => {
    // The stanza is a list of commands an agent is told to run. `pnpm check` in
    // an npm repo is an instruction that cannot succeed, so the agent either
    // invents a substitute or reports the pipeline as broken.
    const npm = buildStanza(['types'], 'npm');
    expect(npm).not.toContain('pnpm');
    expect(npm).toContain('`npm run check` is the single source of truth');
    // npm keeps a flag after the script's name for itself, so `npm run check
    // --bail` runs the whole check: a flag reaches the script only past `--`.
    expect(npm).toContain('`npm run check -- --bail`, `npm run check -- --only types,lint`, and\n`npm run check -- --changed`.');
    expect(npm).toContain('`npm run check -- --digest` prints a capped excerpt');
    expect(npm).toContain('`npx --no-install checkride triage` runs this procedure');

    // `yarn check` is Yarn 1's integrity checker, not the repo's script.
    expect(buildStanza(['types'], 'yarn')).toContain('`yarn run check` is red');
    expect(buildStanza(['types'], 'bun')).toContain('`bun run check` is red');
    // pnpm's shorthand is real, and stays the default for callers without a repo.
    expect(buildStanza(['types'], 'pnpm')).toContain('`pnpm check` is red');
    expect(buildStanza(['types'])).toBe(buildStanza(['types'], 'pnpm'));
  });

  test('in a repo with no package.json, every command runs the checkride mise pins, or the one on PATH (R6.6)', () => {
    const pinned = buildStanza(['types'], { kind: 'mise' });
    expect(pinned).toContain('`mise exec -- checkride` is the single source of truth');
    expect(pinned).toContain('`mise exec -- checkride --bail`');
    expect(pinned).toContain('`mise exec -- checkride --digest` prints a capped excerpt of what failed below its report');
    expect(pinned).toContain('`mise exec -- checkride triage` runs this procedure');
    const bare = buildStanza(['types'], { kind: 'path' });
    expect(bare).toContain('`checkride` is the single source of truth');
    expect(bare).toContain('`checkride triage` runs this procedure');
    expect(bare).not.toMatch(/pnpm|npx/);
  });

  test('names a target’s checks the way --only takes them', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'checkride-stanza-targets-'));
    try {
      await mkdir(join(dir, 'apps', 'web'), { recursive: true });
      await writeFile(join(dir, 'apps', 'web', '.oxlintrc.json'), '{}');
      await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ targets: { web: { lang: 'ts', root: 'apps/web' } } }));
      await runAgentSetup({ cwd: dir });
      expect(await readFile(join(dir, 'AGENTS.md'), 'utf8')).toContain('Active checks in this repo: web:lint, links, unclaimed.');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('refreshes only the marked region, leaving the rest untouched', () => {
    const original = applyStanza('# Title\n\nkeep me\n', buildStanza(['types']));
    const refreshed = applyStanza(original, buildStanza(['types', 'lint']));
    expect(refreshed).toContain('keep me');
    expect(refreshed).toContain('types, lint');
    expect(refreshed.match(/checkride:begin/g)).toHaveLength(1);
  });
});

/** A stanza as checkride wrote it before v0.10.1: same markers, no hash. */
function legacy(text: string): string {
  return `<!-- checkride:begin -->\n\n${text}\n\n<!-- checkride:end -->\n`;
}

describe('AGENTS stanza (edit detection)', () => {
  const body = buildStanza(['types', 'lint']);
  const stanza = applyStanza('# AGENTS.md\n\nintro\n', body);

  test('a file with no stanza is absent, and checkride’s own output is pristine', () => {
    expect(inspectStanza('# AGENTS.md\n\nintro\n', body)).toBe('absent');
    expect(inspectStanza('', body)).toBe('absent');
    expect(inspectStanza(stanza, body)).toBe('pristine');
  });

  test('a stanza whose active-check line moved on is still pristine', () => {
    // The stamp travels with the block, so a refresh that would *change* the
    // stanza is not an edit — only a change already on disk is.
    expect(inspectStanza(stanza, buildStanza(['types', 'lint', 'spell']))).toBe('pristine');
  });

  /**
   * The wording moves between releases, as the `--digest` line arrived, and a
   * repo that never touched its stanza must take the new one on its next
   * refresh rather than refuse it as edited.
   */
  test('a stanza an earlier release stamped, in its own wording, is pristine against today’s', () => {
    const earlier = body.replace(/\n`pnpm check --digest`[^\n]*\n[^\n]*\n/, '\n');
    expect(earlier).not.toContain('--digest');
    const written = applyStanza('# AGENTS.md\n\nintro\n', earlier);
    expect(inspectStanza(written, body)).toBe('pristine');
    expect(applyStanza(written, body)).toContain('`pnpm check --digest` prints a capped excerpt');
  });

  test('an addition inside the markers reads as edited', () => {
    const edited = stanza.replace('### Baseline', '### This repo\n\nSkip `spell` on vendored files.\n\n### Baseline');
    expect(inspectStanza(edited, body)).toBe('edited');
  });

  test('edits outside the markers are not edits: that is where customization belongs', () => {
    expect(inspectStanza(`${stanza}\n## Repo-specific\n\nanything at all\n`, body)).toBe('pristine');
    expect(inspectStanza(`## First\n\nmine\n\n${stanza}`, body)).toBe('pristine');
  });

  test('reformatting is not an edit: line endings and trailing spaces are ignored', () => {
    expect(inspectStanza(stanza.replace(/\n/g, '\r\n'), body)).toBe('pristine');
    expect(inspectStanza(stanza.replace(/\n/g, '   \n'), body)).toBe('pristine');
  });

  test('a stanza with no end marker reads as edited, not absent', () => {
    // Treating it as absent would append a second block — the same data loss.
    expect(inspectStanza(stanza.replace('<!-- checkride:end -->', ''), body)).toBe('edited');
  });

  test('refreshing over an orphaned begin marker leaves one block, not two', () => {
    // Only reachable under --force, and the outcome has to stay coherent: two
    // begin markers would make the *next* refresh treat everything between the
    // first begin and the last end as checkride's, and swallow it.
    const orphaned = `${stanza.replace('<!-- checkride:end -->', '')}\n## Mine\n\nkeep me\n`;
    const refreshed = applyStanza(orphaned, body);
    expect(refreshed.match(/checkride:begin/g)).toHaveLength(1);
    expect(refreshed).toContain('keep me');
    expect(inspectStanza(refreshed, body)).toBe('pristine');
  });

  test('an unstamped stanza matching today’s text is pristine', () => {
    expect(inspectStanza(legacy(body), body)).toBe('pristine');
    expect(inspectStanza(legacy(`${body}\n\nSkip \`spell\` on vendored files.`), body)).toBe('unstamped');
  });

  describe('legacy wording registry', () => {
    /**
     * Every pre-stamp release is a stanza sitting in a real repo right now.
     * Before the registry, upgrading made all of them look `unstamped`, and the
     * refusal that followed wrote *nothing* — which is how 0.10.1's gate-timeout
     * fix failed to reach the repos whose gate had stopped gating.
     */
    test('recognizes every wording checkride shipped, whatever the repo’s active checks', () => {
      expect(RELEASED_STANZAS).toHaveLength(4);
      for (const { range, body: released } of RELEASED_STANZAS) {
        expect(inspectStanza(legacy(released), body), range).toBe('pristine');
        // The fixture is captured with `types, lint`; a real repo has its own.
        const other = released.replace(/^Active checks in this repo:.*$/m, 'Active checks in this repo: spell, docs, links.');
        expect(other).not.toBe(released);
        expect(inspectStanza(legacy(other), body), `${range} (other slots)`).toBe('pristine');
      }
    });

    test('still refuses a legacy stanza someone edited', () => {
      const released = RELEASED_STANZAS[2]?.body ?? '';
      const edited = released.replace('### Baseline', '### This repo\n\nSkip `spell` on vendored files.\n\n### Baseline');
      expect(inspectStanza(legacy(edited), body)).toBe('unstamped');
      // Appending inside the markers puts text after the active-checks line, so
      // nothing is stripped and the preamble digest cannot match by accident.
      expect(inspectStanza(legacy(`${released}\n\nAnd one more rule.`), body)).toBe('unstamped');
    });

    test('agent-setup still refuses an edited stanza, hook flags and all', async () => {
      // The other half of the `hooks` command's reason for existing: this run is
      // still blocked, which is why hook management needed its own door out.
      const dir = await mkdtemp(join(tmpdir(), 'checkride-refuse-'));
      try {
        await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'demo' }));
        // The gate is opt-in, and it is the hook this test asks to remove.
        await runAgentSetup({ cwd: dir, hooks: ['gate'] });
        const agents = await readFile(join(dir, 'AGENTS.md'), 'utf8');
        await writeFile(join(dir, 'AGENTS.md'), agents.replace('### Baseline', '### Mine\n\nkeep\n\n### Baseline'));
        await expect(runAgentSetup({ cwd: dir, removeHooks: ['gate'] })).rejects.toThrow('refusing to overwrite');
        // The refusal is a full stop: the hook it was asked to remove is intact.
        expect(existsSync(join(dir, GATE_SCRIPT_FILE))).toBe(true);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    /**
     * The `unstamped` half of the same pairing, and the state a consumer on an
     * older or forked checkride actually lands in. `agent-setup` refuses it and
     * — by contract — writes nothing, which before the `hooks` command meant a
     * repo could not uninstall its own gate: `--remove-hook` threw on the stanza
     * guard and the scripts had to be deleted by hand.
     *
     * Uninstalling the gate must never require permission to rewrite the repo's
     * contract file. (`agent-setup/__tests__/command.test.ts` holds the other
     * side: that `hooks` leaves this AGENTS.md byte-identical.)
     */
    test('hooks removes the gate from a repo agent-setup refuses for an unstamped stanza', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'checkride-unstamped-'));
      try {
        await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'demo' }));
        await runAgentSetup({ cwd: dir, hooks: ['gate'] });
        const unstamped = legacy('## Checkride: the definition of done\n\nA wording checkride never shipped.');
        await writeFile(join(dir, 'AGENTS.md'), unstamped);
        expect(inspectStanza(unstamped, buildStanza(['types', 'lint']))).toBe('unstamped');

        await expect(runAgentSetup({ cwd: dir, removeHooks: ['gate'] })).rejects.toThrow('refusing to overwrite');
        expect(existsSync(join(dir, GATE_SCRIPT_FILE))).toBe(true);

        // The door out: hook management does not go through the stanza guard.
        await runHooks({ cwd: dir, action: 'remove', hooks: ['gate'] });
        expect(existsSync(join(dir, GATE_SCRIPT_FILE))).toBe(false);
        expect(await readFile(join(dir, 'AGENTS.md'), 'utf8')).toBe(unstamped);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    test('a recognized legacy stanza refreshes and comes back stamped', () => {
      // The point of recognizing it: the run proceeds, and the next one needs no
      // registry at all because what it wrote carries its own stamp.
      const released = RELEASED_STANZAS[2]?.body ?? '';
      const refreshed = applyStanza(`# AGENTS.md\n\nintro\n\n${legacy(released)}`, body);
      expect(refreshed).toContain('<!-- checkride:begin hash=v1');
      expect(refreshed).toContain('intro');
      expect(refreshed.match(/checkride:begin/g)).toHaveLength(1);
      expect(inspectStanza(refreshed, body)).toBe('pristine');
    });
  });
});

describe('adoption inventory', () => {
  test('reports adopted vs empty per default slot', () => {
    const items = inventory({ fileExists: (f) => f === 'tsconfig.json' || f === 'biome.json' });
    const bySlot = new Map(items.map((i) => [i.slot, i]));
    expect(bySlot.get('types')).toMatchObject({ status: 'adopted', adapter: 'tsc' });
    expect(bySlot.get('lint')).toMatchObject({ status: 'adopted', adapter: 'biome' });
    expect(bySlot.get('struct')?.status).toBe('empty');
    expect(bySlot.get('links')?.status).toBe('adopted'); // built-in, always available
    expect(bySlot.has('mutation')).toBe(false); // opt-in slots are excluded
  });
});

describe('detectMode', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-mode-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  test('new when there is no package.json', async () => {
    expect(await detectMode(dir)).toBe('new');
  });
  test('existing when package.json is present', async () => {
    await writeFile(join(dir, 'package.json'), '{}');
    expect(await detectMode(dir)).toBe('existing');
  });
  test.each(['go.mod', 'go.work', 'Cargo.toml', 'pyproject.toml', 'setup.cfg', 'setup.py', '.terraform.lock.hcl', 'main.tf', 'main.odin'])(
    'existing when another shipped pack marks the root with %s',
    async (marker) => {
      await writeFile(join(dir, marker), '');
      expect(await detectMode(dir)).toBe('existing');
    },
  );
  test('existing when no marker sits at the root but a project sits below it, as a .tf directory does', async () => {
    await writeFile(join(dir, 'README.md'), '');
    await mkdir(join(dir, 'infra'));
    await writeFile(join(dir, 'infra', 'main.tf'), '');
    expect(await detectMode(dir)).toBe('existing');
  });
  test('new when nothing at the root or below it marks a project', async () => {
    await writeFile(join(dir, 'README.md'), '');
    await mkdir(join(dir, 'docs'));
    await writeFile(join(dir, 'docs', 'guide.md'), '');
    expect(await detectMode(dir)).toBe('new');
  });
});

/** The ast-grep rules new mode ships: four style rules, then the six layout and barrel rules. */
const NEW_MODE_RULES = [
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

describe('new-project generation (flat)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-new-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  test.each(['CLAUDE.md', 'src'])('even --force checks a dangling %s link before creating the project', async (file) => {
    await symlink('missing', join(dir, file));
    await expect(runInit({ cwd: dir, shape: 'flat', name: 'demo', force: true })).rejects.toThrow(/symlink/);
    expect(await readdir(dir)).toEqual([file]);
  });

  test('even --force refuses a CLAUDE.md that is a link to AGENTS.md, which the pointer would overwrite', async () => {
    await writeFile(join(dir, 'AGENTS.md'), '# Ours\n');
    await symlink('AGENTS.md', join(dir, 'CLAUDE.md'));
    await expect(runInit({ cwd: dir, shape: 'flat', name: 'demo', force: true })).rejects.toThrow('a symlink makes it the same file as AGENTS.md');
    expect(await readFile(join(dir, 'AGENTS.md'), 'utf8')).toBe('# Ours\n');
    expect((await readdir(dir)).toSorted()).toEqual(['AGENTS.md', 'CLAUDE.md']);
  });

  test('--force writes through a link to a directory the repo keeps elsewhere, and keeps the link', async () => {
    await mkdir(join(dir, 'lib'));
    await symlink('lib', join(dir, 'src'));
    await runInit({ cwd: dir, shape: 'flat', name: 'demo', force: true });
    expect(existsSync(join(dir, 'lib', 'demo.ts'))).toBe(true);
    expect(await readlink(join(dir, 'src'))).toBe('lib');
  });

  test('a forced scaffold refuses another spelling of the same file on a case-insensitive volume', async () => {
    await writeFile(join(dir, 'AGENTS.md'), 'mine');
    await symlink('agents.md', join(dir, 'CLAUDE.md'));
    const reason = existsSync(join(dir, 'agents.md')) ? 'the same file as AGENTS.md' : 'a symlink to nothing';
    await expect(runInit({ cwd: dir, shape: 'flat', name: 'demo', force: true })).rejects.toThrow(reason);
    expect(await readFile(join(dir, 'AGENTS.md'), 'utf8')).toBe('mine');
  });

  test('writes a complete flat project', async () => {
    const result = await runInit({ cwd: dir, shape: 'flat', name: 'demo', checkrideSpec: '^0.1.0' });
    expect(result.mode).toBe('new');
    expect(result.shape).toBe('flat');
    for (const f of ['package.json', 'tsconfig.json', 'tsconfig.base.json', 'tsconfig.test.json', 'fallow.toml', 'pnpm-workspace.yaml', '.oxlintrc.json', 'cspell.json', 'vitest.config.ts', '.gitignore', 'AGENTS.md', 'CLAUDE.md', 'README.md', 'LICENSE', 'src/index.ts', 'src/demo.ts', 'src/__tests__/demo.test.ts', 'rules/no-class.yml']) {
      expect(existsSync(join(dir, f)), f).toBe(true);
    }
    // colocate-unit-tests would fail the scaffold's own struct check on a loose test.
    expect(existsSync(join(dir, 'src', 'index.test.ts'))).toBe(false);
    const pkg: { scripts: Record<string, string>; devDependencies: Record<string, string> } =
      JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
    expect(pkg.scripts['check']).toBe('checkride');
    expect(pkg.devDependencies['checkride']).toBe('^0.1.0');
    expect(pkg.devDependencies['oxlint']).toBeDefined();

    const agents = await readFile(join(dir, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('Active checks in this repo: types, lint, struct, dead, test, docs, links, spell, typecheck-tests.');
    expect(agents).toContain('`pnpm exec checkride triage` runs this procedure in full');
  });

  test.each(['flat', 'monorepo', 'hybrid'] as const)('ships all ten rules, verbatim from the templates (%s)', async (shape) => {
    await runInit({ cwd: dir, shape, name: 'demo', scope: '@demo', checkrideSpec: '^0.1.0' });
    expect((await readdir(join(dir, 'rules'))).toSorted()).toEqual(NEW_MODE_RULES.toSorted());
    const templates = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'templates', 'ts', 'shared', 'rules');
    for (const rule of NEW_MODE_RULES) {
      expect(await readFile(join(dir, 'rules', rule), 'utf8'), rule).toBe(await readFile(join(templates, rule), 'utf8'));
    }
  });

  test.each(['flat', 'monorepo', 'hybrid'] as const)('writes a config naming every slot the scaffold enables, then typecheck-tests (%s)', async (shape) => {
    await runInit({ cwd: dir, shape, name: 'demo', scope: '@demo', checkrideSpec: '^0.1.0' });
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
    const own: { version: string } = JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8'));
    const slots = {
      types: 'tsc',
      lint: 'oxlint',
      struct: 'ast-grep',
      dead: 'fallow',
      test: 'vitest',
      docs: 'markdownlint-cli2',
      links: 'links',
      spell: 'cspell',
    };
    expect(JSON.parse(await readFile(join(dir, 'checkride.config.json'), 'utf8'))).toEqual({
      $schema: configSchemaUrl(own.version),
      checks: {
        ...slots,
        'typecheck-tests': {
          command: 'pnpm',
          args: ['exec', 'tsc', '-p', 'tsconfig.test.json'],
          description: 'Type-check the tests outside src/',
          note: expect.any(String),
        },
      },
    });
    expect(await readFile(join(dir, 'tsconfig.test.json'), 'utf8')).toBe(
      await readFile(join(repoRoot, 'templates', 'ts', 'shared', 'tsconfig-test.json'), 'utf8'),
    );

    // Detection alone would run exactly these slots off the scaffold's own
    // files, and with the config each one runs because the config names it.
    const defaultRun = (config: CheckrideConfig | null): ResolvedCheck[] =>
      selectChecks(resolveChecks({ slots: SLOTS, adapters: ADAPTERS, config, cwd: dir }), {});
    expect(Object.fromEntries(defaultRun(null).map((r) => [r.slot, r.adapter?.name]))).toEqual(slots);
    expect(Object.fromEntries(defaultRun(loadConfig(dir)).map((r) => [r.slot, r.origin]))).toEqual({
      ...Object.fromEntries(Object.keys(slots).map((slot) => [slot, 'config'])),
      'typecheck-tests': 'custom',
    });
  });

  test.each(['flat', 'monorepo', 'hybrid'] as const)('the stanza lists every check the config names, so agent-setup finds it current (%s)', async (shape) => {
    await runInit({ cwd: dir, shape, name: 'demo', scope: '@demo', checkrideSpec: '^0.1.0' });
    const setup = await runAgentSetup({ cwd: dir, hook: false });
    expect(setup.written).toEqual([]);
    expect(setup.skipped).toContain('AGENTS.md (stanza unchanged)');
  });

  /** The spec the scaffold's package.json gives checkride when the product is at `version`. */
  async function packagePin(version: string): Promise<string | undefined> {
    product.version = version;
    await runInit({ cwd: dir, shape: 'flat', name: 'demo' });
    const pkg: { devDependencies: Record<string, string> } = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
    return pkg.devDependencies['checkride'];
  }

  test.each(['0.1.0', '0.25.0', '0.99.12'])('below 1.0.0, at %s, package.json pins the exact product version, since a 0.x minor may break (Q1)', async (version) => {
    expect(await packagePin(version)).toBe(version);
  });

  test.each(['1.0.0', '1.4.2', '2.0.0', '10.0.1'])('from 1.0.0 on, at %s, package.json pins a caret on the product version (Q1)', async (version) => {
    expect(await packagePin(version)).toBe(`^${version}`);
  });

  test('a version with no major to read pins exactly', async () => {
    expect(await packagePin('next')).toBe('next');
  });

  test('a checkride spec the caller gives is written as given, at any product version', async () => {
    product.version = '1.0.0';
    await runInit({ cwd: dir, shape: 'flat', name: 'demo', checkrideSpec: 'link:../..' });
    const pkg: { devDependencies: Record<string, string> } = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
    expect(pkg.devDependencies['checkride']).toBe('link:../..');
  });

  test('--dry-run writes nothing', async () => {
    const result = await runInit({ cwd: dir, shape: 'flat', name: 'demo', dryRun: true });
    expect(result.written.length).toBeGreaterThan(10);
    expect(existsSync(join(dir, 'package.json'))).toBe(false);
  });

  test('generates a monorepo with an app and a lib package', async () => {
    const result = await runInit({ cwd: dir, shape: 'monorepo', name: 'demo', scope: '@demo', checkrideSpec: '^0.1.0' });
    expect(result.shape).toBe('monorepo');
    for (const f of ['apps/demo/src/index.ts', 'apps/demo/src/demo.ts', 'apps/demo/src/__tests__/demo.test.ts', 'apps/demo/package.json', 'apps/demo/tsconfig.json', 'libs/core/src/index.ts', 'libs/core/src/core.ts', 'libs/core/src/__tests__/core.test.ts', 'libs/core/package.json']) {
      expect(existsSync(join(dir, f)), f).toBe(true);
    }
    const appPkg: { name: string } = JSON.parse(await readFile(join(dir, 'apps', 'demo', 'package.json'), 'utf8'));
    expect(appPkg.name).toBe('@demo/demo');
    // root tsconfig is the solution config referencing the packages
    const tsconfig = await readFile(join(dir, 'tsconfig.json'), 'utf8');
    expect(tsconfig).toContain('./apps/demo');
  });

  test('generates a hybrid project with a root app plus a package', async () => {
    const result = await runInit({ cwd: dir, shape: 'hybrid', name: 'demo', checkrideSpec: '^0.1.0' });
    expect(result.shape).toBe('hybrid');
    for (const f of ['src/index.ts', 'src/demo.ts', 'src/__tests__/demo.test.ts', 'packages/core/src/index.ts', 'packages/core/src/core.ts', 'packages/core/src/__tests__/core.test.ts', 'packages/core/package.json']) {
      expect(existsSync(join(dir, f)), f).toBe(true);
    }
  });

  test('refuses to overwrite existing files (exit 2), listing every collision and writing nothing', async () => {
    await writeFile(join(dir, 'README.md'), '# keep me\n');
    await writeFile(join(dir, '.gitignore'), 'node_modules\n');

    await expect(
      runInit({ cwd: dir, shape: 'flat', name: 'demo' }),
    ).rejects.toThrow(/refusing to overwrite[\s\S]*README\.md[\s\S]*\.gitignore|refusing to overwrite[\s\S]*\.gitignore[\s\S]*README\.md/);

    // Nothing else was scaffolded, and the colliding files are untouched.
    expect(existsSync(join(dir, 'package.json'))).toBe(false);
    expect(existsSync(join(dir, 'AGENTS.md'))).toBe(false);
    expect(await readFile(join(dir, 'README.md'), 'utf8')).toBe('# keep me\n');
    expect(await readFile(join(dir, '.gitignore'), 'utf8')).toBe('node_modules\n');
  });

  test('refuses to overwrite a checkride.config.json that is already there', async () => {
    const mine = '{ "checks": { "spell": false } }\n';
    await writeFile(join(dir, 'checkride.config.json'), mine);
    await expect(runInit({ cwd: dir, shape: 'flat', name: 'demo' })).rejects.toThrow(
      /refusing to overwrite 1 existing file[\s\S]*checkride\.config\.json/,
    );
    expect(await readFile(join(dir, 'checkride.config.json'), 'utf8')).toBe(mine);
    expect(existsSync(join(dir, 'package.json'))).toBe(false);
  });

  test('--force overwrites existing files and generates the project', async () => {
    await writeFile(join(dir, 'README.md'), '# stale\n');
    const result = await runInit({ cwd: dir, shape: 'flat', name: 'demo', force: true, checkrideSpec: '^0.1.0' });
    expect(result.mode).toBe('new');
    expect(existsSync(join(dir, 'package.json'))).toBe(true);
    expect(await readFile(join(dir, 'README.md'), 'utf8')).toContain('# demo');
  });

  test('the value lives in a named module, the barrel only re-exports it, and the smoke test imports the barrel', async () => {
    await runInit({ cwd: dir, shape: 'flat', name: 'my-app' });
    const src = await readFile(join(dir, 'src', 'my-app.ts'), 'utf8');
    const barrel = await readFile(join(dir, 'src', 'index.ts'), 'utf8');
    const spec = await readFile(join(dir, 'src', '__tests__', 'my-app.test.ts'), 'utf8');
    expect(src).toBe("export const MY_APP = 'my-app';\n");
    expect(barrel).toBe("export { MY_APP } from './my-app.js';\n");
    expect(spec).toContain("import { MY_APP } from '../index.js';");
    expect(spec).toContain("expect(MY_APP).toBe('my-app');");
  });

  test.each([
    ['My Cool App', 'my-cool-app'],
    ['index', 'app'],
    ['___', 'app'],
  ])('names the starter module safely for %j', async (name, stem) => {
    await runInit({ cwd: dir, shape: 'flat', name });
    expect(existsSync(join(dir, 'src', `${stem}.ts`))).toBe(true);
    expect(existsSync(join(dir, 'src', '__tests__', `${stem}.test.ts`))).toBe(true);
    expect(await readFile(join(dir, 'src', 'index.ts'), 'utf8')).toContain(`from './${stem}.js';`);
  });

  test.each([
    ['2048-game', 'APP_2048_GAME', "'2048-game'"],
    ["bob's app", 'BOB_S_APP', String.raw`'bob\'s app'`],
    [String.raw`a\b`, 'A_B', String.raw`'a\\b'`],
  ])('writes a starter that parses for a project named %j', async (name, id, literal) => {
    await runInit({ cwd: dir, shape: 'flat', name });
    const stem = name.replace(/[^a-z0-9]+/g, '-');
    expect(await readFile(join(dir, 'src', `${stem}.ts`), 'utf8')).toBe(`export const ${id} = ${literal};\n`);
    expect(await readFile(join(dir, 'src', 'index.ts'), 'utf8')).toBe(`export { ${id} } from './${stem}.js';\n`);
    expect(await readFile(join(dir, 'src', '__tests__', `${stem}.test.ts`), 'utf8')).toContain(`expect(${id}).toBe(${literal});`);
  });

  test.each([
    [{ name: '@acme/app' }],
    [{ name: 'app', scope: '@acme' }],
    [{ name: 'app', scope: 'acme' }],
  ])('scopes every package to @acme, and puts the app in apps/app, for %j', async (options) => {
    await runInit({ cwd: dir, shape: 'monorepo', ...options });
    const names = await Promise.all(['.', 'apps/app', 'libs/core'].map(async (at) => (JSON.parse(await readFile(join(dir, at, 'package.json'), 'utf8')) as { name: string }).name));
    expect(names).toEqual(['@acme/app', '@acme/app', '@acme/core']);
    expect(await readdir(join(dir, 'apps'))).toEqual(['app']);
  });

  test('refuses a name with a slash that is no scope, and writes nothing', async () => {
    await expect(runInit({ cwd: dir, shape: 'monorepo', name: 'acme/app' })).rejects.toThrow(
      "init: 'acme/app' can't name a ts project; give it a name with --name, such as --name my-app",
    );
    expect(await readdir(dir)).toEqual([]);
  });
});

const noFailures = (): Promise<string[]> => Promise.resolve([]);

/** A probe that records what it was asked and fails `failing`, with findings. */
function recordingProbe(failing: readonly string[]) {
  const asked: { checks: string[]; targets: string[] }[] = [];
  const probe = (checks: string[], _cwd: string, config: CheckrideConfig): Promise<ProbeFailure[]> => {
    asked.push({ checks, targets: Object.keys(config.targets ?? {}) });
    return Promise.resolve(failing.map((slot) => ({ slot, kind: 'findings' as const, cause: '2 finding(s)' })));
  };
  return { asked, probe };
}

/** Discovery proposing a bash target ahead of the root one, as a repo's packs can't yet. */
const scriptsFirst = (): Promise<{ name: string; lang: string; root: string }[]> =>
  Promise.resolve([{ name: 'scripts', lang: 'bash', root: 'scripts' }, { name: 'app', lang: 'ts', root: '.' }]);

/** Discovery proposing only a bash target, as a repo whose root no ts target claims would. */
const scriptsOnly = (): Promise<{ name: string; lang: string; root: string }[]> =>
  Promise.resolve([{ name: 'scripts', lang: 'bash', root: 'scripts' }]);

describe('existing-project adoption (idempotent)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-existing-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  test.each([
    ['package.json', '"check": "checkride"'],
    ['.gitignore', '.check/'],
    ['AGENTS.md', 'checkride:begin'],
  ])('writes an existing repo’s %s through a link to a file it keeps elsewhere, and keeps the link', async (file, wrote) => {
    await writeFile(join(dir, 'package.json'), '{}');
    await rm(join(dir, file), { force: true });
    await mkdir(join(dir, 'shared'));
    await writeFile(join(dir, 'shared', 'original'), file === 'package.json' ? '{}' : 'kept\n');
    await symlink('shared/original', join(dir, file));
    await runInit({ cwd: dir, probeFailures: noFailures });
    const text = await readFile(join(dir, 'shared', 'original'), 'utf8');
    expect(text).toContain(wrote);
    if (file !== 'package.json') expect(text).toContain('kept\n');
    expect(await readlink(join(dir, file))).toBe('shared/original');
    await runInit({ cwd: dir, probeFailures: noFailures });
    expect(await readFile(join(dir, 'shared', 'original'), 'utf8')).toBe(text);
  });

  test.each(['package.json', '.gitignore', 'AGENTS.md', 'checkride.config.json'])('refuses an existing repo’s %s when it is a link out of the repo, before changing any files', async (file) => {
    const elsewhere = await mkdtemp(join(tmpdir(), 'checkride-elsewhere-'));
    try {
      await writeFile(join(elsewhere, 'original'), '{}');
      if (file !== 'package.json') await writeFile(join(dir, 'package.json'), '{}');
      await symlink(join(elsewhere, 'original'), join(dir, file));
      await expect(runInit({ cwd: dir, probeFailures: noFailures, force: true })).rejects.toThrow(/a symlink on the way leads outside the repository/);
      expect(await readFile(join(elsewhere, 'original'), 'utf8')).toBe('{}');
      expect((await readdir(dir)).toSorted()).toEqual([...new Set([file, 'package.json'])].toSorted());
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  test('announces the detected package manager as the first line under the headline', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await writeFile(join(dir, 'package-lock.json'), '{}');
    const out = sink();
    await runInit({ cwd: dir, probeFailures: noFailures, stdout: out });
    const lines = out.text().split('\n');
    expect(lines[0]).toMatch(/^checkride init: adopted \d+ slot\(s\); wrote \d+ file\(s\)\.$/);
    expect(lines[1]).toBe('  package manager: npm (detected)');
  });

  test('discovery that proposes only the root target keeps the repo implicit, and says nothing (R11.4)', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await writeFile(join(dir, 'tsconfig.json'), '{}');
    await mkdir(join(dir, 'scripts'));
    await writeFile(join(dir, 'scripts', 'deploy.sh'), '#!/bin/sh\n');
    const out = sink();
    await runInit({ cwd: dir, probeFailures: noFailures, stdout: out });
    expect(JSON.parse(await readFile(join(dir, 'checkride.config.json'), 'utf8'))).not.toHaveProperty('targets');
    expect(out.text()).not.toContain('discovered targets');
  });

  test('discovered targets are printed and written, the root target taking the adopted entries and the baseline’s keys', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await writeFile(join(dir, '.oxlintrc.json'), '{}');
    await mkdir(join(dir, 'scripts'));
    await writeFile(join(dir, 'checkride.baseline.json'), JSON.stringify({ schema_version: 1, slots: { lint: ['a.ts:no-x:bad'] } }));
    const out = sink();
    const result = await runInit({ cwd: dir, probeFailures: noFailures, stdout: out, discoverTargets: scriptsFirst });
    const cfg = JSON.parse(await readFile(join(dir, 'checkride.config.json'), 'utf8')) as Record<string, unknown>;
    expect(cfg['targets']).toEqual({
      app: { lang: 'ts', root: '.', checks: { lint: 'oxlint' } },
      scripts: { lang: 'bash', root: 'scripts' },
    });
    expect((cfg['checks'] as Record<string, unknown>)['lint']).toBeUndefined();
    expect(JSON.parse(await readFile(join(dir, 'checkride.baseline.json'), 'utf8')).slots).toEqual({ 'app:lint': ['a.ts:no-x:bad'] });
    expect(out.text()).toMatch(/discovered targets:\n {4}"targets": \{\n {6}"scripts": \{/);
    expect(out.text()).toContain('checkride.baseline.json: lint renamed app:lint (1 key)');
    expect(result.written.filter((file) => file.startsWith('checkride.config.json'))).toEqual(['checkride.config.json (targets)']);
    // The stanza lists the checks as the config now names them.
    expect(await readFile(join(dir, 'AGENTS.md'), 'utf8')).toContain('app:lint');
  });

  test('--dry-run prints the discovered targets and writes nothing, and a config that already declares targets is left alone', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await mkdir(join(dir, 'scripts'));
    const out = sink();
    await runInit({ cwd: dir, probeFailures: noFailures, stdout: out, discoverTargets: scriptsFirst, dryRun: true });
    expect(out.text()).toContain('discovered targets (not written: --dry-run):');
    expect(existsSync(join(dir, 'checkride.config.json'))).toBe(false);

    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ targets: { web: { lang: 'ts', root: '.' } } }));
    const kept = sink();
    await runInit({ cwd: dir, probeFailures: noFailures, stdout: kept, discoverTargets: scriptsFirst });
    expect(kept.text()).not.toContain('discovered targets');
    expect(JSON.parse(await readFile(join(dir, 'checkride.config.json'), 'utf8'))).toEqual({ targets: { web: { lang: 'ts', root: '.' } } });

    // An included file's targets are the config's as much as its own.
    await mkdir(join(dir, 'services'));
    await writeFile(join(dir, 'services', 'checkride.config.json'), JSON.stringify({ targets: { web: { lang: 'ts', root: '.' } } }));
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ include: ['services'] }));
    const included = sink();
    await runInit({ cwd: dir, probeFailures: noFailures, stdout: included, discoverTargets: scriptsFirst });
    expect(included.text()).not.toContain('discovered targets');
    expect(JSON.parse(await readFile(join(dir, 'checkride.config.json'), 'utf8'))).toEqual({ include: ['services'] });
  });

  test.each([
    ['its own lang', { lang: 'ts' }],
    ['the lang of a preset', { extends: './preset.json' }],
  ])("a local target's file with %s is left alone, since it can't declare targets, and init names the ones it found", async (_what, own) => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await writeFile(join(dir, 'preset.json'), JSON.stringify({ lang: 'ts' }));
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify(own));
    await mkdir(join(dir, 'scripts'));
    const out = sink();
    const result = await runInit({ cwd: dir, probeFailures: noFailures, stdout: out, discoverTargets: scriptsFirst });
    expect(JSON.parse(await readFile(join(dir, 'checkride.config.json'), 'utf8'))).toEqual(own);
    expect(result.written.filter((file) => file.startsWith('checkride.config.json'))).toEqual([]);
    expect(out.text()).not.toContain('discovered targets');
    // The one at `.` is the local target itself.
    expect(out.text()).toContain(
      "  not declared, since a local target's checkride.config.json can't hold targets: scripts (bash at scripts); add any the repo's own config lacks from its root, with checkride target add\n",
    );
    // The rest of the setup still lands.
    expect(result.written).toContain('AGENTS.md');
  });

  test("a local target with nothing below it to declare gets no line about targets", async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ lang: 'ts' }));
    const out = sink();
    await runInit({ cwd: dir, probeFailures: noFailures, stdout: out, discoverTargets: () => Promise.resolve([{ name: 'app', lang: 'ts', root: '.' }]) });
    expect(out.text()).not.toMatch(/discovered targets|not declared/);
  });

  /** A ts root with oxlint, and a scripts directory shellcheck lints, which discovery proposes as a bash target. */
  async function twoTargets(): Promise<void> {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await writeFile(join(dir, '.oxlintrc.json'), '{}');
    await mkdir(join(dir, 'scripts'));
    await writeFile(join(dir, 'scripts', '.shellcheckrc'), '');
    await writeFile(join(dir, 'scripts', 'deploy.sh'), '#!/bin/sh\n');
  }

  /**
   * #11: the probe and the capture ran before discovery's targets were in the
   * config, so neither saw them, and the first run went red on every
   * discovered target's debt. Both now run with them.
   */
  describe('discovered targets are probed, and captured', () => {
    test('each discovered target’s checks are probed, and a failing one is disabled in its own entry', async () => {
      await twoTargets();
      const { asked, probe } = recordingProbe(['scripts:lint', 'app:lint']);
      const result = await runInit({ cwd: dir, probeFailures: probe, discoverTargets: scriptsFirst, hook: false });
      expect(asked[0]?.checks).toEqual(expect.arrayContaining(['app:lint', 'scripts:lint']));
      expect(asked[0]?.targets).toEqual(['app', 'scripts']);
      expect(result.disabled).toEqual(expect.arrayContaining(['app:lint', 'scripts:lint']));
      const cfg = JSON.parse(await readFile(join(dir, 'checkride.config.json'), 'utf8')) as { targets: Record<string, { checks?: Record<string, unknown> }> };
      expect(cfg.targets['app']?.checks).toEqual({ lint: false });
      expect(cfg.targets['scripts']?.checks).toEqual({ lint: false });
    });

    test('--baseline grandfathers them, capturing once the config declares every target', async () => {
      await twoTargets();
      const { probe } = recordingProbe(['scripts:lint']);
      const declared: unknown[] = [];
      const captureBaseline = async (at: string): Promise<void> => {
        declared.push((JSON.parse(await readFile(join(at, 'checkride.config.json'), 'utf8')) as { targets?: unknown }).targets);
      };
      const result = await runInit({ cwd: dir, probeFailures: probe, discoverTargets: scriptsFirst, hook: false, baseline: true, captureBaseline });
      expect(result.grandfathered).toEqual(['scripts:lint']);
      expect(declared).toEqual([{ app: { lang: 'ts', root: '.', checks: { lint: 'oxlint' } }, scripts: { lang: 'bash', root: 'scripts' } }]);
    });

    test('a dry run probes them too, and writes and captures nothing', async () => {
      await twoTargets();
      const { asked, probe } = recordingProbe(['scripts:lint']);
      let captured = false;
      const out = sink();
      await runInit({
        cwd: dir, probeFailures: probe, discoverTargets: scriptsFirst, hook: false, baseline: true, dryRun: true, stdout: out,
        captureBaseline: () => { captured = true; return Promise.resolve(); },
      });
      expect(asked[0]?.checks).toContain('scripts:lint');
      expect(out.text()).toContain(`grandfathered failing slots into checkride.baseline.json: scripts:lint (2 finding(s))`);
      expect(captured).toBe(false);
      expect(existsSync(join(dir, 'checkride.config.json'))).toBe(false);
    });

    /** Review of #11: what the probe never asks about, so it never switches it off. */
    test('the probe leaves out the publish bundle, which runs no build at init, and unclaimed, which discovery relies on', async () => {
      await twoTargets();
      await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy', scripts: { build: 'tsc' } }));
      const { asked, probe } = recordingProbe(['app:lint']);
      await runInit({ cwd: dir, probeFailures: probe, discoverTargets: scriptsFirst, hook: false, add: ['publish'] });
      expect(asked[0]?.checks).toEqual(expect.arrayContaining(['app:lint', 'scripts:lint']));
      for (const name of ['build', 'publint', 'attw', 'pack', 'smoke', 'snippets', 'unclaimed']) expect(asked[0]?.checks).not.toContain(name);
      const cfg = JSON.parse(await readFile(join(dir, 'checkride.config.json'), 'utf8')) as { checks: Record<string, unknown> };
      expect(cfg.checks['build']).not.toBe(false);
      expect(cfg.checks['unclaimed']).toBeUndefined();
    });

    test('in a repo with its own config, a discovered target’s failing check is written false with the targets', async () => {
      await twoTargets();
      await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ checks: { lint: 'oxlint' } }));
      const { probe } = recordingProbe(['scripts:lint']);
      const result = await runInit({ cwd: dir, probeFailures: probe, discoverTargets: scriptsFirst, hook: false });
      expect(result.disabled).toEqual(['scripts:lint']);
      const cfg = JSON.parse(await readFile(join(dir, 'checkride.config.json'), 'utf8')) as { targets: Record<string, { checks?: Record<string, unknown> }> };
      expect(cfg.targets['scripts']?.checks).toEqual({ lint: false });
      expect(cfg.targets['app']?.checks).toEqual({ lint: 'oxlint' });
    });

    test('a config that already declares targets has their checks probed and grandfathered by name', async () => {
      await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
      await mkdir(join(dir, 'web'));
      await writeFile(join(dir, 'web', 'package.json'), '{}');
      await writeFile(join(dir, 'web', '.oxlintrc.json'), '{}');
      await writeFile(join(dir, 'checkride.config.json'), JSON.stringify({ targets: { web: { lang: 'ts', root: 'web' } }, unclaimed: { ignore: ['package.json'] } }));
      const { asked, probe } = recordingProbe(['web:lint']);
      let captures = 0;
      const result = await runInit({
        cwd: dir, probeFailures: probe, hook: false, baseline: true,
        captureBaseline: () => { captures += 1; return Promise.resolve(); },
      });
      expect(asked[0]?.checks).toContain('web:lint');
      expect(result.grandfathered).toEqual(['web:lint']);
      expect(captures).toBe(1);
    });
  });

  /** #12: the stanza names what no check reaches, so an agent doesn't read the active checks as covering it. */
  test('a tooling-only workspace root names the ts configs no check reaches, in its report and its stanza', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy', devDependencies: { oxlint: '1.0.0' } }));
    await writeFile(join(dir, 'tsconfig.base.json'), '{}');
    await mkdir(join(dir, 'packages', 'a'), { recursive: true });
    await writeFile(join(dir, 'packages', 'a', 'tsconfig.json'), '{}');
    const out = sink();
    await runInit({ cwd: dir, probeFailures: noFailures, stdout: out, hook: false });
    expect(out.text()).toContain('  not covered: types has no tool under `.`, so 1 nested tsconfig.json file(s) go unchecked (packages/a/tsconfig.json)');
    expect(await readFile(join(dir, 'AGENTS.md'), 'utf8')).toContain(
      'Not covered: `types` (1 nested tsconfig.json file(s) under `.`). No check reads these, so a green run says nothing about that code.',
    );
  });

  test('a go.mod root with no package.json adopts the go pack’s tools, and writes no package.json (R2.1)', async () => {
    await writeFile(join(dir, 'go.mod'), 'module example.com/legacy\n\ngo 1.24\n');
    await writeFile(join(dir, '.golangci.yml'), 'version: "2"\n');
    const result = await runInit({ cwd: dir, probeFailures: noFailures, hook: false });
    expect(result.mode).toBe('existing');
    const cfg = JSON.parse(await readFile(join(dir, 'checkride.config.json'), 'utf8')) as { checks: Record<string, unknown> };
    expect(cfg.checks).toMatchObject({ types: 'go-build', lint: 'golangci-lint', test: 'go-test' });
    expect(cfg).not.toHaveProperty('targets');
    expect(existsSync(join(dir, 'package.json'))).toBe(false);
  });

  test('a go.mod root with no package.json announces no package manager', async () => {
    await writeFile(join(dir, 'go.mod'), 'module example.com/legacy\n\ngo 1.24\n');
    const out = sink();
    await runInit({ cwd: dir, probeFailures: noFailures, hook: false, stdout: out });
    expect(out.text()).toMatch(/^checkride init: adopted \d+ slot\(s\)/);
    expect(out.text()).not.toContain('package manager');
  });

  test('--add refuses a ts pack config in a go.mod root, and writes nothing', async () => {
    await writeFile(join(dir, 'go.mod'), 'module example.com/legacy\n\ngo 1.24\n');
    await expect(runInit({ cwd: dir, add: ['spell', 'lint', 'publish'], probeFailures: noFailures, hook: false })).rejects.toThrow(
      "init: --add lint, publish scaffolds the ts pack's config, and this root's pack is go; --add takes docs, spell, prose here",
    );
    expect(await readdir(dir)).toEqual(['go.mod']);
  });

  test('--add scaffolds a repo-scope config in a go.mod root', async () => {
    await writeFile(join(dir, 'go.mod'), 'module example.com/legacy\n\ngo 1.24\n');
    await runInit({ cwd: dir, add: ['spell'], probeFailures: noFailures, hook: false });
    expect(existsSync(join(dir, 'cspell.json'))).toBe(true);
  });

  test('--add scaffolds the python pack’s blessed configs in a pyproject.toml root, and adopts what they configure (D38)', async () => {
    await writeFile(join(dir, 'pyproject.toml'), '[project]\nname = "legacy"\n');
    const result = await runInit({ cwd: dir, add: ['lint', 'types', 'docs'], probeFailures: noFailures, hook: false });
    expect(result.written).toEqual(expect.arrayContaining(['ruff.toml', 'mypy.ini', '.markdownlint-cli2.jsonc']));
    const cfg = JSON.parse(await readFile(join(dir, 'checkride.config.json'), 'utf8')) as { checks: Record<string, unknown> };
    expect(cfg.checks).toMatchObject({ lint: 'ruff', types: 'mypy' });
    expect(existsSync(join(dir, 'package.json'))).toBe(false);
  });

  test('--add in a pyproject.toml root leaves a tool its [tool.*] table configures, and refuses a ts pack config', async () => {
    await writeFile(join(dir, 'pyproject.toml'), '[tool.mypy]\nstrict = true\n');
    const result = await runInit({ cwd: dir, add: ['types'], probeFailures: noFailures, hook: false });
    expect(existsSync(join(dir, 'mypy.ini'))).toBe(false);
    expect(result.skipped).toContain('--add types (pyproject.toml: [tool.mypy] configures it already)');
    await expect(runInit({ cwd: dir, add: ['dead'], probeFailures: noFailures, hook: false })).rejects.toThrow(
      "init: --add dead scaffolds the ts pack's config, and this root's pack is python; --add takes types, format, lint, test, docs, spell, prose here",
    );
  });

  test('--add lint scaffolds .tflint.hcl at a root a .tf file makes terraform’s, and adopts tflint', async () => {
    await writeFile(join(dir, 'main.tf'), 'terraform {}\n');
    const result = await runInit({ cwd: dir, add: ['lint'], probeFailures: noFailures, hook: false });
    expect(result.written).toContain('.tflint.hcl');
    const cfg = JSON.parse(await readFile(join(dir, 'checkride.config.json'), 'utf8')) as { checks: Record<string, unknown> };
    expect(cfg.checks).toMatchObject({ lint: 'tflint' });
    await expect(runInit({ cwd: dir, add: ['test'], probeFailures: noFailures, hook: false })).rejects.toThrow(
      "init: --add test scaffolds the ts pack's config, and this root's pack is terraform; --add takes lint, docs, spell, prose here",
    );
  });

  test('--add keeps scaffolding the ts pack’s configs where a package.json sits beside a go.mod', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await writeFile(join(dir, 'go.mod'), 'module example.com/legacy\n\ngo 1.24\n');
    await runInit({ cwd: dir, add: ['lint'], probeFailures: noFailures, hook: false });
    expect(existsSync(join(dir, '.oxlintrc.json'))).toBe(true);
  });

  test('discovery beside a go.mod root converts the implicit target as a go one', async () => {
    await writeFile(join(dir, 'go.mod'), 'module example.com/legacy\n\ngo 1.24\n');
    await mkdir(join(dir, 'scripts'));
    await runInit({ cwd: dir, probeFailures: noFailures, hook: false, discoverTargets: scriptsOnly });
    const cfg = JSON.parse(await readFile(join(dir, 'checkride.config.json'), 'utf8')) as Record<string, unknown>;
    expect(cfg['targets']).toEqual({
      app: { lang: 'go', root: '.', checks: { types: 'go-build', test: 'go-test' } },
      scripts: { lang: 'bash', root: 'scripts' },
    });
  });

  test('a workspace root that runs no ts tool declares its packages, not itself, and unclaimed.ignore takes its package.json', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'acme', private: true, devDependencies: { checkride: '0.15.0' } }));
    await writeFile(join(dir, 'pnpm-workspace.yaml'), 'packages:\n  - web\n');
    await mkdir(join(dir, 'web'));
    await writeFile(join(dir, 'web', 'package.json'), JSON.stringify({ name: '@acme/web', private: true }));
    await writeFile(join(dir, 'web', 'tsconfig.json'), '{}');
    await mkdir(join(dir, 'api'));
    await writeFile(join(dir, 'api', 'go.mod'), 'module example.com/api\n\ngo 1.24\n');
    await mkdir(join(dir, 'scripts'));
    await writeFile(join(dir, 'scripts', 'deploy.sh'), '#!/bin/sh\necho deploy\n');
    const out = sink();
    await runInit({ cwd: dir, probeFailures: noFailures, hook: false, stdout: out });
    const cfg = JSON.parse(await readFile(join(dir, 'checkride.config.json'), 'utf8')) as Record<string, unknown>;
    expect(cfg['targets']).toEqual({
      web: { lang: 'ts', root: 'web' },
      api: { lang: 'go', root: 'api' },
      scripts: { lang: 'bash', root: 'scripts' },
    });
    expect(cfg['unclaimed']).toEqual({ ignore: ['package.json'] });
    expect(configProblem(cfg, { cwd: dir, layer: 'repo' })).toBeNull();
    expect(out.text()).toContain('unclaimed.ignore: package.json, a root that runs no ts tool of its own, so no ts target claims it');
  });

  test('a root with no marker but projects below it is adopted, its targets declared, and nothing scaffolded', async () => {
    await writeFile(join(dir, 'README.md'), '# acme\n');
    await mkdir(join(dir, 'api'));
    await writeFile(join(dir, 'api', 'go.mod'), 'module example.com/api\n\ngo 1.24\n');
    await mkdir(join(dir, 'scripts'));
    await writeFile(join(dir, 'scripts', 'deploy.sh'), '#!/bin/sh\necho deploy\n');
    const out = sink();
    const result = await runInit({ cwd: dir, probeFailures: noFailures, hook: false, stdout: out });
    expect(result.mode).toBe('existing');
    const cfg = JSON.parse(await readFile(join(dir, 'checkride.config.json'), 'utf8')) as Record<string, unknown>;
    // The root marks no pack and configures no tool, so no ts target is invented at it.
    expect(cfg['targets']).toEqual({ api: { lang: 'go', root: 'api' }, scripts: { lang: 'bash', root: 'scripts' } });
    expect(configProblem(cfg, { cwd: dir, layer: 'repo' })).toBeNull();
    for (const scaffolded of ['package.json', 'tsconfig.json', 'src']) expect(existsSync(join(dir, scaffolded))).toBe(false);
    expect(out.text()).toContain('targets.api: a go target rooted at api');
  });

  test('--lang is refused where projects sit below a root with no marker, naming them', async () => {
    await writeFile(join(dir, 'README.md'), '# acme\n');
    await mkdir(join(dir, 'infra'));
    await writeFile(join(dir, 'infra', 'main.tf'), 'locals {}\n');
    await expect(runInit({ cwd: dir, lang: 'go', probeFailures: noFailures, hook: false })).rejects.toThrow(
      'init: --lang go scaffolds a new project, and this directory has a terraform project in infra/; run it in an empty directory',
    );
    expect(await readdir(dir)).toEqual(['README.md', 'infra']);
  });

  test('real discovery of a go.work below a root go.mod declares the workspace alone, and writes a config that holds', async () => {
    await writeFile(join(dir, 'go.mod'), 'module example.com/legacy\n\ngo 1.24\n');
    await mkdir(join(dir, 'svc', 'api'), { recursive: true });
    await writeFile(join(dir, 'svc', 'go.work'), 'go 1.24\n\nuse ./api\n');
    await writeFile(join(dir, 'svc', 'api', 'go.mod'), 'module example.com/api\n\ngo 1.24\n');
    const out = sink();
    await runInit({ cwd: dir, probeFailures: noFailures, hook: false, stdout: out });
    const cfg = JSON.parse(await readFile(join(dir, 'checkride.config.json'), 'utf8')) as Record<string, unknown>;
    // The root module is no target's, so its adopted entries have no home, and say so.
    expect(cfg['targets']).toEqual({ svc: { lang: 'go', root: 'svc' } });
    expect(cfg['checks'] ?? {}).not.toHaveProperty('types');
    expect(out.text()).toContain('targets.svc: a go target rooted at svc');
    expect(out.text()).toContain('checks.types dropped: no go target sits at the repo root to take it');
    expect(configProblem(cfg, { cwd: dir, layer: 'repo' })).toBeNull();
  });

  test('adopts detected tools and refreshes idempotently', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await writeFile(join(dir, 'tsconfig.json'), '{}');
    await writeFile(join(dir, '.oxlintrc.json'), '{}');

    const first = await runInit({ cwd: dir, probeFailures: noFailures });
    expect(first.mode).toBe('existing');
    const cfg: { checks: Record<string, string | false> } = JSON.parse(await readFile(join(dir, 'checkride.config.json'), 'utf8'));
    expect(cfg.checks['types']).toBe('tsc');
    expect(cfg.checks['lint']).toBe('oxlint');
    const agents1 = await readFile(join(dir, 'AGENTS.md'), 'utf8');

    const second = await runInit({ cwd: dir, probeFailures: noFailures });
    const agents2 = await readFile(join(dir, 'AGENTS.md'), 'utf8');
    expect(agents2).toBe(agents1);
    expect(second.skipped).toContain('AGENTS.md (stanza unchanged)');
    expect(second.skipped).toContain('checkride.config.json (exists)');
  });

  test('disables a slot whose check fails and reports it (step 3)', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await writeFile(join(dir, 'tsconfig.json'), '{}');
    await writeFile(join(dir, '.oxlintrc.json'), '{}');

    const result = await runInit({
      cwd: dir,
      probeFailures: (slots) => Promise.resolve(slots.includes('lint') ? ['lint'] : []),
    });
    expect(result.disabled).toContain('lint');
    const cfg: { checks: Record<string, string | false> } = JSON.parse(await readFile(join(dir, 'checkride.config.json'), 'utf8'));
    expect(cfg.checks['lint']).toBe(false);
    expect(cfg.checks['types']).toBe('tsc');
  });

  /** What a probe says of an oxlint nothing installed yet, as the pnpm setup hint words it. */
  const UNINSTALLED: ProbeFailure = { slot: 'lint', kind: 'setup', cause: "`oxlint` isn't in node_modules/.bin, and checks never install a tool: run `pnpm install` first" };

  test("a slot that can't run until set up stays enabled, and the report names why beside each failing slot", async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await writeFile(join(dir, 'tsconfig.json'), '{}');
    await writeFile(join(dir, '.oxlintrc.json'), '{}');
    const out = sink();
    const result = await runInit({ cwd: dir, stdout: out, probeFailures: () => Promise.resolve([UNINSTALLED, { slot: 'types', kind: 'failed', cause: 'exited 2' }]) });
    expect(result).toMatchObject({ setup: ['lint'], disabled: ['types'], grandfathered: [] });
    const cfg = JSON.parse(await readFile(join(dir, 'checkride.config.json'), 'utf8')) as { checks: Record<string, string | false> };
    expect(cfg.checks['lint']).toBe('oxlint');
    expect(cfg.checks['types']).toBe(false);
    expect(out.text()).toContain('  disabled failing slots (enable as you fix): types (exited 2)\n');
    expect(out.text()).toContain(
      "  left on, can't run until set up (then `checkride baseline` grandfathers what it finds): lint (`oxlint` isn't in node_modules/.bin, and checks never install a tool: run `pnpm install` first)\n",
    );
  });

  test('under --baseline a slot that needs setup is still left on, never grandfathered, and alone captures nothing', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await writeFile(join(dir, '.oxlintrc.json'), '{}');
    let captured = false;
    const out = sink();
    const result = await runInit({
      cwd: dir,
      baseline: true,
      stdout: out,
      probeFailures: () => Promise.resolve([UNINSTALLED]),
      captureBaseline: () => { captured = true; return Promise.resolve(); },
    });
    expect(result).toMatchObject({ setup: ['lint'], grandfathered: [], disabled: [] });
    expect(captured).toBe(false);
    expect(out.text()).not.toContain('grandfathered failing slots');
  });

  test('a tsc that stopped short is left on, on a line of its own naming what stopped it, with or without --baseline', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await writeFile(join(dir, 'tsconfig.json'), '{}');
    await writeFile(join(dir, '.oxlintrc.json'), '{}');
    const why = "tsc stopped short at `src/a.ts(1,34): error TS1005: ',' expected.`";
    const answers: ProbeFailure[] = [UNINSTALLED, { slot: 'types', kind: 'setup', cause: why, stopped: true }];
    for (const baseline of [false, true]) {
      let captured = false;
      const out = sink();
      const result = await runInit({
        cwd: dir, stdout: out, dryRun: true, baseline, probeFailures: () => Promise.resolve(answers),
        captureBaseline: () => { captured = true; return Promise.resolve(); },
      });
      expect(result).toMatchObject({ setup: ['types', 'lint'], grandfathered: [], disabled: [] });
      expect(captured).toBe(false);
      expect(out.text()).toContain(`  left on, stopped short of some errors (fix what stopped it, then \`checkride baseline\` grandfathers the rest): types (${why})\n`);
      expect(out.text()).toContain(`  left on, can't run until set up (then \`checkride baseline\` grandfathers what it finds): lint (${UNINSTALLED.cause})\n`);
    }
  });

  test('findings are grandfathered or disabled as before, each named with how many, beside bare names and a setup slot', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await writeFile(join(dir, '.oxlintrc.json'), '{}');
    await writeFile(join(dir, 'vitest.config.ts'), 'export default {};\n');
    await writeFile(join(dir, '.markdownlint-cli2.jsonc'), '{}');
    const answers: (string | ProbeFailure)[] = [{ slot: 'lint', kind: 'findings', cause: '3 finding(s)' }, 'test', { ...UNINSTALLED, slot: 'docs' }];
    const plain = sink();
    const disabled = await runInit({ cwd: dir, stdout: plain, dryRun: true, probeFailures: () => Promise.resolve(answers) });
    expect(disabled).toMatchObject({ disabled: ['lint', 'test'], grandfathered: [], setup: ['docs'] });
    expect(plain.text()).toContain('  disabled failing slots (enable as you fix): lint (3 finding(s)), test\n');
    const grandfather = sink();
    const kept = await runInit({ cwd: dir, stdout: grandfather, dryRun: true, baseline: true, probeFailures: () => Promise.resolve(answers) });
    expect(kept).toMatchObject({ grandfathered: ['lint'], disabled: ['test'], setup: ['docs'] });
    expect(grandfather.text()).toContain('  grandfathered failing slots into checkride.baseline.json: lint (3 finding(s))\n');
  });

  test('--baseline grandfathers fingerprintable failures and only disables the rest (c10)', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await writeFile(join(dir, 'tsconfig.json'), '{}'); // types → tsc (fingerprintable)
    await writeFile(join(dir, '.oxlintrc.json'), '{}'); // lint → oxlint (fingerprintable)
    await writeFile(join(dir, 'vitest.config.ts'), 'export default {};\n'); // test → vitest (no fingerprint extractor)

    let captured = false;
    const result = await runInit({
      cwd: dir,
      baseline: true,
      probeFailures: () => Promise.resolve(['types', 'lint', 'test']),
      captureBaseline: () => { captured = true; return Promise.resolve(); },
    });

    expect(captured).toBe(true);
    expect(result.grandfathered).toEqual(['types', 'lint']); // masked by the baseline, stays enabled
    expect(result.disabled).toEqual(['test']); // no extractor → still falls back to `false`
    const cfg = JSON.parse(await readFile(join(dir, 'checkride.config.json'), 'utf8')) as { checks: Record<string, string | false> };
    expect(cfg.checks['types']).toBe('tsc');
    expect(cfg.checks['lint']).toBe('oxlint');
    expect(cfg.checks['test']).toBe(false);
  });

  test.each([true, false])('--baseline checks for a shared file before changing the project (dry run %s)', async (dryRun) => {
    await writeFile(join(dir, 'package.json'), '{}');
    await writeFile(join(dir, 'checkride.evals.baseline.json'), '{}');
    await symlink('checkride.evals.baseline.json', join(dir, 'checkride.baseline.json'));
    await expect(runInit({ cwd: dir, baseline: true, dryRun, probeFailures: noFailures })).rejects.toThrow('the same file as checkride.evals.baseline.json');
    expect(await readFile(join(dir, 'package.json'), 'utf8')).toBe('{}');
    expect(existsSync(join(dir, 'checkride.config.json'))).toBe(false);
  });

  test('--baseline does not capture when nothing fingerprintable is failing', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await writeFile(join(dir, 'vitest.config.ts'), 'export default {};\n'); // only a non-fingerprintable slot

    let captured = false;
    const result = await runInit({
      cwd: dir,
      baseline: true,
      probeFailures: () => Promise.resolve(['test']),
      captureBaseline: () => { captured = true; return Promise.resolve(); },
    });

    expect(captured).toBe(false); // no fingerprintable debt → no baseline written
    expect(result.grandfathered).toEqual([]);
    expect(result.disabled).toEqual(['test']);
  });

  test("--baseline grandfathers a failing tsc's errors instead of disabling types", async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await writeFile(join(dir, 'tsconfig.json'), '{}'); // types → tsc
    // tsc 7.0.2's real `--build` output, on stdout where it prints it.
    const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
    const stdout = await readFile(join(fixtures, 'findings-tsc-build.txt'), 'utf8');
    const runner: CheckRunner = (r) =>
      Promise.resolve(r.slot === 'types' ? { ok: false, exit_code: 2, stdout, stderr: '' } : { ok: true, exit_code: 0, stdout: '', stderr: '' });

    const result = await runInit({
      cwd: dir,
      baseline: true,
      probeFailures: () => Promise.resolve([{ slot: 'types', kind: 'findings', cause: '8 finding(s)' }]),
      captureBaseline: (at) => runBaseline({ cwd: at, runner, stderr: { write: () => true } }).then(() => undefined),
    });

    expect(result.grandfathered).toEqual(['types']);
    expect(result.disabled).toEqual([]);
    const cfg = JSON.parse(await readFile(join(dir, 'checkride.config.json'), 'utf8')) as { checks: Record<string, string | false> };
    expect(cfg.checks['types']).toBe('tsc');
    const baseline = JSON.parse(await readFile(join(dir, 'checkride.baseline.json'), 'utf8')) as { slots: Record<string, string[]>; counts?: Record<string, Record<string, number>> };
    expect(baseline.slots['types']).toHaveLength(6); // eight errors, two keys holding two each
    expect(Object.values(baseline.counts?.['types'] ?? {})).toEqual([2, 2]);
  });

  test('--baseline grandfathers failing markdown instead of disabling docs (D32)', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await writeFile(join(dir, '.markdownlint-cli2.jsonc'), '{}'); // docs → markdownlint-cli2
    // markdownlint-cli2 0.23.3's real report, on stderr where it prints it (D49).
    const fixtures = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
    const stderr = await readFile(join(fixtures, 'findings-markdownlint-cli2.stderr.txt'), 'utf8');
    const runner: CheckRunner = (r) =>
      Promise.resolve(r.slot === 'docs' ? { ok: false, exit_code: 1, stdout: '', stderr } : { ok: true, exit_code: 0, stdout: '', stderr: '' });

    const result = await runInit({
      cwd: dir,
      baseline: true,
      probeFailures: () => Promise.resolve(['docs']),
      captureBaseline: (at) => runBaseline({ cwd: at, runner, stderr: { write: () => true } }).then(() => undefined),
    });

    expect(result.grandfathered).toEqual(['docs']);
    expect(result.disabled).toEqual([]);
    const cfg = JSON.parse(await readFile(join(dir, 'checkride.config.json'), 'utf8')) as { checks: Record<string, string | false> };
    expect(cfg.checks['docs']).toBe('markdownlint-cli2');
    const baseline = JSON.parse(await readFile(join(dir, 'checkride.baseline.json'), 'utf8')) as { slots: Record<string, string[]> };
    expect(baseline.slots['docs']).toHaveLength(9); // its ten findings less the one warning
  });

  test('--baseline --dry-run reports grandfathering but never writes the baseline', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await writeFile(join(dir, '.oxlintrc.json'), '{}'); // lint → oxlint (fingerprintable)

    let captured = false;
    const result = await runInit({
      cwd: dir,
      baseline: true,
      dryRun: true,
      probeFailures: () => Promise.resolve(['lint']),
      captureBaseline: () => { captured = true; return Promise.resolve(); },
    });

    expect(captured).toBe(false); // a dry run must not capture
    expect(existsSync(join(dir, 'checkride.baseline.json'))).toBe(false);
    expect(result.grandfathered).toEqual(['lint']); // still reported, like every other dry-run write
  });

  test('appends .check/ to an existing .gitignore, then skips once present', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await writeFile(join(dir, '.gitignore'), 'node_modules\n');

    const first = await runInit({ cwd: dir, probeFailures: noFailures });
    expect(first.written).toContain('.gitignore (appended .check/)');
    expect(await readFile(join(dir, '.gitignore'), 'utf8')).toBe('node_modules\n.check/\n');

    const second = await runInit({ cwd: dir, probeFailures: noFailures });
    expect(second.skipped).toContain('.gitignore (.check/ already ignored)');
    expect(await readFile(join(dir, '.gitignore'), 'utf8')).toBe('node_modules\n.check/\n');
  });

  test('creates a .gitignore with .check/ when the repo has none', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));

    const result = await runInit({ cwd: dir, probeFailures: noFailures });
    expect(result.written).toContain('.gitignore');
    expect(await readFile(join(dir, '.gitignore'), 'utf8')).toBe('.check/\n');
  });

  test('adds the check alias to an existing package.json, preserving scripts', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy', scripts: { build: 'tsc' } }));
    const result = await runInit({ cwd: dir, probeFailures: noFailures });
    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts['check']).toBe('checkride');
    expect(pkg.scripts['build']).toBe('tsc');
    expect(result.written).toContain('package.json (added check script)');
  });

  test.each([
    ['tabs', '{\n\t"name": "legacy",\n\t"scripts": {\n\t\t"build": "tsc"\n\t}\n}\n', '{\n\t"name": "legacy",\n\t"scripts": {\n\t\t"build": "tsc",\n\t\t"check": "checkride"\n\t}\n}\n'],
    ['Windows line endings', '{\r\n    "name": "legacy"\r\n}\r\n', '{\r\n    "name": "legacy",\r\n    "scripts": {\r\n        "check": "checkride"\r\n    }\r\n}\r\n'],
    ['no last newline', '{\n  "name": "legacy"\n}', '{\n  "name": "legacy",\n  "scripts": {\n    "check": "checkride"\n  }\n}'],
  ])('adds it to a package.json laid out with %s, and keeps the layout', async (_, before, after) => {
    await writeFile(join(dir, 'package.json'), before);
    await runInit({ cwd: dir, probeFailures: noFailures });
    expect(await readFile(join(dir, 'package.json'), 'utf8')).toBe(after);
  });

  test('never overwrites an existing check script, and says so when that script does not name checkride', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy', scripts: { check: 'make verify' } }));
    const out = sink();
    const result = await runInit({ cwd: dir, probeFailures: noFailures, stdout: out });
    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts['check']).toBe('make verify');
    expect(result.skipped).toContain('package.json (check script exists)');
    const note = "  package.json: kept its own check script, `make verify`, which doesn't name checkride. The stanza and the gate run that script, so make sure it runs `checkride`.\n";
    expect(out.text()).toContain(note);
    const setup = sink();
    await runAgentSetup({ cwd: dir, stdout: setup });
    expect(setup.text()).toContain(note);
  });

  test.each([
    ['itself', { check: 'checkride --bail' }],
    ['through a script it names', { check: 'pnpm run lint && pnpm run verify', verify: 'checkride --all' }],
  ])('says nothing of a check script that names checkride %s', async (_, scripts) => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy', scripts }));
    const out = sink();
    await runInit({ cwd: dir, probeFailures: noFailures, stdout: out });
    expect(out.text()).not.toContain('package.json:');
  });

  /** `package.json`, by its dependencies, beside a `mise.toml` that pins checkride. */
  test.each([
    ['adds no check script where mise pins the only checkride, so the stanza and the gate run that one', {}, undefined, 'mise exec -- checkride'],
    ['adds the check script where package.json lists checkride too', { devDependencies: { checkride: '0.27.0' } }, 'checkride', 'pnpm check'],
  ])('%s', async (_, dependencies, script, command) => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy', ...dependencies }));
    await writeFile(join(dir, 'mise.toml'), '[tools]\n"github:robmclarty/checkride" = "0.27.0"\n');
    await runInit({ cwd: dir, hooks: ['gate'], probeFailures: noFailures });
    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as { scripts?: Record<string, string> };
    expect(pkg.scripts?.['check']).toBe(script);
    expect(await readFile(join(dir, 'AGENTS.md'), 'utf8')).toContain(`\`${command}\` is the single source of truth`);
    expect((await readFile(join(dir, GATE_SCRIPT_FILE), 'utf8')).includes('mise exec -- checkride gate')).toBe(script === undefined);
  });

  test.each([
    ['{ not valid json', 'invalid package.json: '],
    ['null', 'invalid package.json: not a JSON object'],
    ['[]', 'invalid package.json: not a JSON object'],
  ])('stops at a malformed package.json, %j, naming it and writing nothing', async (text, message) => {
    await writeFile(join(dir, 'package.json'), text);
    await expect(runInit({ cwd: dir, probeFailures: noFailures })).rejects.toThrow(message);
    await expect(runAgentSetup({ cwd: dir })).rejects.toThrow(message);
    expect(await readdir(dir)).toEqual(['package.json']);
  });

  test('reads a package.json that opens with a byte order mark, as npm does', async () => {
    await writeFile(join(dir, 'package.json'), `\uFEFF${JSON.stringify({ name: 'legacy' })}`);
    await runInit({ cwd: dir, probeFailures: noFailures });
    expect(JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))).toEqual({ name: 'legacy', scripts: { check: 'checkride' } });
  });

  test("a failing check the repo's own config runs is left on, and the report says so", async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    const mine = JSON.stringify({ checks: { links: 'links' } });
    await writeFile(join(dir, 'checkride.config.json'), mine);
    const out = sink();
    const result = await runInit({ cwd: dir, stdout: out, probeFailures: () => Promise.resolve([{ slot: 'links', kind: 'failed', cause: 'exited 1' }]) });
    expect(result).toMatchObject({ kept: ['links'], disabled: [], grandfathered: [], setup: [] });
    expect(await readFile(join(dir, 'checkride.config.json'), 'utf8')).toBe(mine);
    expect(out.text()).toContain('  failing, left on as checkride.config.json has them: links (exited 1)\n');
    expect(out.text()).not.toContain('disabled failing slots');
  });

  test('init --hook gate run twice leaves its own hook scripts out of discovery, and the config as it was', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await runInit({ cwd: dir, hooks: ['gate'], probeFailures: noFailures });
    const before = await readFile(join(dir, 'checkride.config.json'), 'utf8');
    const second = await runInit({ cwd: dir, hooks: ['gate'], probeFailures: noFailures });
    expect(second.written).toEqual([]);
    expect(await readFile(join(dir, 'checkride.config.json'), 'utf8')).toBe(before);
  });

  test('--add scaffolds blessed configs for empty slots', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    const result = await runInit({ cwd: dir, add: ['lint', 'spell'], probeFailures: noFailures });
    expect(existsSync(join(dir, '.oxlintrc.json'))).toBe(true);
    expect(existsSync(join(dir, 'cspell.json'))).toBe(true);
    // the just-added lint slot is now adopted (detected) in the written config
    const cfg = JSON.parse(await readFile(join(dir, 'checkride.config.json'), 'utf8')) as { checks: Record<string, string | false> };
    expect(cfg.checks['lint']).toBe('oxlint');
    expect(result.written.some((f) => f.includes('.oxlintrc.json'))).toBe(true);
  });

  test('--add format scaffolds the blessed prettier config', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    const result = await runInit({ cwd: dir, add: ['format'], probeFailures: noFailures });
    expect(existsSync(join(dir, '.prettierrc.json'))).toBe(true);
    expect(result.written.some((f) => f.includes('.prettierrc.json'))).toBe(true);
    // format is opt-in: scaffolding its config does not enable it in checks.
    const cfg = JSON.parse(await readFile(join(dir, 'checkride.config.json'), 'utf8')) as { checks: Record<string, unknown> };
    expect(cfg.checks['format']).toBeUndefined();
  });

  test('--add struct scaffolds the boundary rule, not checkride’s style opinions', async () => {
    // An existing repo has already chosen whether it uses classes, default
    // exports, and NodeNext extensions. Handing it three rules that say
    // otherwise turns adoption into a wall of findings about code it always
    // wrote. The boundary rule is the one that makes `struct` the slot it is.
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await runInit({ cwd: dir, add: ['struct'], probeFailures: noFailures });
    expect(existsSync(join(dir, 'sgconfig.yml'))).toBe(true);
    expect(existsSync(join(dir, 'rules/no-deep-sibling-import.yml'))).toBe(true);
    for (const r of ['no-class.yml', 'no-default-export.yml', 'require-js-extension.yml']) {
      expect(existsSync(join(dir, 'rules', r)), r).toBe(false);
    }
  });

  test('--add prose scaffolds a vale config that points at the style it also writes', async () => {
    // The pair is the point: .vale.ini is nothing but a pointer at a
    // StylesPath, and vale run against an empty one reports nothing at all —
    // a green check that checked no prose. Assert the pointer resolves.
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    const result = await runInit({ cwd: dir, add: ['prose'], probeFailures: noFailures });

    const ini = await readFile(join(dir, '.vale.ini'), 'utf8');
    const stylesPath = /^StylesPath\s*=\s*(\S+)$/m.exec(ini)?.[1];
    expect(stylesPath).toBe('.vale/styles');
    for (const rule of ['Drift.yml', 'Latin.yml', 'LyHyphen.yml', 'Minted.yml', 'ThereIs.yml', 'Weasel.yml']) {
      expect(existsSync(join(dir, stylesPath ?? '', 'Repo', rule)), rule).toBe(true);
    }
    expect(result.written).toContain('.vale.ini');

    // cspell owns spelling (D2) and the vocabulary file is the same wordlist
    // through another door (D17); both stay off, or adopting `prose` hands the
    // repo a second dictionary to maintain.
    expect(ini).toMatch(/^Vale\.Spelling\s*=\s*NO$/m);
    expect(ini).toMatch(/^Vale\.Terms\s*=\s*NO$/m);
    // The subjective rule ships in the style but disabled in the config.
    expect(ini).toMatch(/^Repo\.Weasel\s*=\s*NO$/m);

    // prose is opt-in: scaffolding its config does not enable it in checks.
    const cfg = JSON.parse(await readFile(join(dir, 'checkride.config.json'), 'utf8')) as { checks: Record<string, unknown> };
    expect(cfg.checks['prose']).toBeUndefined();
  });

  test('--add never clobbers a config that already exists', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await writeFile(join(dir, '.oxlintrc.json'), '{"sentinel":true}');
    const result = await runInit({ cwd: dir, add: ['lint'], probeFailures: noFailures });
    expect(await readFile(join(dir, '.oxlintrc.json'), 'utf8')).toContain('sentinel');
    expect(result.skipped).toContain('--add lint (.oxlintrc.json configures it already)');
  });

  /** What `--add <slot>` leaves alone, given `files` in the repo, and the report's reason. */
  const TAKEN: [string, string, Record<string, string>, string][] = [
    ['the blessed tool’s config under another name', 'test', { 'vitest.config.mts': 'export default {};\n' }, '--add test (vitest.config.mts configures it already)'],
    ['another tool’s config', 'lint', { 'biome.json': '{}' }, '--add lint (biome fills it already)'],
    ['a config that names another tool', 'lint', { 'checkride.config.json': '{"checks":{"lint":"eslint"}}' }, '--add lint (eslint fills it already)'],
    ['a config that opts another tool in', 'format', { 'checkride.config.json': '{"checks":{"format":"biome-format"}}' }, '--add format (biome-format fills it already)'],
  ];

  test.each(TAKEN)('--add writes no config beside %s, and the report says why', async (_, slot, files, why) => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await Promise.all(Object.entries(files).map(([name, text]) => writeFile(join(dir, name), text)));
    const before = (await readdir(dir)).toSorted();
    const out = sink();
    const result = await runInit({ cwd: dir, add: [slot], probeFailures: noFailures, hook: false, stdout: out, dryRun: true });
    expect(result.skipped).toContain(why);
    expect(out.text()).toContain(`  not scaffolded: ${why}\n`);
    expect(result.written).not.toEqual(expect.arrayContaining([expect.stringMatching(/oxlintrc|prettierrc|vitest/)]));
    expect((await readdir(dir)).toSorted()).toEqual(before);
  });

  test('--add scaffolds a config for a slot the repo’s config switched off, which no tool fills', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await writeFile(join(dir, 'checkride.config.json'), '{"checks":{"lint":false}}');
    const result = await runInit({ cwd: dir, add: ['lint'], probeFailures: noFailures, hook: false });
    expect(result.written).toContain('.oxlintrc.json');
  });

  test('--add dead,dupes writes the one fallow.toml both read, once', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    const result = await runInit({ cwd: dir, add: ['dead', 'dupes'], probeFailures: noFailures, hook: false });
    expect(result.written.filter((file) => file === 'fallow.toml')).toHaveLength(1);
    expect(result.skipped).not.toEqual(expect.arrayContaining([expect.stringContaining('--add')]));
  });

  test('--add refuses a name that scaffolds nothing, naming what it takes, and writes nothing', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await expect(runInit({ cwd: dir, add: ['lint', 'bogus'], probeFailures: noFailures })).rejects.toThrow(
      'init: --add bogus names nothing to scaffold; --add takes types, format, lint, struct, dead, dupes, health, test, docs, spell, prose, build, publint, attw, pack, smoke, snippets, publish, bundle here',
    );
    expect(await readdir(dir)).toEqual(['package.json']);
  });

  test('init writes protect by default, the stop gate only when asked, and --no-hook skips them', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    const byDefault = await runInit({ cwd: dir, probeFailures: noFailures });
    expect(byDefault.written).toContain(CLAUDE_SETTINGS_FILE);
    expect(byDefault.written).not.toContain(GATE_SCRIPT_FILE);
    const protectOnly = JSON.parse(await readFile(join(dir, CLAUDE_SETTINGS_FILE), 'utf8')) as {
      hooks?: unknown;
      permissions: { deny: string[] };
    };
    expect(protectOnly.hooks).toBeUndefined();
    expect(protectOnly.permissions.deny).toContain('Edit(**/checkride.baseline.json)');

    await rm(join(dir, '.claude'), { recursive: true, force: true });
    const withGate = await runInit({ cwd: dir, hooks: ['gate', 'dirty', 'protect'], probeFailures: noFailures });
    expect(withGate.written).toContain(GATE_SCRIPT_FILE);
    const settings = JSON.parse(await readFile(join(dir, CLAUDE_SETTINGS_FILE), 'utf8')) as {
      hooks: { Stop: { hooks: { command: string }[] }[] };
    };
    expect(settings.hooks.Stop[0]?.hooks[0]?.command).toContain(GATE_SCRIPT_FILE);
    expect(await readFile(join(dir, GATE_SCRIPT_FILE), 'utf8')).toContain('checkride gate --harness claude');

    await rm(join(dir, '.claude'), { recursive: true, force: true });
    const noHook = await runInit({ cwd: dir, hook: false, probeFailures: noFailures });
    expect(noHook.written).not.toContain(CLAUDE_SETTINGS_FILE);
    expect(existsSync(join(dir, CLAUDE_SETTINGS_FILE))).toBe(false);
  });
});

/**
 * Claude Code reads AGENTS.md on its own only while the repo has no CLAUDE.md,
 * so the stanza reaches it only through an `@AGENTS.md` import there.
 */
describe('CLAUDE.md loads AGENTS.md (existing mode)', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'checkride-claude-md-'));
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const claude = (): Promise<string> => readFile(join(dir, 'CLAUDE.md'), 'utf8');

  test('a repo with no CLAUDE.md gets the pointer, and it imports AGENTS.md', async () => {
    const result = await runInit({ cwd: dir, probeFailures: noFailures, hook: false });
    expect(result.written).toContain('CLAUDE.md');
    expect((await claude()).split('\n')).toContain('@AGENTS.md');
  });

  test('the repo’s own CLAUDE.md keeps every byte and gains one import line, said on stdout; a second run writes nothing', async () => {
    const ours = '# CLAUDE.md\n\nUse tabs. Never touch vendor/.\n';
    await writeFile(join(dir, 'CLAUDE.md'), ours);
    const out = sink();
    const first = await runInit({ cwd: dir, probeFailures: noFailures, hook: false, stdout: out });
    expect(first.written).toContain('CLAUDE.md (added @AGENTS.md import)');
    expect(await claude()).toBe(`${ours}\n@AGENTS.md\n`);
    expect(out.text()).toContain('  CLAUDE.md: added an @AGENTS.md import, since Claude Code reads CLAUDE.md instead of AGENTS.md when both exist\n');

    const second = await runInit({ cwd: dir, probeFailures: noFailures, hook: false });
    expect(second.written.filter((f) => f.startsWith('CLAUDE.md'))).toEqual([]);
    expect(second.skipped).toContain('CLAUDE.md (left as it is)');
    expect(await claude()).toBe(`${ours}\n@AGENTS.md\n`);
  });

  test('a CLAUDE.md that already imports AGENTS.md is left as it is', async () => {
    const ours = '@AGENTS.md\n\n# Claude notes\n';
    await writeFile(join(dir, 'CLAUDE.md'), ours);
    const result = await runInit({ cwd: dir, probeFailures: noFailures, hook: false });
    expect(result.skipped).toContain('CLAUDE.md (left as it is)');
    expect(await claude()).toBe(ours);
  });

  test('the pointer an earlier checkride wrote is refreshed in place', async () => {
    await writeFile(join(dir, 'CLAUDE.md'), '# CLAUDE.md\n\nClaude Code-specific notes. See [AGENTS.md](./AGENTS.md) for the full contract.\n');
    const out = sink();
    const result = await runInit({ cwd: dir, probeFailures: noFailures, hook: false, stdout: out });
    expect(result.written).toContain('CLAUDE.md (refreshed pointer)');
    expect((await claude()).split('\n').slice(0, 3)).toEqual(['# CLAUDE.md', '', '@AGENTS.md']);
    expect(out.text()).toContain('  CLAUDE.md: the pointer an earlier checkride wrote now imports AGENTS.md');
  });

  test('a CLAUDE.md symlinked to AGENTS.md is left alone, so AGENTS.md never imports itself, dry run or not', async () => {
    await symlink('AGENTS.md', join(dir, 'CLAUDE.md'));
    await writeFile(join(dir, 'AGENTS.md'), '# AGENTS.md\n');
    const dry = await runInit({ cwd: dir, probeFailures: noFailures, hook: false, dryRun: true });
    expect(dry.written.filter((f) => f.startsWith('CLAUDE.md'))).toEqual([]);
    await runInit({ cwd: dir, probeFailures: noFailures, hook: false });
    expect(await readFile(join(dir, 'AGENTS.md'), 'utf8')).not.toContain('@AGENTS.md');
  });

  test('an AGENTS.md symlinked to CLAUDE.md gets its stanza there, and needs no import, dry run or not', async () => {
    await writeFile(join(dir, 'CLAUDE.md'), '# Ours\n');
    await symlink('CLAUDE.md', join(dir, 'AGENTS.md'));
    for (const dryRun of [true, false]) {
      // oxlint-disable-next-line no-await-in-loop -- the dry run comes first, and must leave nothing for the real one to find.
      const { written } = await runInit({ cwd: dir, probeFailures: noFailures, hook: false, dryRun });
      expect(written).toContain('AGENTS.md (refreshed stanza)');
      expect(written.filter((f) => f.startsWith('CLAUDE.md'))).toEqual([]);
    }
    expect(await claude()).toContain('checkride:begin');
    expect(await claude()).toContain('# Ours\n');
    expect(await claude()).not.toContain('@AGENTS.md');
    expect(await readlink(join(dir, 'AGENTS.md'))).toBe('CLAUDE.md');
    expect((await runInit({ cwd: dir, probeFailures: noFailures, hook: false })).written).toEqual([]);
  });

  test('a CLAUDE.md symlinked anywhere else, dangling or not, is never written through', async () => {
    const outside = await mkdtemp(join(tmpdir(), 'checkride-claude-md-outside-'));
    try {
      await writeFile(join(outside, 'shared.md'), '# Shared notes\n');
      await symlink(join(outside, 'shared.md'), join(dir, 'CLAUDE.md'));
      const result = await runInit({ cwd: dir, probeFailures: noFailures, hook: false });
      expect(result.skipped).toContain('CLAUDE.md (left as it is)');
      expect(await readFile(join(outside, 'shared.md'), 'utf8')).toBe('# Shared notes\n');

      await rm(join(dir, 'CLAUDE.md'));
      await symlink(join(outside, 'absent.md'), join(dir, 'CLAUDE.md'));
      await runAgentSetup({ cwd: dir, hook: false });
      expect(existsSync(join(outside, 'absent.md'))).toBe(false);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  test('--dry-run reports the import and writes nothing', async () => {
    await writeFile(join(dir, 'CLAUDE.md'), '# Ours\n');
    const result = await runInit({ cwd: dir, probeFailures: noFailures, hook: false, dryRun: true });
    expect(result.written).toContain('CLAUDE.md (added @AGENTS.md import)');
    expect(await claude()).toBe('# Ours\n');
  });

  test('agent-setup adds the import too and says so; a second run is a no-op', async () => {
    await writeFile(join(dir, 'CLAUDE.md'), '# Ours\n');
    const out = sink();
    const first = await runAgentSetup({ cwd: dir, hook: false, stdout: out });
    expect(first.written).toContain('CLAUDE.md (added @AGENTS.md import)');
    expect(await claude()).toBe('# Ours\n\n@AGENTS.md\n');
    expect(out.text().split('\n')[2]).toBe('  CLAUDE.md: added an @AGENTS.md import, since Claude Code reads CLAUDE.md instead of AGENTS.md when both exist');
    const second = await runAgentSetup({ cwd: dir, hook: false });
    expect(second.written).toEqual([]);
  });

  test('a refused stanza leaves CLAUDE.md as it found it', async () => {
    await runAgentSetup({ cwd: dir, hook: false });
    const agents = await readFile(join(dir, 'AGENTS.md'), 'utf8');
    await writeFile(join(dir, 'AGENTS.md'), agents.replace('### Baseline', '### Ours\n\nExtra.\n\n### Baseline'));
    await writeFile(join(dir, 'CLAUDE.md'), '# Ours\n');
    await expect(runAgentSetup({ cwd: dir, hook: false })).rejects.toThrow(/refusing to overwrite the checkride stanza/);
    expect(await claude()).toBe('# Ours\n');
  });
});

const TAGGED_README = [
  '# lib', '', 'Docs with a checked snippet:', '',
  '<!-- snippet: check -->',
  '```ts',
  'export const x: number = 1;',
  '```', '',
].join('\n');

const library = (): string =>
  JSON.stringify({ name: 'lib', exports: { '.': './dist/index.js' }, scripts: { build: 'tsc -b' } });

const hasSnippetsPointer = (result: { skipped: string[] }): boolean =>
  result.skipped.some((s) => s.includes('<!-- snippet: check -->'));

describe('publish-ready bundle (existing mode, step 9)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-bundle-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const bundleChecks = async (): Promise<Record<string, string | false>> =>
    (JSON.parse(await readFile(join(dir, 'checkride.config.json'), 'utf8')) as { checks: Record<string, string | false> }).checks;

  test('the library path scaffolds the whole bundle when a build script and tagged fences are present', async () => {
    await writeFile(join(dir, 'package.json'), library());
    await writeFile(join(dir, 'README.md'), TAGGED_README);

    const result = await runInit({ cwd: dir, probeFailures: noFailures });
    const checks = await bundleChecks();
    expect(checks['build']).toBe('build');
    expect(checks['publint']).toBe('publint');
    expect(checks['attw']).toBe('attw');
    expect(checks['pack']).toBe('pack');
    expect(checks['smoke']).toBe('smoke');
    expect(checks['snippets']).toBe('snippets-dist');
    expect(hasSnippetsPointer(result)).toBe(false);
  });

  test('snippets-dist is withheld and a pointer reported when no tagged fence exists (Q12)', async () => {
    await writeFile(join(dir, 'package.json'), library());
    await writeFile(join(dir, 'README.md'), '# lib\n\nNo tagged snippets here.\n');

    const result = await runInit({ cwd: dir, probeFailures: noFailures });
    const checks = await bundleChecks();
    expect(checks['snippets']).toBeUndefined();
    expect(checks['pack']).toBe('pack'); // the rest of the bundle still lands
    expect(hasSnippetsPointer(result)).toBe(true);
  });

  test('a library with no build script is not auto-scaffolded (the pipeline needs a build)', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'lib', exports: { '.': './dist/index.js' } }));
    await runInit({ cwd: dir, probeFailures: noFailures });
    const checks = await bundleChecks();
    expect(checks['build']).toBeUndefined();
    expect(checks['pack']).toBeUndefined();
    expect(checks['publint']).toBeUndefined();
  });

  test('a non-library (no exports/main) gets no bundle', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'app', scripts: { build: 'tsc' } }));
    await runInit({ cwd: dir, probeFailures: noFailures });
    const checks = await bundleChecks();
    expect(checks['build']).toBeUndefined();
    expect(checks['pack']).toBeUndefined();
  });

  test('--add publish scaffolds the (gated) bundle on any repo', async () => {
    // No exports → not auto-detected, but --add opts in explicitly.
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'app', scripts: { build: 'tsc' } }));
    const result = await runInit({ cwd: dir, add: ['publish'], probeFailures: noFailures });
    const checks = await bundleChecks();
    expect(checks['build']).toBe('build');
    expect(checks['pack']).toBe('pack');
    expect(checks['smoke']).toBe('smoke');
    expect(checks['snippets']).toBeUndefined(); // no tagged fence
    expect(hasSnippetsPointer(result)).toBe(true);
  });

  test('--add publish in a repo with its own config edits nothing there, and names the entries to add', async () => {
    await writeFile(join(dir, 'package.json'), library());
    const mine = JSON.stringify({ checks: { pack: 'pack' } });
    await writeFile(join(dir, 'checkride.config.json'), mine);
    const out = sink();
    await runInit({ cwd: dir, add: ['publish'], probeFailures: noFailures, hook: false, stdout: out });
    expect(await readFile(join(dir, 'checkride.config.json'), 'utf8')).toBe(mine);
    expect(out.text()).toContain(
      '  not enabled, since checkride.config.json is the repo\'s own: add "build": "build", "publint": "publint", "attw": "attw", "smoke": "smoke" to its checks\n',
    );
    expect(out.text()).not.toContain('enabled publish bundle');
  });

  test('--add naming a single publish slot enables only that slot', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'app' }));
    await runInit({ cwd: dir, add: ['pack'], probeFailures: noFailures });
    const checks = await bundleChecks();
    expect(checks['pack']).toBe('pack');
    expect(checks['publint']).toBeUndefined();
    expect(checks['build']).toBeUndefined();
  });
});

describe('runAgentSetup (existing repo, no full init)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-agent-setup-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  test.each([true, false])('refuses an instructions link to the manifest before adding a script (dry run %s)', async (dryRun) => {
    await writeFile(join(dir, 'package.json'), '{}');
    await symlink('package.json', join(dir, 'AGENTS.md'));
    await expect(runAgentSetup({ cwd: dir, dryRun })).rejects.toThrow('the same file as AGENTS.md');
    await expect(runInit({ cwd: dir, dryRun, probeFailures: noFailures })).rejects.toThrow('the same file as AGENTS.md');
    expect(await readFile(join(dir, 'package.json'), 'utf8')).toBe('{}');
    expect((await readdir(dir)).toSorted()).toEqual(['AGENTS.md', 'package.json']);
  });

  test('two Cursor skills cannot share a destination, even before their files exist', async () => {
    const skills = join(dir, '.cursor/skills');
    await mkdir(join(skills, 'checkride-check'), { recursive: true });
    await symlink('checkride-check', join(skills, 'checkride-qa'));
    await expect(runAgentSetup({ cwd: dir })).rejects.toThrow('the same file as .cursor/skills/checkride-check/SKILL.md');
    expect(await readdir(join(skills, 'checkride-check'))).toEqual([]);
    expect(await readdir(dir)).toEqual(['.cursor']);
  });

  test('a linked skills directory stops setup before the first change to the repo', async () => {
    await writeFile(join(dir, 'package.json'), '{}');
    await mkdir(join(dir, '.cursor'));
    await symlink('elsewhere', join(dir, '.cursor/skills'));
    await expect(runAgentSetup({ cwd: dir, harnesses: ['cursor'] })).rejects.toThrow(/symlink/);
    expect(await readFile(join(dir, 'package.json'), 'utf8')).toBe('{}');
    expect(existsSync(join(dir, 'AGENTS.md'))).toBe(false);
  });

  test('skills are written through a link to a directory the repo keeps elsewhere, and the link stays', async () => {
    await mkdir(join(dir, '.claude/skills'), { recursive: true });
    await mkdir(join(dir, '.cursor'));
    await symlink('../.claude/skills', join(dir, '.cursor/skills'));
    await runAgentSetup({ cwd: dir, harnesses: ['cursor'] });
    expect(await readdir(join(dir, '.claude/skills'))).toEqual(['checkride-check', 'checkride-qa']);
    expect(await readlink(join(dir, '.cursor/skills'))).toBe('../.claude/skills');
  });

  test('refreshing the stanza leaves other hard links to the original file intact', async () => {
    await writeFile(join(dir, 'original'), '# Project\n');
    await link(join(dir, 'original'), join(dir, 'AGENTS.md'));
    await runAgentSetup({ cwd: dir });
    expect(await readFile(join(dir, 'AGENTS.md'), 'utf8')).toContain('checkride:begin');
    expect(await readFile(join(dir, 'original'), 'utf8')).toBe('# Project\n');
  });

  test('announces the detected package manager under the headline', async () => {
    // The `packageManager` field path this time, so both detection branches are covered.
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy', packageManager: 'yarn@4.9.1' }));
    const out = sink();
    await runAgentSetup({ cwd: dir, stdout: out });
    const lines = out.text().split('\n');
    expect(lines[0]).toMatch(/^checkride agent-setup: wrote \d+ file\(s\)\.$/);
    expect(lines[1]).toBe('  package manager: yarn (detected)');
  });

  test('writes the check alias, AGENTS stanza, and protect rules — no stop gate; second run is a no-op', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await writeFile(join(dir, 'tsconfig.json'), '{}');

    const first = await runAgentSetup({ cwd: dir });
    expect(first.written).toContain('AGENTS.md');
    expect(first.written).toContain(CLAUDE_SETTINGS_FILE);
    expect(first.written).not.toContain(GATE_SCRIPT_FILE);
    expect(first.written).toContain('package.json (added check script)');
    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts['check']).toBe('checkride');
    const agents = await readFile(join(dir, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('<!-- checkride:begin hash=');
    expect(agents).toContain('`pnpm exec checkride triage` runs this procedure in full');

    const second = await runAgentSetup({ cwd: dir });
    expect(second.written).toEqual([]);
    expect(second.skipped).toContain('AGENTS.md (stanza unchanged)');
    expect(second.skipped).toContain(`${CLAUDE_SETTINGS_FILE} (unchanged)`);
    expect(existsSync(join(dir, GATE_SCRIPT_FILE))).toBe(false);
  });

  /** The default decides what a repo starts with; a repo that opted in keeps its gate current. */
  test('a bare re-run refreshes a gate the repo opted into', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await runAgentSetup({ cwd: dir, hooks: ['gate', 'dirty', 'protect'] });
    await writeFile(join(dir, GATE_SCRIPT_FILE), '# stale\n');

    const refresh = await runAgentSetup({ cwd: dir });
    expect(refresh.written).toContain(GATE_SCRIPT_FILE);
    expect(await readFile(join(dir, GATE_SCRIPT_FILE), 'utf8')).toContain('checkride gate --harness claude --if-dirty');
  });

  test('stanza reports the configured gate, not detection: opted-in slots and custom checks appear', async () => {
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'legacy', scripts: { build: 'tsc --build' } }),
    );
    await writeFile(join(dir, 'tsconfig.json'), '{}');
    await writeFile(join(dir, 'biome.json'), '{}');
    await writeFile(
      join(dir, 'checkride.config.json'),
      JSON.stringify({
        checks: {
          format: 'biome-format',
          build: 'build',
          'typecheck-tests': { command: 'pnpm', args: ['exec', 'tsc', '-p', 'tsconfig.test.json'] },
        },
      }),
    );

    await runAgentSetup({ cwd: dir });
    const agents = await readFile(join(dir, 'AGENTS.md'), 'utf8');
    const activeLine = agents.split('\n').find((line) => line.startsWith('Active checks in this repo:'));
    // `format` and `build` are opt-in slots the config opts in; `typecheck-tests`
    // is a non-catalogue custom check. inventory() sees none of the three.
    expect(activeLine).toContain('format');
    expect(activeLine).toContain('build');
    expect(activeLine).toContain('typecheck-tests');
    // Detection still contributes: tsconfig.json → types runs and is reported.
    expect(activeLine).toContain('types');
    // An opt-in slot the config does NOT name stays out of the reported gate.
    expect(activeLine).not.toContain('mutation');
  });

  test('threads the configured prose exemplars into the written stanza', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await writeFile(
      join(dir, 'checkride.config.json'),
      JSON.stringify({ checks: { prose: { use: 'vale', exemplars: 'docs/voice' } } }),
    );

    await runAgentSetup({ cwd: dir, hook: false });
    const agents = await readFile(join(dir, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('### Prose voice');
    expect(agents).toContain('`docs/voice`');

    // Idempotent like every stanza write: same config, same stanza, no rewrite.
    const second = await runAgentSetup({ cwd: dir, hook: false });
    expect(second.skipped).toContain('AGENTS.md (stanza unchanged)');
  });

  test('refuses to overwrite a customized stanza, and writes nothing at all', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await runAgentSetup({ cwd: dir, hook: false });

    const custom = (await readFile(join(dir, 'AGENTS.md'), 'utf8')).replace(
      '### Baseline',
      '### This repo\n\n`spell` skips vendored files; see docs/spelling.md.\n\n### Baseline',
    );
    await writeFile(join(dir, 'AGENTS.md'), custom);

    await expect(runAgentSetup({ cwd: dir })).rejects.toThrow(/refusing to overwrite the checkride stanza/);
    // The refusal is a full stop, not a skip: the hooks it would also have
    // written stay unwritten, so the repo is exactly as the run found it.
    expect(await readFile(join(dir, 'AGENTS.md'), 'utf8')).toBe(custom);
    expect(existsSync(join(dir, CLAUDE_SETTINGS_FILE))).toBe(false);
  });

  test('--force overwrites a customized stanza', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await runAgentSetup({ cwd: dir, hook: false });
    const original = await readFile(join(dir, 'AGENTS.md'), 'utf8');
    await writeFile(join(dir, 'AGENTS.md'), original.replace('### Baseline', '### Mine\n\nkeep me\n\n### Baseline'));

    const result = await runAgentSetup({ cwd: dir, hook: false, force: true });
    expect(result.written).toContain('AGENTS.md (refreshed stanza)');
    expect(await readFile(join(dir, 'AGENTS.md'), 'utf8')).toBe(original);
  });

  test('a dry run refuses too, so the plan matches what the real run would do', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await runAgentSetup({ cwd: dir, hook: false });
    const custom = (await readFile(join(dir, 'AGENTS.md'), 'utf8')).replace('### Baseline', '### Mine\n\nx\n\n### Baseline');
    await writeFile(join(dir, 'AGENTS.md'), custom);

    await expect(runAgentSetup({ cwd: dir, dryRun: true })).rejects.toThrow(/--force/);
  });

  test('the refusal survives a round trip through disk: a stamped stanza re-reads as pristine', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    await writeFile(join(dir, 'AGENTS.md'), '# AGENTS.md\n\nhouse rules\n');
    await runAgentSetup({ cwd: dir, hook: false });
    // Untouched between runs: the second run refreshes rather than refusing,
    // which is the property the stamp exists to preserve.
    const second = await runAgentSetup({ cwd: dir, hook: false });
    expect(second.skipped).toContain('AGENTS.md (stanza unchanged)');
    expect(await readFile(join(dir, 'AGENTS.md'), 'utf8')).toContain('house rules');
  });

  test('--no-hook writes the stanza but not the Stop hook', async () => {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'legacy' }));
    const result = await runAgentSetup({ cwd: dir, hook: false });
    expect(result.written).toContain('AGENTS.md');
    expect(existsSync(join(dir, CLAUDE_SETTINGS_FILE))).toBe(false);
    expect(existsSync(join(dir, GATE_SCRIPT_FILE))).toBe(false);
  });
});

/**
 * A local target's directory, or an included file's, holds a config and is no
 * repo of its own. The CLI hands `init` and `agent-setup` the claim of the
 * config above, and they read and run the checks a run typed there does.
 */
describe('in a directory a config above claims', () => {
  let repo: string;
  // Real, as git names a work tree's top level (macOS's /var is /private/var).
  beforeEach(async () => { repo = realpathSync(await mkdtemp(join(tmpdir(), 'checkride-claimed-'))); });
  afterEach(async () => { await rm(repo, { recursive: true, force: true }); });

  /** Write `files` under the repo, each a JSON value, or text as it is, at a path relative to it. */
  async function lay(files: Record<string, unknown>): Promise<void> {
    for (const [path, value] of Object.entries(files)) {
      await mkdir(dirname(join(repo, path)), { recursive: true });
      await writeFile(join(repo, path), typeof value === 'string' ? value : JSON.stringify(value));
    }
  }

  /** The directory `at` and the claim on it, as the CLI hands them over. */
  const claimed = (at: string): { cwd: string; claim: ReturnType<typeof claimingConfig> } => ({ cwd: join(repo, at), claim: claimingConfig(join(repo, at), repo) });

  /** The targets `init` in the directory `at` names as found and not declared, as its report lists them. */
  async function undeclared(at: string): Promise<string | undefined> {
    const out = sink();
    await runInit({ ...claimed(at), hook: false, probeFailures: noFailures, stdout: out });
    return /not declared, since a local target's checkride\.config\.json can't hold targets: ([^;]*);/.exec(out.text())?.[1];
  }

  /** A ts local target with a target of another pack below it, and a bash one whose scripts sit a level down. */
  const shop = {
    'checkride.config.json': { targets: { web: { root: 'web', local: true }, tools: { lang: 'go', root: 'web/tools' }, scripts: { root: 'scripts', local: true } } },
    'web/checkride.config.json': { lang: 'ts', checks: { lint: 'biome' } },
    'web/package.json': { name: 'web' },
    'web/tools/go.mod': 'module example.com/tools\n',
    'scripts/checkride.config.json': { lang: 'bash', include: ['lib/*.sh'], checks: { lint: 'shellcheck' } },
    'scripts/lib/deploy.sh': '#!/bin/sh\n',
  };

  test('a local target inherits the repo preflight on setup and refresh', async () => {
    const config = 'checkride.config.json';
    await lay({ ...shop, [config]: { ...shop[config], gate: { preflight: 'scripts/preflight.sh' } } });
    const web = claimed('web');
    await runAgentSetup({ ...web, hooks: ['gate'] });
    const script = join(web.cwd, GATE_SCRIPT_FILE);
    expect(await readFile(script, 'utf8')).toContain("sh 'scripts/preflight.sh'");
    await lay({ [config]: { ...shop[config], gate: { preflight: 'preflight.sh' } } });
    await runAgentSetup(web);
    expect(await readFile(script, 'utf8')).toContain("sh './preflight.sh'");
  });

  test('init probes the checks a run there covers, from the root and under its config, and captures those targets alone', async () => {
    await lay(shop);
    const probed: { checks: string[]; cwd: string; targets: string[] }[] = [];
    const captured: unknown[] = [];
    const result = await runInit({
      ...claimed('web'),
      hook: false,
      baseline: true,
      probeFailures: (checks, cwd, config) => {
        probed.push({ checks, cwd, targets: Object.keys(config.targets ?? {}) });
        return Promise.resolve([{ slot: 'web:lint', kind: 'findings', cause: '2 finding(s)' }]);
      },
      captureBaseline: (cwd, only) => { captured.push({ cwd, only }); return Promise.resolve(); },
    });
    expect(probed).toEqual([{ checks: expect.arrayContaining(['web:lint', 'tools:types']) as string[], cwd: repo, targets: ['web', 'tools', 'scripts'] }]);
    expect(probed[0]?.checks.filter((name) => !/^(?:web|tools):/.test(name))).toEqual([]);
    expect(result.grandfathered).toEqual(['web:lint']);
    expect(captured).toEqual([{ cwd: repo, only: ['web', 'tools'] }]);
  });

  test('init adopts the checks a run there runs, and none of the repo-wide ones', async () => {
    await lay(shop);
    const out = sink();
    await runInit({ ...claimed('scripts'), hook: false, probeFailures: noFailures, stdout: out });
    expect(out.text()).toMatch(/^checkride init: adopted 1 slot\(s\); /);
    expect(await readFile(join(repo, 'scripts', 'AGENTS.md'), 'utf8')).toContain('\nActive checks in this repo: scripts:lint.\n');
  });

  test('a target with no tool yet has a stanza that says no check is active', async () => {
    await lay({ ...shop, 'scripts/checkride.config.json': { lang: 'bash' } });
    await runInit({ ...claimed('scripts'), hook: false, probeFailures: noFailures });
    expect(await readFile(join(repo, 'scripts', 'AGENTS.md'), 'utf8')).toContain('\nActive checks in this repo: none.\n');
  });

  test('the stanza, the check script and the hooks run checkride as the repo does', async () => {
    const pinned = '[tools]\n"npm:checkride" = "0.28.0"\n';
    await lay({ ...shop, 'mise.toml': pinned });
    const written = async (at: string): Promise<{ stanza: string | undefined; gate: string | undefined; check: unknown }> => {
      await runInit({ ...claimed(at), hooks: ['gate'], harnesses: ['claude'], probeFailures: noFailures });
      const read = (file: string): Promise<string> => readFile(join(repo, at, file), 'utf8');
      const pkg = existsSync(join(repo, at, 'package.json')) ? (JSON.parse(await read('package.json')) as { scripts?: Record<string, string> }) : {};
      return {
        stanza: /^`(.*)` is the single source of truth/m.exec(await read('AGENTS.md'))?.[1],
        gate: /^body=\$\((.*)\)$/m.exec(await read(GATE_SCRIPT_FILE))?.[1],
        check: pkg.scripts?.['check'],
      };
    };
    // Pinned in the root's mise.toml alone: no script, which would name a command nothing installs.
    const mise = { stanza: 'mise exec -- checkride', gate: 'mise exec -- checkride gate --harness claude', check: undefined };
    expect(await written('web')).toEqual(mise);
    expect(await written('scripts')).toEqual(mise);

    // An npm repo, which only the root's lockfile says it is.
    await rm(join(repo, 'mise.toml'));
    await lay({ 'package.json': { name: 'shop', scripts: { check: 'checkride' } }, 'package-lock.json': {} });
    const npm = { stanza: 'npm run check', gate: 'npx --no-install checkride gate --harness claude' };
    expect(await written('web')).toEqual({ ...npm, check: 'checkride' });
    expect(await written('scripts')).toEqual({ ...npm, check: undefined });
  });

  test('init names only the targets the repo could still declare: none it holds, and none of the pack around them', async () => {
    await lay({ ...shop, 'web/svc/pyproject.toml': '', 'scripts/rel/Cargo.toml': '[package]\nname = "rel"\n' });
    // `tools` is declared already.
    expect(await undeclared('web')).toBe('svc (python at svc)');
    // A bash target at `lib` would nest in the one that lists its files.
    expect(await undeclared('scripts')).toBe('rel (rust at rel)');
  });

  test('--add leaves a slot another tool of the target fills', async () => {
    await lay(shop);
    const result = await runInit({ ...claimed('web'), hook: false, add: ['lint', 'spell'], probeFailures: noFailures });
    expect(result.skipped).toContain('--add lint (biome fills it already)');
    expect(existsSync(join(repo, 'web', '.oxlintrc.json'))).toBe(false);
    expect(existsSync(join(repo, 'web', 'cspell.json'))).toBe(true);
  });

  test('it is an existing project whatever its files, so nothing is scaffolded over it', async () => {
    await lay({ ...shop, 'scripts/checkride.config.json': { lang: 'bash', include: ['*.zsh'], checks: { lint: 'shellcheck' } } });
    await rm(join(repo, 'scripts', 'lib'), { recursive: true });
    await writeFile(join(repo, 'scripts', 'release.zsh'), 'echo hi\n');
    const result = await runInit({ ...claimed('scripts'), hook: false, probeFailures: noFailures });
    expect(result.mode).toBe('existing');
    await expect(runInit({ ...claimed('scripts'), lang: 'go' })).rejects.toThrow(
      'init: --lang go scaffolds a new project, and this directory has a checkride.config.json; run it in an empty directory',
    );
  });

  test('agent-setup lists the checks a run there runs, in a directory below the target’s root too', async () => {
    await lay({ ...shop, 'web/src/a.js': '' });
    await runAgentSetup({ ...claimed('web/src'), hook: false });
    expect(await readFile(join(repo, 'web', 'src', 'AGENTS.md'), 'utf8')).toContain('\nActive checks in this repo: web:lint.\n');
  });

  test('a local target with no claim on it, as outside git, still takes no targets, and is offered none of its own pack', async () => {
    await lay({ 'checkride.config.json': { lang: 'bash' }, 'package.json': { name: 'legacy' }, 'lib/deploy.sh': '#!/bin/sh\n', 'svc/go.mod': 'module example.com/svc\n' });
    const out = sink();
    await runInit({ cwd: repo, hook: false, probeFailures: noFailures, stdout: out });
    expect(out.text()).toContain('can\'t hold targets: svc (go at svc); add any');
    expect(JSON.parse(await readFile(join(repo, 'checkride.config.json'), 'utf8'))).toEqual({ lang: 'bash' });
  });
});

describe('new-project generation for another language (--lang)', () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'checkride-new-lang-')); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const version = async (): Promise<string> => (JSON.parse(await readFile(join(repoRoot, 'package.json'), 'utf8')) as { version: string }).version;

  test.each([
    ['go', 'module', ['go.mod', 'cmd/demo/main.go', 'internal/greet/greet.go', 'internal/greet/greet_test.go', '.golangci.yml']],
    ['go', 'workspace', ['go.work', 'core/go.mod', 'core/greet/greet.go', 'core/greet/greet_test.go', 'cli/go.mod', 'cli/main.go', '.golangci.yml']],
    ['rust', 'crate', ['Cargo.toml', 'src/lib.rs', 'src/main.rs', 'rust-toolchain.toml', 'rustfmt.toml', '.config/nextest.toml']],
    ['rust', 'workspace', ['Cargo.toml', 'crates/core/Cargo.toml', 'crates/core/src/lib.rs', 'crates/cli/Cargo.toml', 'crates/cli/src/main.rs', 'rust-toolchain.toml']],
  ] as const)('writes the %s %s shape with no package.json', async (lang, shape, files) => {
    const result = await runInit({ cwd: dir, lang, shape, name: 'demo' });
    expect(result).toMatchObject({ mode: 'new', shape, exitCode: 0 });
    for (const f of [...files, 'mise.toml', 'checkride.config.json', 'sgconfig.yml', '.rumdl.toml', '_typos.toml', '.gitignore', 'AGENTS.md', 'CLAUDE.md', 'README.md', 'LICENSE']) {
      expect(existsSync(join(dir, f)), f).toBe(true);
    }
    expect(existsSync(join(dir, 'package.json'))).toBe(false);
  });

  test('a go config names every default slot of the go and repo packs, with requirePins, in one root target', async () => {
    await runInit({ cwd: dir, lang: 'go', name: 'demo' });
    const config = JSON.parse(await readFile(join(dir, 'checkride.config.json'), 'utf8')) as Record<string, unknown>;
    expect(config).toEqual({
      $schema: configSchemaUrl(await version()),
      requirePins: true,
      targets: { app: { lang: 'go', root: '.', checks: { types: 'go-build', lint: 'golangci-lint', dead: 'deadcode', test: 'go-test' } } },
      checks: { struct: 'ast-grep', docs: 'rumdl', links: 'links', spell: 'typos' },
    });
  });

  test("a rust config names snippets too, which opts the doctests in, since nextest doesn't run them", async () => {
    await runInit({ cwd: dir, lang: 'rust', name: 'demo' });
    const config = JSON.parse(await readFile(join(dir, 'checkride.config.json'), 'utf8')) as { targets: { app: { checks: Record<string, string> } } };
    expect(config.targets.app.checks).toEqual({ types: 'cargo-check', lint: 'clippy', dead: 'cargo-machete', test: 'nextest', snippets: 'cargo-doctest' });
  });

  /** A machine a release carries a binary for, and three it carries none for. */
  const GLIBC_LINUX = { platform: 'linux', arch: 'x64', glibc: true };
  const nodePin = async (): Promise<string> => `node = "${(await readFile(join(repoRoot, 'build', 'sea', '.node-version'), 'utf8')).trim()}"`;
  const NO_BINARY = [
    [{ platform: 'linux', arch: 'x64', glibc: false }, 'linux-x64 (musl)'],
    [{ platform: 'win32', arch: 'x64', glibc: false }, 'win32-x64'],
    [{ platform: 'linux', arch: 'riscv64', glibc: true }, 'linux-riscv64'],
  ] as const;

  test('mise.toml pins this release’s checkride binary and no node, then each binary tool at its tested version (D46)', async () => {
    await runInit({ cwd: dir, lang: 'go', name: 'demo', host: GLIBC_LINUX });
    expect(await readFile(join(dir, 'mise.toml'), 'utf8')).toBe([
      '[tools]',
      `"github:robmclarty/checkride" = "${await version()}"`,
      'go = "1.27.5"',
      'golangci-lint = "2.14.0"',
      'ast-grep = "0.51.4"',
      'rumdl = "0.2.79"',
      'typos = "1.51.1"',
      '',
    ].join('\n'));
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir);
    await runInit({ cwd: dir, lang: 'rust', name: 'demo', host: { platform: 'darwin', arch: 'arm64', glibc: false } });
    const rustMise = await readFile(join(dir, 'mise.toml'), 'utf8');
    expect(rustMise.split('\n').slice(0, 2)).toEqual(['[tools]', `"github:robmclarty/checkride" = "${await version()}"`]);
    // Nothing a scaffold pins installs through Node or runs on it, and no entry sets a tool option, which mise would want trusted.
    expect(rustMise).not.toMatch(/^node =|npm:|\{/m);
    expect(rustMise).toContain('"github:bnjbvr/cargo-machete" = "0.9.2"');
    expect(rustMise).toContain('"aqua:nextest-rs/nextest/cargo-nextest" = "0.9.148"');
    // rust-toolchain.toml pins the toolchain, so mise.toml leaves it alone.
    expect(rustMise).not.toMatch(/^rust =/m);
  });

  test.each(NO_BINARY)('on %o, which no release has a binary for, mise.toml pins npm:checkride with node beside it, and init says why and prints mise trust (D80)', async (host, named) => {
    const out = sink();
    await runInit({ cwd: dir, lang: 'go', name: 'demo', host, stdout: out });
    expect((await readFile(join(dir, 'mise.toml'), 'utf8')).split('\n').slice(0, 4)).toEqual([
      '[tools]',
      await nodePin(),
      `"npm:checkride" = { version = "${await version()}", allow_low_downloads = true }`,
      'go = "1.27.5"',
    ]);
    expect(out.text()).toContain(
      `  no standalone binary ships for ${named}, so mise.toml pins checkride from npm, with node beside it.\n  next, with the network:\n    mise trust\n    mise install\n    go get -tool`,
    );
  });

  test.each(['0.25.0', '1.0.0', '1.4.2'])('mise.toml pins the exact product version at %s, on either side of 1.0.0, since it has no lockfile (Q1)', async (pinned) => {
    product.version = pinned;
    await runInit({ cwd: dir, lang: 'go', name: 'demo', host: GLIBC_LINUX });
    expect((await readFile(join(dir, 'mise.toml'), 'utf8')).split('\n')[1]).toBe(`"github:robmclarty/checkride" = "${pinned}"`);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir);
    await runInit({ cwd: dir, lang: 'go', name: 'demo', host: NO_BINARY[0][0] });
    expect((await readFile(join(dir, 'mise.toml'), 'utf8')).split('\n')[2]).toBe(`"npm:checkride" = { version = "${pinned}", allow_low_downloads = true }`);
  });

  test('without a host given, the scaffold is for this machine', async () => {
    await runInit({ cwd: dir, lang: 'go', name: 'demo' });
    const pin = hasBinary(currentHost()) ? `"github:robmclarty/checkride" = "${await version()}"` : await nodePin();
    expect((await readFile(join(dir, 'mise.toml'), 'utf8')).split('\n')[1]).toBe(pin);
  });

  test('ships the dialect rules, verbatim from the templates', async () => {
    await runInit({ cwd: dir, lang: 'go', name: 'demo' });
    const goRules = ['go-no-dot-import.yml', 'go-no-import-alias.yml', 'go-no-init-func.yml'];
    expect((await readdir(join(dir, 'rules', 'go'))).toSorted()).toEqual(goRules);
    for (const rule of goRules) {
      expect(await readFile(join(dir, 'rules', 'go', rule), 'utf8')).toBe(await readFile(join(repoRoot, 'templates', 'go', 'shared', 'rules', 'go', rule), 'utf8'));
    }
  });

  test('names the module --module gives, and example.com/<name> without it', async () => {
    await runInit({ cwd: dir, lang: 'go', name: 'demo', module: 'github.com/acme/demo' });
    expect(await readFile(join(dir, 'go.mod'), 'utf8')).toBe('module github.com/acme/demo\n\ngo 1.24\n');
    expect(await readFile(join(dir, 'cmd', 'demo', 'main.go'), 'utf8')).toContain('"github.com/acme/demo/internal/greet"');
  });

  test('no template is named go.mod, since GitHub scans each file of that name and fails over a placeholder', async () => {
    const names = (await readdir(join(repoRoot, 'templates'), { recursive: true })).map((file) => basename(file));
    expect(names).toEqual(expect.arrayContaining(['module.go.mod', 'core.go.mod', 'cli.go.mod']));
    expect(names).not.toContain('go.mod');
  });

  test("runs the gate through mise's checkride, and prints the setup that needs the network", async () => {
    const out = sink();
    await runInit({ cwd: dir, lang: 'go', shape: 'workspace', name: 'demo', stdout: out, host: GLIBC_LINUX });
    expect(await readFile(join(dir, 'AGENTS.md'), 'utf8')).toContain('`mise exec -- checkride` is the single source of truth for "done"');
    expect(out.text()).toContain('go get -C core -tool golang.org/x/tools/cmd/deadcode@v0.52.0');
    // No `mise trust` first: the scaffold's mise.toml sets no tool option, so mise reads it untrusted.
    expect(out.text()).toContain('  next, with the network:\n    mise install\n');
    expect(out.text()).not.toContain('mise trust');
    expect(out.text()).not.toContain('no standalone binary');
  });

  test.each([
    [{ lang: 'go', shape: 'crate' }, "--lang go takes --shape module | workspace, not 'crate'"],
    [{ lang: 'rust', shape: 'module' }, "--lang rust takes --shape crate | workspace, not 'module'"],
    [{ lang: 'ts', shape: 'workspace' }, "--lang ts takes --shape flat | monorepo | hybrid, not 'workspace'"],
  ] as const)('rejects a shape its language does not take: %o', async (options, message) => {
    await expect(runInit({ cwd: dir, name: 'demo', ...options })).rejects.toThrow(message);
    expect(await readdir(dir)).toEqual([]);
  });

  test('refuses --lang go where a package.json puts init in existing mode', async () => {
    await writeFile(join(dir, 'package.json'), '{}');
    await expect(runInit({ cwd: dir, lang: 'go' })).rejects.toThrow('--lang go scaffolds a new project, and this directory has a package.json');
  });

  test('refuses --lang go where a go.mod puts init in existing mode, --force or not', async () => {
    await writeFile(join(dir, 'go.mod'), 'module mine\n');
    await expect(runInit({ cwd: dir, lang: 'go', name: 'demo', force: true })).rejects.toThrow('--lang go scaffolds a new project, and this directory has a go.mod');
    expect(await readFile(join(dir, 'go.mod'), 'utf8')).toBe('module mine\n');
  });

  test('refuses to overwrite a file it would write, unless --force', async () => {
    await writeFile(join(dir, '.golangci.yml'), 'version: "2"\n');
    await expect(runInit({ cwd: dir, lang: 'go', name: 'demo' })).rejects.toThrow('refusing to overwrite 1 existing file(s)');
    expect(await readFile(join(dir, '.golangci.yml'), 'utf8')).toBe('version: "2"\n');
    await runInit({ cwd: dir, lang: 'go', name: 'demo', force: true });
    expect(await readFile(join(dir, '.golangci.yml'), 'utf8')).not.toBe('version: "2"\n');
  });

  test('--dry-run plans every file and writes none', async () => {
    const result = await runInit({ cwd: dir, lang: 'rust', name: 'demo', dryRun: true, hook: false });
    expect(result.written).toContain('Cargo.toml');
    expect(await readdir(dir)).toEqual([]);
  });

  test.each([
    ['go', 'My App'],
    ['go', '-app'],
    ['rust', 'My App'],
    ['rust', 'MyApp'],
    ['rust', '2048-game'],
    ['go', 'vendor'],
    ['go', 'Aux.v2'],
    ['go', 'demo~1'],
    ['rust', 'fn'],
    ['rust', 'test'],
    ['rust', 'build'],
  ] as const)('refuses to name a %s project %j, which its tools would, and writes nothing', async (lang, name) => {
    await expect(runInit({ cwd: dir, lang, name })).rejects.toThrow(`init: '${name}' can't name a ${lang} project; give it a name with --name, such as --name my-app`);
    expect(await readdir(dir)).toEqual([]);
  });

  test.each([
    ['go', 'module', 'vendored'],
    ['go', 'module', 'aux-pump'],
    ['go', 'module', 'demo~x1'],
    ['rust', 'crate', 'builder'],
    ['rust', 'crate', 'fn-table'],
    // Its crates are `test-core` and `test-cli`, so nothing is named for the keyword or the built-in alone.
    ['rust', 'workspace', 'test'],
  ] as const)('takes a %s %s named %s, which only looks like one its tools refuse', async (lang, shape, name) => {
    const { written } = await runInit({ cwd: dir, lang, shape, name, dryRun: true, hook: false });
    expect(written).toContain('checkride.config.json');
  });

  test.each(['go', 'rust'] as const)('a second init adopts the %s scaffold as it stands, and writes nothing', async (lang) => {
    await runInit({ cwd: dir, lang, name: 'demo' });
    const second = await runInit({ cwd: dir, probeFailures: noFailures });
    expect(second.mode).toBe('existing');
    expect(second.written).toEqual([]);
  });

  test('the written config resolves: a go target whose checks run under its pack', async () => {
    await runInit({ cwd: dir, lang: 'go', name: 'demo', hook: false });
    const config = loadConfig(dir);
    const names = resolveChecks({ slots: SLOTS, adapters: ADAPTERS, config, cwd: dir }).filter((r) => r.adapter !== null && r.skip === null).map((r) => [r.target ?? '', r.slot, r.adapter?.name]);
    expect(names).toEqual(expect.arrayContaining([['app', 'types', 'go-build'], ['app', 'dead', 'deadcode'], ['', 'docs', 'rumdl'], ['', 'spell', 'typos']]));
  });
});


/** A failing outcome, exit 1 with nothing printed, over `over`. */
function failed(over: Partial<Probed['outcome']> = {}): Probed['outcome'] {
  return { ok: false, exit_code: 1, stdout: '', stderr: '', ...over };
}

/**
 * The probe classes each failing check by what stopped it: anything that
 * means it can't run until the repo is set up stays on; findings, or any other
 * failure, are disabled or grandfathered. Each names its cause as the run would.
 */
describe('classifyProbe', () => {
  const cases: { label: string; probed: Probed; expected: Omit<ProbeFailure, 'slot'> }[] = [
    {
      label: "a launcher's refusal is setup, named by its first line",
      probed: { outcome: failed({ refusal: 'the `lint` slot needs `oxlint`, which is not installed in this project' }), keyed: true, keys: null, reason: undefined },
      expected: { kind: 'setup', cause: 'the `lint` slot needs `oxlint`, which is not installed in this project' },
    },
    {
      label: 'output naming a missing piece of setup is setup, named by the hint',
      probed: { outcome: failed({ stdout: '[ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL] Command "oxlint" not found\n' }), keyed: true, keys: null, reason: undefined },
      expected: { kind: 'setup', cause: "`oxlint` isn't in node_modules/.bin, and checks never install a tool: run `pnpm install` first" },
    },
    {
      label: 'a run that timed out is setup: it reached no verdict',
      probed: { outcome: failed({ exit_code: -1, stderr: 'partial output\ntimed out after 600s\n' }), keyed: false, keys: null, reason: undefined },
      expected: { kind: 'setup', cause: 'timed out after 600s' },
    },
    {
      label: "keyed output its parser can't read is setup, named by its first stderr line",
      probed: { outcome: failed({ stdout: 'not json', stderr: 'level=error msg="can\'t load config"\nmore\n' }), keyed: true, keys: null, reason: undefined },
      expected: { kind: 'setup', cause: 'level=error msg="can\'t load config"' },
    },
    {
      label: 'keyed output its parser says stopped short is setup, marked stopped and named by why rather than by its exit',
      probed: {
        outcome: failed({ exit_code: 2, stdout: "src/a.ts(1,34): error TS1005: ',' expected.\n" }),
        keyed: true,
        keys: null,
        reason: undefined,
        stopped: "tsc stopped short at `src/a.ts(1,34): error TS1005: ',' expected.`",
      },
      expected: { kind: 'setup', cause: "tsc stopped short at `src/a.ts(1,34): error TS1005: ',' expected.`", stopped: true },
    },
    {
      label: 'findings its parser keyed are findings, each one counted',
      probed: { outcome: failed(), keyed: true, keys: new Map([['a', 1], ['b', 2], ['c', 1]]), reason: undefined },
      expected: { kind: 'findings', cause: '4 finding(s)' },
    },
    {
      label: "a type checker's failure nothing keys, as go build's, failed, named by its exit",
      probed: { outcome: failed({ exit_code: 1, stdout: '{"ImportPath":"x","Action":"build-output","Output":"a.go:1:1: undefined: y\\n"}' }), keyed: false, keys: null, reason: undefined },
      expected: { kind: 'failed', cause: 'exited 1' },
    },
    {
      label: 'a check its summary gives a reason for failed, named by the reason',
      probed: { outcome: failed({ exit_code: 0, stdout: 'main.go\n' }), keyed: false, keys: null, reason: 'gofmt exited 0 but reported findings on stdout' },
      expected: { kind: 'failed', cause: 'gofmt exited 0 but reported findings on stdout' },
    },
  ];
  for (const c of cases) {
    test(c.label, () => {
      expect(classifyProbe('lint', c.probed)).toEqual({ slot: 'lint', ...c.expected });
    });
  }
});
