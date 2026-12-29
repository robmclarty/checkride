/**
 * The layout rules `init` ships, scanned on a real tree.
 *
 * A location rule matches `kind: program`, so its `files` and `ignores` globs
 * alone decide what fires, and `ast-grep test` runs snippets with no path at
 * all. So this builds a temp tree from the sgconfig.yml in `templates/repo/shared/`
 * and the rules in `templates/ts/shared/rules/`, plants a file at each path below, scans it once, and holds every
 * file to exactly the rules that must fire on it. Every path is planted twice:
 * at the root, the way the flat shape lays it out, and under a monorepo
 * package, where the rules' shape-agnostic globs have to reach too.
 *
 * The other shipped rules read code, and each form one must catch, or let
 * pass, is a file here too.
 */

import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, test } from 'vitest';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SGCONFIG = join(REPO, 'templates', 'repo', 'shared', 'sgconfig.yml');
const RULES = join(REPO, 'templates', 'ts', 'shared', 'rules');
const AST_GREP = join(REPO, 'node_modules', '.bin', 'ast-grep');

/** Where each shape keeps `src/` and `test/`: the root, or one package. */
const HOMES = [
  { shape: 'flat', home: '' },
  { shape: 'monorepo', home: 'libs/core/' },
] as const;

const EXPORT = 'export const value = 1;\n';
const DECLARE = 'export declare const value = 1;\n';
const HELPER = '../../test/helpers/make.js';

type Case = readonly [path: string, body: string, rules: readonly string[]];

/** Each file under one home, its contents, and exactly the rules that must fire on it. */
function casesUnder(home: string): Case[] {
  return [
    [`${home}src/plan/parse.test.ts`, EXPORT, ['colocate-unit-tests']],
    [`${home}src/plan/__tests__/parse.test.ts`, EXPORT, []],
    [`${home}src/plan/parse.spec.ts`, EXPORT, ['no-spec-suffix']],
    [`${home}test/e2e/cli.spec.ts`, EXPORT, ['no-spec-suffix']],
    [`${home}test/loose.test.ts`, EXPORT, ['test-dir-layout']],
    [`${home}test/unit/parse.test.ts`, EXPORT, ['test-dir-layout']],
    [`${home}test/integration/flow.test.ts`, EXPORT, []],
    [`${home}test/e2e/cli.e2e.test.ts`, EXPORT, []],
    [`${home}test/contract/report.test.ts`, EXPORT, []],
    [`${home}test/helpers/make.ts`, EXPORT, []],
    [`${home}__tests__/stray.test.ts`, EXPORT, ['tests-dir-is-src-only']],
    [`${home}test/__tests__/stray.test.ts`, EXPORT, ['test-dir-layout', 'tests-dir-is-src-only']],
    // tsc emits each colocated test's declaration here.
    [`${home}dist/__tests__/parse.test.d.ts`, DECLARE, []],
    // test/ is no sibling module, so only src-never-imports-test judges an import into it.
    [`${home}src/report/leak.ts`, `import { value } from '${HELPER}';\nexport { value };\n`, ['src-never-imports-test']],
    [`${home}src/plan/__tests__/helped.test.ts`, `import { value } from '../${HELPER}';\nexport { value };\n`, []],
    // The exemption covers test/, not __tests__/: a unit test still can't reach past a sibling's index.
    [`${home}src/plan/__tests__/deep.test.ts`, `import { value } from '../../report/leak.js';\nexport { value };\n`, ['no-deep-sibling-import']],
    [`${home}src/report/reexport.ts`, `export { value } from '${HELPER}';\n`, ['src-never-imports-test']],
    [`${home}src/report/lazy.ts`, `export const load = () => import('${HELPER}');\n`, ['src-never-imports-test']],
    // Every form that names a path past a sibling's index, and none that doesn't.
    [`${home}src/report/deep-reexport.ts`, "export { value } from '../plan/parse.js';\n", ['no-deep-sibling-import']],
    [`${home}src/report/deep-star.ts`, "export * from '../plan/parse.js';\n", ['no-deep-sibling-import']],
    [`${home}src/report/deep-effect.ts`, "import '../plan/parse.js';\n", ['no-deep-sibling-import']],
    [`${home}src/report/deep-lazy.ts`, "export const load = () => import('../plan/parse.js');\n", ['no-deep-sibling-import']],
    [`${home}src/report/through-index.ts`, "export { value } from '../plan/index.js';\n", []],
    [`${home}src/report/styled.ts`, "import '../plan/theme.css';\n", []],
    // The extension, in the same forms, and never the same text in a comment or a string.
    [`${home}src/plan/bare.ts`, "import { value } from './old';\nexport { value };\n", ['require-js-extension']],
    [`${home}src/plan/bare-effect.ts`, "import './old';\n", ['require-js-extension']],
    [`${home}src/plan/bare-lazy.ts`, "export const load = () => import('./old');\n", ['require-js-extension']],
    [`${home}src/plan/moved.ts`, "/** Moved from './old'. */\nexport const hint = \"import it from './old'\"; // from './old'\n", []],
    [`${home}src/plan/common.ts`, "export { value } from './value.cjs';\n", []],
    [`${home}src/plan/a-value.ts`, "export default './old';\n", ['no-default-export']],
    // A default export under its other spellings, and a class with no name.
    [`${home}src/plan/renamed.ts`, "const value = 1;\nexport { value as default };\n", ['no-default-export']],
    [`${home}src/plan/passed-on.ts`, "export { default } from './value.js';\n", ['no-default-export']],
    [`${home}src/plan/named-default.ts`, "export { default as value } from './value.js';\n", []],
    [`${home}src/plan/unnamed-class.ts`, 'export const make = () => class {};\n', ['no-class']],
    // A barrel re-exports, and its types and directives aren't logic.
    [`${home}src/barrel/index.ts`, "'use client';\nexport { value } from './value.js';\nexport type Kind = string;\n", []],
    [`${home}src/named/index.ts`, "export { value } from './value.js';\nnamespace Types {\n  export type Kind = string;\n}\nexport type { Types };\n", []],
    [`${home}src/kinds/index.ts`, 'export enum Kind { A }\n', ['no-logic-in-barrel']],
    [`${home}src/runs/index.ts`, "import { start } from './start.js';\nstart();\n", ['no-logic-in-barrel']],
    // Fixtures are data: every misplaced file above, planted under test/fixtures/, stays silent.
    [`${home}test/fixtures/repo/src/parse.test.ts`, EXPORT, []],
    [`${home}test/fixtures/repo/src/parse.spec.ts`, EXPORT, []],
    [`${home}test/fixtures/repo/test/loose.test.ts`, EXPORT, []],
    [`${home}test/fixtures/repo/__tests__/stray.test.ts`, EXPORT, []],
    [`${home}test/fixtures/loose.ts`, EXPORT, []],
    [`${home}test/fixtures/repo/src/leak.ts`, `import { value } from '${HELPER}';\nexport { value };\n`, []],
  ];
}

const CASES = HOMES.flatMap(({ home }) => casesUnder(home));

/** The shipped rules that decide by path alone, read from the templates rather than listed here. */
const LOCATION_RULES = readdirSync(RULES)
  .filter((name) => /^rule:\n {2}kind: program$/m.test(readFileSync(join(RULES, name), 'utf8')))
  .map((name) => name.replace(/\.yml$/, ''))
  .toSorted();

type Finding = { readonly ruleId: string; readonly file: string };

let root = '';
let fired = new Map<string, string[]>();

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'checkride-e2e-layout-'));
  cpSync(SGCONFIG, join(root, 'sgconfig.yml'));
  cpSync(RULES, join(root, 'rules'), { recursive: true });
  for (const [path, body] of CASES) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  // ast-grep exits 1 on error-level findings, which is the point here; only a
  // missing binary or a broken rule (no JSON on stdout) is fatal.
  const scan = spawnSync(AST_GREP, ['scan', '--json=compact'], { cwd: root, encoding: 'utf8' });
  if (scan.error !== undefined || !scan.stdout.trim().startsWith('[')) {
    throw new Error(`ast-grep scan did not report: ${scan.error === undefined ? scan.stderr : String(scan.error)}`);
  }
  fired = new Map();
  for (const { ruleId, file } of JSON.parse(scan.stdout) as Finding[]) {
    fired.set(file, [...(fired.get(file) ?? []), ruleId]);
  }
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

test('the templates ship the four location rules this file covers', () => {
  expect(LOCATION_RULES).toEqual(['colocate-unit-tests', 'no-spec-suffix', 'test-dir-layout', 'tests-dir-is-src-only']);
});

describe.each(HOMES)('$shape paths', ({ home }) => {
  const cases = casesUnder(home);

  test.each(cases)('%s', (path, _body, expected) => {
    const ids = [...new Set(fired.get(path) ?? [])].toSorted();
    expect(ids).toEqual(expected.toSorted());
  });

  test('each location rule fires on a misplaced file and stays silent under test/fixtures/', () => {
    const firing = new Set(cases.flatMap(([, , rules]) => rules));
    const fixtures = cases.filter(([path]) => path.startsWith(`${home}test/fixtures/`));
    for (const rule of LOCATION_RULES) {
      expect(firing, rule).toContain(rule);
      expect(fixtures.flatMap(([path]) => fired.get(path) ?? []), rule).not.toContain(rule);
    }
  });
});
