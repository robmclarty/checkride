/**
 * Guards on the catalogues the docs publish: the slots, and the rules and test
 * layout a new project is scaffolded with.
 *
 * Four places outside `src/` enumerate the slots: the tools guide's slot table
 * and its opt-in sentence, the cheat sheet's pipeline table, and the config
 * schema's `checks` description (which an editor renders as autocompletion
 * help). None is read by any tool the pipeline runs, so all four drift
 * silently — and all four had: adding `prose` was the fifth slot to land since
 * the opt-in sentence, then in the README, was last updated, and it was still missing
 * `dupes`, `health`, and the whole publish-ready bundle.
 *
 * Currency is asserted in the direction that matches each surface. A *table*
 * may curate — say less about a slot than the registry knows — but may not
 * lag, so every slot must have a row. A *sentence that enumerates* is wrong in
 * both directions: a missing name understates the catalogue and a stale one
 * names a slot that no longer exists, so those are exact-set assertions.
 *
 * The rule pack is enumerated the same way. `init` copies every file in
 * `templates/ts/shared/rules/` into a new project, and `docs/deep-modules.md`
 * names each by its `rules/` path, so that list is exact too. Both guides draw
 * the `test/` tree, held to the folders `test-dir-layout.yml` allows.
 *
 * The packs are the third catalogue. `docs/packs.md` gives each pack a section
 * whose adapter table lists the pack's rows, in its order, plus tables of pin
 * chains, pin sources and the variables each pack's checks spawn with;
 * `docs/targets.md` lists the target packs, the markers that pick an implicit
 * pack, and the slots that run once for the whole repo. Each is held to
 * `PACKS` and `SLOTS` exactly, since a row that lags misdocuments a tool and a
 * stale one names a tool no run spawns. The tools guide's slot table carries
 * each slot's scope, held to `SLOTS` the same way.
 *
 * The README's reference sections moved to pages under `docs/`, and a link to
 * a README heading that moved is dead in a way the `links` check can't see:
 * it drops the `#fragment` before it tests a link, and stays that way, since
 * checking fragments would turn green consumer repos red. So every link to
 * `README.md#…` from `docs/`, `examples/` and the fixtures, relative or by its
 * GitHub URL, must name a heading the README has.
 *
 * Sibling guards: `./conventions.test.ts` (AGENTS.md's claims about the tree),
 * `./dogfood-config.test.ts` (this repo's config still matches the registry),
 * `./site.test.ts` (the same currency rule for `site/*.html`).
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, test } from 'vitest';
import { parse } from 'yaml';

import { SLOTS } from '../../src/adapters.js';
import { runCli } from '../../src/cli.js';
import { PACKS } from '../../src/packs/index.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...parts: string[]): string => readFileSync(join(ROOT, ...parts), 'utf8');

const README = read('README.md');
const TOOLS = read('docs', 'tools.md');
const CHEATSHEET = read('docs', 'cheatsheet.md');
const SCHEMA = read('schema', 'checkride.config.schema.json');
const DEEP_MODULES = read('docs', 'deep-modules.md');
const DISTRIBUTION = read('docs', 'distribution.md');
const PACKS_MD = read('docs', 'packs.md');
const TARGETS_MD = read('docs', 'targets.md');

const packs = Object.values(PACKS);
const scopeOf = (slot: string): string | undefined => SLOTS.find((s) => s.name === slot)?.scope;

const RULES = join('templates', 'ts', 'shared', 'rules');
const shippedRules = readdirSync(join(ROOT, RULES)).filter((f) => f.endsWith('.yml'));
/** The folders `test-dir-layout.yml` sanctions under `test/`, from its `ignores`. */
const testDirs = [...read(RULES, 'test-dir-layout.yml').matchAll(/'\*\*\/test\/([\w-]+)\/\*\*'/g)].map(
  (m) => m[1] ?? '',
);

const slotNames = SLOTS.map((s) => s.name);
const optInNames = SLOTS.filter((s) => s.optIn).map((s) => s.name);

/** A markdown table row whose first cell is exactly this backticked slot name. */
const hasRow = (md: string, slot: string): boolean =>
  new RegExp(`^\\|\\s*\`${slot}\`\\s*\\|`, 'm').test(md);

/**
 * The comma-separated names inside the parentheses that follow `lead`.
 * Backticks are stripped so one reader handles the tools guide's `` `format` ``
 * style and the schema description's bare `format`.
 */
function enumeratedAfter(text: string, lead: string): string[] {
  const at = text.indexOf(lead);
  expect(at, `no "${lead}" enumeration found`).toBeGreaterThan(-1);
  const open = text.indexOf('(', at);
  const close = text.indexOf(')', open);
  expect(close, `unterminated enumeration after "${lead}"`).toBeGreaterThan(open);
  return text
    .slice(open + 1, close)
    .split(',')
    .map((s) => s.replaceAll('`', '').trim())
    .filter(Boolean);
}

/** The names a piece of markdown sets in backticks, in order. */
const backticked = (md: string): string[] => [...md.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? '');

/** The text from the `## <title>` heading up to the next `## ` heading. */
function section(md: string, title: string): string {
  const at = md.indexOf(`\n## ${title}\n`);
  expect(at, `no "## ${title}" section`).toBeGreaterThan(-1);
  const next = md.indexOf('\n## ', at + 1);
  return md.slice(at, next === -1 ? undefined : next);
}

/** A markdown table row's cells, trimmed. No table these tests read puts a `|` in a cell. */
const cells = (line: string): string[] =>
  line
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|')
    .map((c) => c.trim());

/** The body rows of the first table whose header row opens with `header`'s cells. */
function tableRows(md: string, ...header: string[]): string[][] {
  const lines = md.split('\n');
  const at = lines.findIndex((l) => l.startsWith('|') && cells(l).slice(0, header.length).join('|') === header.join('|'));
  expect(at, `no table headed "${header.join(' | ')}"`).toBeGreaterThan(-1);
  const body = lines.slice(at + 2);
  const end = body.findIndex((l) => !l.startsWith('|'));
  return body.slice(0, end === -1 ? undefined : end).map(cells);
}

/** The backticked names inside the parentheses that follow `lead`. */
function backtickedAfter(text: string, lead: string): string[] {
  const at = text.indexOf(lead);
  expect(at, `no "${lead}" enumeration found`).toBeGreaterThan(-1);
  const open = text.indexOf('(', at);
  return backticked(text.slice(open + 1, text.indexOf(')', open)));
}

/** The folders in the tree drawn under a line that reads exactly `test/`. */
function testTree(md: string): string[] {
  const at = md.search(/^test\/$/m);
  expect(at, 'no test/ tree found').toBeGreaterThan(-1);
  const block = md.slice(at, md.indexOf('```', at));
  return [...block.matchAll(/^[├└]── ([\w-]+)\//gm)].map((m) => m[1] ?? '');
}

describe('slot tables list every catalogue slot', () => {
  for (const [label, md] of [
    ['docs/tools.md', TOOLS],
    ['docs/cheatsheet.md', CHEATSHEET],
  ] as const) {
    test(`${label} has a row per slot`, () => {
      const missing = slotNames.filter((slot) => !hasRow(md, slot));
      expect(missing, `${label} slot table is missing: ${missing.join(', ')}`).toEqual([]);
    });
  }
});

describe('opt-in enumerations match the registry exactly', () => {
  test('the tools guide names every opt-in slot, and only those', () => {
    const listed = enumeratedAfter(TOOLS, '**Opt-in slots**');
    expect(listed.toSorted()).toEqual(optInNames.toSorted());
  });

  test("the schema's checks description enumerates the full catalogue", () => {
    const listed = enumeratedAfter(SCHEMA, 'A key that matches a catalogue slot');
    expect(listed.toSorted()).toEqual(slotNames.toSorted());
  });

  test("the schema's checks description enumerates the opt-in slots", () => {
    const listed = enumeratedAfter(SCHEMA, 'Naming an opt-in slot');
    expect(listed.toSorted()).toEqual(optInNames.toSorted());
  });

  test('the cheat sheet --include row names every opt-in slot', () => {
    const listed = enumeratedAfter(CHEATSHEET, 'Add opt-in slots');
    expect(listed.toSorted()).toEqual(optInNames.toSorted());
  });

  test("the CLI help's --include names every opt-in slot, and only those", async () => {
    let help = '';
    const stdout = { write: (text: string): boolean => { help += text; return true; } };
    await runCli(['--help'], { cwd: process.cwd(), stdout, stderr: { write: () => true } });
    const listed = enumeratedAfter(help, 'Add opt-in slots');
    expect(listed.toSorted()).toEqual(optInNames.toSorted());
  });
});

describe('the scaffold docs match the templates', () => {
  test('docs/deep-modules.md names every shipped rule, and only those', () => {
    const named = new Set([...DEEP_MODULES.matchAll(/\brules\/([\w-]+\.yml)/g)].map((m) => m[1] ?? ''));
    expect([...named].toSorted()).toEqual(shippedRules.toSorted());
  });

  test.each([
    ['docs/deep-modules.md', DEEP_MODULES],
    ['docs/distribution.md', DISTRIBUTION],
  ])('%s draws the test/ folders test-dir-layout.yml allows', (_label, md) => {
    expect(testDirs).toHaveLength(5);
    expect(testTree(md).toSorted()).toEqual(testDirs.toSorted());
  });
});

describe('docs/packs.md matches PACKS', () => {
  test.each(packs.map((p) => [p.name, p] as const))('the %s pack section lists its adapter rows, in order', (name, pack) => {
    const rows = tableRows(section(PACKS_MD, `The ${name} pack`), 'Slot', 'Adapter');
    const documented = rows.map(([slot = '', adapter = '']) => `${backticked(slot)[0]}:${backticked(adapter)[0]}`);
    expect(documented).toEqual(pack.adapters.map((a) => `${a.slot}:${a.name}`));
    for (const [i, row] of rows.entries()) {
      const adapter = pack.adapters[i];
      if (adapter === undefined) continue;
      const optIn = SLOTS.find((s) => s.name === adapter.slot)?.optIn === true;
      expect(row[0]?.includes('(opt-in)'), `${adapter.name}'s slot cell marks opt-in exactly when its slot is`).toBe(optIn);
      if (adapter.outputFile !== null) expect(backticked(row.at(-1) ?? ''), `${adapter.name} writes ${adapter.outputFile}`).toContain(adapter.outputFile);
    }
  });

  test('the pin chains table gives every pack its chain', () => {
    const rows = tableRows(PACKS_MD, 'Pack', 'Pin chain').map(([pack = '', chain = '']) => [backticked(pack)[0], backticked(chain)]);
    expect(rows).toEqual(packs.map((p) => [p.name, [...p.pins]]));
  });

  test('the pin sources table has a row for every source a chain names, override, and the nix the path step records', () => {
    const rows = tableRows(PACKS_MD, 'Source', 'Declares a tool when').map(([source = '']) => backticked(source)[0]);
    const sources = new Set(['override', 'nix', ...packs.flatMap((p) => p.pins)]);
    expect(rows.toSorted()).toEqual([...sources].toSorted());
  });

  test("the spawn environment table gives every pack's variables and values", () => {
    const documented: Record<string, Record<string, string>> = {};
    for (const [appliesTo = '', variables = '', value = ''] of tableRows(PACKS_MD, 'Applies to', 'Variable')) {
      if (!(appliesTo in PACKS)) continue;
      for (const variable of backticked(variables)) (documented[appliesTo] ??= {})[variable] = backticked(value)[0] ?? '';
    }
    expect(documented).toEqual(Object.fromEntries(packs.filter((p) => Object.keys(p.env).length > 0).map((p) => [p.name, p.env])));
  });
});

describe('docs/targets.md matches PACKS', () => {
  test('the packs table lists every pack a target can name', () => {
    const rows = tableRows(TARGETS_MD, 'Pack', 'Checks').map(([pack = '']) => backticked(pack)[0]);
    const targetPacks = packs.filter((p) => p.adapters.some((a) => scopeOf(a.slot) === 'target')).map((p) => p.name);
    expect(rows).toEqual(targetPacks);
  });

  test('a repo without targets picks its pack by each pack’s markers, in order', () => {
    const picks = section(TARGETS_MD, 'A repo without targets')
      .split('\n')
      .flatMap((line) => {
        const m = /^\d+\. (.*) picks `(\w+)`/.exec(line);
        return m === null ? [] : [[m[2] ?? '', backticked(m[1] ?? '')] as const];
      })
      .filter(([, markers]) => markers.length > 0);
    expect(picks).toEqual(packs.filter((p) => p.markers.length > 0).map((p) => [p.name, [...p.markers]]));
  });

  test('unclaimed names every marker a pack has', () => {
    const listed = backtickedAfter(TARGETS_MD, 'fails when a toolchain marker');
    expect(listed.toSorted()).toEqual(packs.flatMap((p) => p.markers).toSorted());
  });

  test('the repo-scope slots it names are exactly the catalogue’s', () => {
    const listed = backtickedAfter(TARGETS_MD, 'The repo-scope slots');
    expect(listed.toSorted()).toEqual(SLOTS.filter((s) => s.scope === 'repo').map((s) => s.name).toSorted());
  });
});

describe('the scope and pack enumerations match the registry', () => {
  test("the tools guide's slot table gives each slot its scope", () => {
    const rows = tableRows(TOOLS, 'Slot', 'Scope').map(([slot = '', scope = '']) => [backticked(slot)[0], scope]);
    expect(rows).toEqual(SLOTS.map((s) => [s.name, s.scope]));
  });
});

/** GitHub's anchor for a heading: lower-cased, punctuation dropped, spaces to hyphens. */
const slug = (heading: string): string =>
  heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-');

/** Every anchor a markdown file's headings give it, fenced blocks skipped, repeats numbered as GitHub numbers them. */
function anchors(md: string): Set<string> {
  const found = new Set<string>();
  const repeats = new Map<string, number>();
  let fenced = false;
  for (const line of md.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    const heading = fenced ? undefined : /^#{1,6}\s+(.+?)\s*$/.exec(line)?.[1];
    if (heading === undefined) continue;
    const base = slug(heading);
    const n = repeats.get(base) ?? 0;
    repeats.set(base, n + 1);
    found.add(n === 0 ? base : `${base}-${n}`);
  }
  return found;
}

/** The markdown files under a directory of the repo, past every `node_modules`. */
function markdownUnder(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : markdownUnder(path);
    return entry.name.endsWith('.md') ? [path] : [];
  });
}

const README_URL = /^https:\/\/github\.com\/robmclarty\/checkride\/blob\/[^/]+\/README\.md$/;

/** The fragments of the links in `file` that land on the repo's own README. */
function readmeFragments(file: string): string[] {
  const md = read(file);
  return [...md.matchAll(/\]\(([^)\s]+)#([^)\s]+)\)/g)].flatMap(([, target = '', fragment = '']) => {
    const local = !/^[a-z]+:/i.test(target) && resolve(ROOT, dirname(file), target) === join(ROOT, 'README.md');
    return local || README_URL.test(target) ? [fragment] : [];
  });
}

describe('links into the README name a heading it has', () => {
  const headings = anchors(README);
  const files = ['docs', 'examples', join('test', 'fixtures')].flatMap(markdownUnder);
  const links = files.flatMap((file) => readmeFragments(file).map((fragment) => `${file}#${fragment}`));

  test('the links it reads are there to read', () => {
    expect(links.length).toBeGreaterThan(0);
  });

  test('every README fragment is a heading the README has', () => {
    const dead = links.filter((link) => !headings.has(link.slice(link.indexOf('#') + 1)));
    expect(dead, `links to README headings that are gone: ${dead.join(', ')}`).toEqual([]);
  });
});

describe("the CLI help's doc links name a page the repo has", () => {
  test('every blob/main URL in src/cli.ts is a file', () => {
    const paths = [...read('src', 'cli.ts').matchAll(/github\.com\/robmclarty\/checkride\/blob\/main\/([^\s`#]+)/g)].map(
      (m) => m[1] ?? '',
    );
    expect(paths).toContain('docs/baseline.md');
    expect(paths.filter((path) => !existsSync(join(ROOT, path)))).toEqual([]);
  });
});

/**
 * The README is the happy path: the pitch, one install, a real run and links.
 * Reference moved to `docs/`, and these hold it from growing back.
 */
describe('the README is the happy path', () => {
  const PITCH =
    "checkride runs every check your repo has as one command. Exit 0 means the work is done. An agent keeps going until it's green, and a reviewer starts from green.";
  const title = '\n# checkride\n';
  const start = README.indexOf(title);
  /** The prose between the title and the first code block, unwrapped. */
  const lead = README.slice(start + title.length, README.indexOf('\n```', start)).replace(/\s+/g, ' ').trim();

  test('it is under 200 lines', () => {
    expect(README.trimEnd().split('\n').length).toBeLessThan(200);
  });

  test('it opens with the pitch', () => {
    expect(start).toBeGreaterThan(-1);
    expect(lead.startsWith(PITCH)).toBe(true);
  });

  test('its first code block is the install, two commands', () => {
    const fence = /\n```(\w*)\n([\s\S]*?)\n```/.exec(README);
    expect(fence?.[1]).toBe('bash');
    expect(fence?.[2]?.split('\n')).toEqual(['pnpm add -D checkride', 'pnpm exec checkride init']);
  });
});

/** A passage with every run of whitespace as one space, so a phrase matches across a wrap. */
const flat = (text: string): string => text.replace(/\s+/g, ' ');

/**
 * The pin policy is written in three places, and `init` writes it into a
 * scaffold (Q1): a caret in `package.json` from 1.0.0 on, an exact version in
 * `mise.toml`, and exact in both below 1.0.0. The contract's minor-version
 * promise is what makes the caret safe (D19), with the Node floor's rule
 * beside it (Q3), and `SECURITY.md` names the releases that get fixes.
 */
describe('the pin policy reads the same wherever it is written', () => {
  const CONTRACT = read('docs', 'contract.md');
  const policy = CONTRACT.slice(CONTRACT.indexOf('\n## Versioning and pin policy\n'));
  const pinning = flat(read('docs', 'reliability.md').split('\n### Pinning\n')[1]?.split('\n## ')[0] ?? '');

  test.each([
    ['docs/contract.md', flat(policy)],
    ['docs/reliability.md', pinning],
  ])('%s pins a caret in package.json from 1.0.0, exactly in mise.toml, and exactly below 1.0.0', (_page, text) => {
    expect(text).toContain('`"checkride": "^1.0.0"`');
    expect(text).toMatch(/exact\W* version/);
    expect(text).toContain('`mise.toml`');
    expect(text).toContain('`"checkride": "0.23.0"`, no caret');
    expect(text).not.toMatch(/pre-1\.0|post-1\.0|only after 1\.0/i);
  });

  test('the contract says what a minor may do, and how the Node floor moves', () => {
    const minor = flat(policy.split('\n### What a minor may do\n')[1]?.split('\n[SECURITY.md]')[0] ?? '');
    expect(minor).toContain('A 1.x minor adds: a field, a flag, an adapter or a pack.');
    expect(minor).toContain('It never turns a green repo red with the same tools and config');
    expect(minor).toContain('`engines.node`');
    expect(minor).toContain('one minor ahead');
    expect(minor).toContain('never passes a Node line that still gets security fixes');
    expect(minor).toContain('Only the npm channel is affected');
  });

  test('the npm fallback instructions pin the same Node the release embeds', () => {
    const node = read('build', 'sea', '.node-version').trim();
    expect(DISTRIBUTION).toContain(`node = "${node}"`);
    expect(DISTRIBUTION).toContain(`mise use node@${node} `);
  });

  test('the braces example ignores only the advisory its patch addresses', () => {
    const snippet = /\n```yaml\n(patchedDependencies:[\s\S]*?)```/.exec(TOOLS)?.[1] ?? '';
    expect(parse(snippet)).toEqual({
      patchedDependencies: { 'braces@3.0.3': 'patches/braces@3.0.3.patch' },
      auditConfig: { ignoreGhsas: ['GHSA-vfj7-8cjw-p6xm'] },
    });
  });

  test('every install command in the pages a newcomer reads writes the caret, and distribution.md says when to add -E', () => {
    for (const page of [README, read('docs', 'getting-started.md')]) expect(page).not.toMatch(/ -E /);
    expect(DISTRIBUTION).toContain('pnpm add -D checkride ');
    expect(flat(DISTRIBUTION)).toContain('To install a 0.x release, where a minor could break, add `-E`');
  });

  test('SECURITY.md names the latest release as the one that gets fixes, whichever major it is', () => {
    expect(read('SECURITY.md')).toContain('The latest release gets fixes.');
  });
});

/**
 * The team page's workflow is a real file in the local-targets example, and
 * no check reads a YAML fence, so this holds the two together (D27): the
 * page's block is the file byte for byte, and the file is the workflow the
 * page describes.
 */
describe("docs/team.md's workflow is the example's file", () => {
  const WORKFLOW = 'examples/local-targets/.github/workflows/check.yaml';
  const file = read(WORKFLOW);
  const page = read('docs', 'team.md');
  const yamlFences = [...page.matchAll(/\n```yaml\n([\s\S]*?)```\n/g)].map((m) => m[1] ?? '');

  test("the page's one yaml block is the file, byte for byte", () => {
    expect(page).toContain(WORKFLOW);
    expect(yamlFences).toEqual([file]);
  });

  test('it runs on pull requests, the merge queue and main', () => {
    const on = (parse(file) as { on: Record<string, unknown> }).on;
    expect(Object.keys(on).toSorted()).toEqual(['merge_group', 'pull_request', 'push']);
  });

  test('the required check runs strict, changed on a pull request and whole otherwise', () => {
    const runs = stepRuns(file, 'check');
    expect(runs.every((run) => !run.includes('checkride ') || run.includes('--strict'))).toBe(true);
    const checkride = runs.filter((run) => run.startsWith('pnpm exec checkride '));
    expect(checkride).toHaveLength(2);
    expect(checkride.filter((run) => run.includes('--changed'))).toHaveLength(1);
    for (const run of checkride) {
      expect(run).toContain('--annotate github');
      expect(run).toContain('--summary github');
    }
  });

  test('the baseline guard is a job of its own, against the merge base, that nothing needs', () => {
    const jobs = (parse(file) as { jobs: Record<string, { needs?: unknown }> }).jobs;
    expect(Object.keys(jobs)).toEqual(['check', 'baseline-guard']);
    expect(Object.values(jobs).map((job) => job.needs)).toEqual([undefined, undefined]);
    expect(stepRuns(file, 'baseline-guard')).toContain(
      'pnpm exec checkride baseline diff "$(git merge-base origin/main HEAD)" --fail-on-added',
    );
    expect(stepRuns(file, 'check').some((run) => run.includes('baseline diff'))).toBe(false);
  });
});

/** The `run` lines of one job's steps in a workflow file. */
function stepRuns(workflow: string, job: string): string[] {
  const jobs = (parse(workflow) as { jobs: Record<string, { steps: { run?: string }[] }> }).jobs;
  return (jobs[job]?.steps ?? []).flatMap((step) => (step.run === undefined ? [] : [step.run]));
}

/**
 * `docs/README.md` lists the pages by the job a reader came to do (D17). A
 * page it doesn't link is one no reader finds from the index, so every
 * markdown page under `docs/` must sit beneath one of the four jobs.
 */
describe('docs/README.md lists every page by job', () => {
  const JOBS = ['Start', 'Adopt on a team', 'Run in CI', 'Reference'];
  const INDEX = read('docs', 'README.md');
  const pages = readdirSync(join(ROOT, 'docs'), { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith('.md') && path !== 'README.md')
    .map((path) => path.replaceAll('\\', '/'));
  /** The `./page.md` targets one job's section links, fragments dropped. */
  const linked = (job: string): string[] =>
    [...section(INDEX, job).matchAll(/\]\(\.\/([^)#]+\.md)(?:#[^)]*)?\)/g)].map((m) => m[1] ?? '');

  test('its sections are the four jobs, in order', () => {
    expect([...INDEX.matchAll(/^## (.+)$/gm)].map((m) => m[1]).filter((h) => h !== 'The one rule')).toEqual(JOBS);
  });

  test('every page under docs/ is linked beneath a job', () => {
    const listed = new Set(JOBS.flatMap(linked));
    expect(pages.length).toBeGreaterThan(20);
    expect(pages.filter((page) => !listed.has(page))).toEqual([]);
  });

  test('every page it links is there', () => {
    expect(JOBS.flatMap(linked).filter((page) => !existsSync(join(ROOT, 'docs', page)))).toEqual([]);
  });
});
