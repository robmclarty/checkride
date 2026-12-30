import { describe, expect, test } from 'vitest';

import type { Adapter } from '../../adapters.js';
import { SLOTS } from '../../adapters.js';
import { PACKS, TOOLCHAINS, TOOLS } from '../index.js';

const ROWS: readonly Adapter[] = Object.values(PACKS).flatMap((pack) => pack.adapters);

/** The repo pack's adapters for `slot`, by name, in row order. */
const fill = (slot: string): string[] => PACKS.repo.adapters.filter((a) => a.slot === slot).map((a) => a.name);

/** The `<bin>` of a canonical `pnpm exec <bin> …` argument list, or undefined for anything else. */
const execBin = (args: readonly string[] | undefined): string | undefined => (args?.[0] === 'exec' ? args[1] : undefined);

/** Every bin a row runs: its check, and its fix when it has one. */
const binsOf = (row: Adapter): string[] =>
  row.command === 'pnpm' ? [execBin(row.args), execBin(row.fixArgs)].filter((b) => b !== undefined) : [];

describe('the ts and repo packs', () => {
  test('the ts pack is marked by package.json or tsconfig.json; the repo pack has no markers', () => {
    expect(PACKS.ts.markers).toEqual(['package.json', 'tsconfig.json']);
    expect(PACKS.repo.markers).toEqual([]);
  });

  test('ts pins its tools through the lockfile alone, and repo falls through to mise and PATH; neither sets variables', () => {
    expect(PACKS.ts.pins).toEqual(['js-lockfile']);
    expect(PACKS.repo.pins).toEqual(['js-lockfile', 'mise', 'path']);
    for (const pack of [PACKS.ts, PACKS.repo]) expect(pack.env).toEqual({});
  });

  test('the repo pack runs a Node-free alternate after each npm default, with mise ids for every binary', () => {
    expect(fill('docs')).toEqual(['markdownlint-cli2', 'rumdl']);
    expect(fill('spell')).toEqual(['cspell', 'typos']);
    for (const bin of ['ast-grep', 'vale', 'rumdl', 'typos']) {
      expect(TOOLS.find((t) => t.bin === bin)?.mise?.[0], bin).toBe(bin);
    }
  });

  test('each pack fills only slots of its own scope', () => {
    const scopeOf = new Map(SLOTS.map((s) => [s.name, s.scope]));
    for (const row of PACKS.ts.adapters) expect(scopeOf.get(row.slot), row.name).toBe('target');
    for (const row of PACKS.repo.adapters) expect(scopeOf.get(row.slot), row.name).toBe('repo');
  });
});

describe('TOOLS', () => {
  test('describes each tool once', () => {
    const bins = TOOLS.map((t) => t.bin);
    expect(new Set(bins).size).toBe(bins.length);
  });

  test('has a row for every tool a pack runs, and none that no pack runs', () => {
    const run = new Set(ROWS.flatMap(binsOf));
    expect(TOOLS.map((t) => t.bin).toSorted()).toEqual([...run].toSorted());
  });

  test('names the npm package init installs for the rows that run each tool', () => {
    for (const row of ROWS) {
      // Built-ins pin nothing: snippets runs the tsc the tsc row already installs.
      if (Object.keys(row.devDeps).length === 0) continue;
      for (const bin of binsOf(row)) {
        const npm = TOOLS.find((t) => t.bin === bin)?.npm;
        expect(npm !== undefined && npm in row.devDeps, `${row.name} runs ${bin}`).toBe(true);
      }
    }
  });

  test('each flagDeps argument is one the row passes, and init installs one of its packages, so a new project keeps it', () => {
    for (const row of ROWS) {
      for (const [flag, deps] of Object.entries(row.flagDeps ?? {})) {
        expect([...row.args, ...(row.changedArgs ?? []), ...(row.fixArgs ?? [])], `${row.name} ${flag}`).toContain(flag);
        expect(deps.some((dep) => dep in row.devDeps), `${row.name} ${flag}`).toBe(true);
      }
    }
  });

  test('a row’s fromMajor arguments run its own tool, and init installs that major, so a new project gets them', () => {
    const rows = ROWS.flatMap((row) => (row.fromMajor === undefined ? [] : [{ ...row, later: row.fromMajor }]));
    expect(rows.map((row) => row.slot)).toEqual(['dead', 'dupes']);
    for (const { args, later, devDeps } of rows) {
      const [launcher, tool = ''] = args;
      expect(later.args.slice(0, 2)).toEqual([launcher, tool]);
      expect(devDeps[tool]).toMatch(new RegExp(`^${later.major}\\.`));
    }
  });
});

/** The go pack's row named `name`. */
const goRow = (name: string): Adapter | undefined => PACKS.go.adapters.find((a) => a.name === name);

/** The Go package `TOOLS` gives `bin`, for a `go.mod` `tool` directive to declare. */
const goToolOf = (bin: string): string | undefined => TOOLS.find((t) => t.bin === bin)?.goTool;

describe('the go pack (R5.5)', () => {

  test('is marked by go.mod or go.work, pins through go.mod tools, then mise, then PATH, and switches downloads off', () => {
    expect(PACKS.go.markers).toEqual(['go.mod', 'go.work']);
    expect(PACKS.go.pins).toEqual(['go-mod-tool', 'mise', 'path']);
    // GOFLAGS stays the user's own (D54).
    expect(PACKS.go.env).toEqual({ GOTOOLCHAIN: 'local', GOPROXY: 'off' });
  });

  test('fills each slot R5.5 names, golangci-lint first in lint', () => {
    expect(PACKS.go.adapters.map((a) => [a.slot, a.name])).toEqual([
      ['types', 'go-build'],
      ['format', 'gofmt'],
      ['lint', 'golangci-lint'],
      ['lint', 'staticcheck'],
      ['dead', 'deadcode'],
      ['test', 'go-test'],
      ['security', 'govulncheck'],
    ]);
    const scopeOf = new Map(SLOTS.map((s) => [s.name, s.scope]));
    for (const a of PACKS.go.adapters) expect(scopeOf.get(a.slot), a.name).toBe('target');
  });

  test('captures each tool in the form it prints', () => {
    expect(PACKS.go.adapters.map((a) => [a.name, a.outputFile])).toEqual([
      ['go-build', 'types.jsonl'],
      ['gofmt', null],
      ['golangci-lint', 'lint.json'],
      ['staticcheck', 'lint.jsonl'],
      ['deadcode', null],
      ['go-test', 'test.jsonl'],
      ['govulncheck', null],
    ]);
  });

  test('fails gofmt -l and deadcode on what they print, since both exit 0', () => {
    expect(PACKS.go.adapters.filter((a) => a.failOnOutput === true).map((a) => a.name)).toEqual(['gofmt', 'deadcode']);
  });

  test('never runs two golangci-lints at once, across every target', () => {
    expect(PACKS.go.adapters.filter((a) => a.lock !== undefined).map((a) => [a.name, a.lock])).toEqual([['golangci-lint', 'golangci-lint']]);
  });

  test('runs govulncheck alone with the network, and every other check offline', () => {
    expect(PACKS.go.adapters.filter((a) => a.network === true).map((a) => a.name)).toEqual(['govulncheck']);
  });

  test('names packages through {go-packages} everywhere but gofmt, which walks its root', () => {
    for (const a of PACKS.go.adapters) {
      expect(a.args.includes('{go-packages}'), a.name).toBe(a.name !== 'gofmt');
    }
    expect(goRow('golangci-lint')?.fixArgs).toContain('{go-packages}');
  });

  /**
   * golangci-lint shows 50 issues a linter, 3 with one message and one a line
   * unless told not to, and a hidden finding can't be grandfathered (#10). The
   * fixer fixes before the caps apply, so it takes none.
   */
  test('golangci-lint shows every issue it finds, and its fixer takes no caps', () => {
    expect(goRow('golangci-lint')?.args).toEqual([
      'exec', 'golangci-lint', 'run', '--output.json.path=stdout', '--show-stats=false',
      '--max-issues-per-linter=0', '--max-same-issues=0', '--uniq-by-line=false', '--allow-serial-runners', '{go-packages}',
    ]);
    expect(goRow('golangci-lint')?.fixArgs).toEqual(['exec', 'golangci-lint', 'run', '--fix', '--allow-serial-runners', '{go-packages}']);
  });

  test('detects the toolchain adapters by go.mod or go.work, golangci-lint by its config, and the go tools by a pin', () => {
    for (const name of ['go-build', 'gofmt', 'go-test']) expect(goRow(name)?.detect, name).toEqual(['go.mod', 'go.work']);
    expect(goRow('golangci-lint')?.detect).toEqual(['.golangci.yml', '.golangci.yaml', '.golangci.toml', '.golangci.json']);
    for (const name of ['staticcheck', 'deadcode', 'govulncheck']) {
      expect(goRow(name)?.detect, name).toEqual([]);
      expect(goRow(name)?.detectPin, name).toBe(name);
    }
  });

  test('gives each tool a go.mod tool directive can declare its package, and golangci-lint none, since it pins as a binary', () => {
    expect(goToolOf('staticcheck')).toBe('honnef.co/go/tools/cmd/staticcheck');
    expect(goToolOf('deadcode')).toBe('golang.org/x/tools/cmd/deadcode');
    expect(goToolOf('govulncheck')).toBe('golang.org/x/vuln/cmd/govulncheck');
    expect(goToolOf('golangci-lint')).toBeUndefined();
  });
});

/** The `TOOLS` row for `bin`. */
const toolRow = (bin: string): (typeof TOOLS)[number] | undefined => TOOLS.find((t) => t.bin === bin);

describe('the rust pack (R5.6)', () => {
  test('is marked by Cargo.toml, pins through the toolchain file, then mise, then PATH, and runs offline', () => {
    expect(PACKS.rust.markers).toEqual(['Cargo.toml']);
    expect(PACKS.rust.pins).toEqual(['rust-toolchain', 'mise', 'path']);
    expect(PACKS.rust.env).toEqual({ CARGO_NET_OFFLINE: 'true', RUSTUP_AUTO_INSTALL: '0', CARGO_TERM_COLOR: 'never' });
  });

  test('fills each slot R5.6 names, nextest first in test', () => {
    expect(PACKS.rust.adapters.map((a) => [a.slot, a.name])).toEqual([
      ['types', 'cargo-check'],
      ['format', 'rustfmt'],
      ['lint', 'clippy'],
      ['dead', 'cargo-machete'],
      ['test', 'nextest'],
      ['test', 'cargo-test'],
      ['snippets', 'cargo-doctest'],
      ['security', 'cargo-deny'],
      ['mutation', 'cargo-mutants'],
    ]);
    const scopeOf = new Map(SLOTS.map((s) => [s.name, s.scope]));
    for (const a of PACKS.rust.adapters) expect(scopeOf.get(a.slot), a.name).toBe('target');
  });

  test("locks every row on its target's root, so one target's cargo runs never overlap", () => {
    for (const a of PACKS.rust.adapters) expect(a.lock, a.name).toBe('cargo:{root}');
  });

  test('captures cargo check and clippy as JSON lines, and the rest as text', () => {
    expect(PACKS.rust.adapters.filter((a) => a.outputFile !== null).map((a) => [a.name, a.outputFile])).toEqual([
      ['cargo-check', 'types.jsonl'],
      ['clippy', 'lint.jsonl'],
    ]);
  });

  test('ships cargo-mutants uncapped, as stryker ships, and no other row with a timeout', () => {
    expect(PACKS.rust.adapters.filter((a) => a.timeout !== undefined).map((a) => [a.name, a.timeout])).toEqual([['cargo-mutants', 0]]);
  });

  test('leaves each clippy lint a warning, which its report fails the check on, and runs cargo-deny alone with the network', () => {
    expect(PACKS.rust.adapters.find((a) => a.name === 'clippy')?.args.slice(-3)).toEqual(['--', '-W', 'warnings']);
    expect(PACKS.rust.adapters.filter((a) => a.network === true).map((a) => a.name)).toEqual(['cargo-deny']);
  });

  test('runs rustfmt and clippy as toolchain components a rust-toolchain file pins, and the plugins as cargo subcommands', () => {
    expect(toolRow('cargo-fmt')).toMatchObject({ run: ['cargo', 'fmt'], component: 'rustfmt' });
    expect(toolRow('cargo-clippy')).toMatchObject({ run: ['cargo', 'clippy'], component: 'clippy' });
    for (const plugin of ['machete', 'nextest', 'deny', 'mutants']) {
      expect(toolRow(`cargo-${plugin}`)?.run, plugin).toEqual(['cargo', plugin]);
      expect(toolRow(`cargo-${plugin}`)?.component, plugin).toBeUndefined();
    }
  });
});

/** The python pack's row named `name`. */
const pythonRow = (name: string): Adapter | undefined => PACKS.python.adapters.find((a) => a.name === name);

describe('the python pack (R5.7)', () => {
  test('is marked by pyproject.toml, setup.cfg or setup.py, pins through uv.lock, then mise, then PATH, and switches downloads off', () => {
    expect(PACKS.python.markers).toEqual(['pyproject.toml', 'setup.cfg', 'setup.py']);
    expect(PACKS.python.pins).toEqual(['uv-lock', 'mise', 'path']);
    expect(PACKS.python.env).toEqual({ PYTHONDONTWRITEBYTECODE: '1', PIP_NO_INDEX: '1', UV_OFFLINE: '1' });
  });

  test('fills each slot R5.7 names, mypy first in types, and captures each tool in the form it prints', () => {
    expect(PACKS.python.adapters.map((a) => [a.slot, a.name, a.outputFile])).toEqual([
      ['lint', 'ruff', 'lint.json'],
      ['format', 'ruff-format', null],
      ['types', 'mypy', 'types.jsonl'],
      ['types', 'basedpyright', 'types.json'],
      ['test', 'pytest', null],
    ]);
    const scopeOf = new Map(SLOTS.map((s) => [s.name, s.scope]));
    for (const a of PACKS.python.adapters) expect(scopeOf.get(a.slot), a.name).toBe('target');
  });

  test('runs each tool with the flags verified at the pinned versions, ruff without the cache a read-only checkout refuses', () => {
    expect(pythonRow('ruff')?.args).toEqual(['exec', 'ruff', 'check', '--no-cache', '--output-format=json', '.']);
    expect(pythonRow('ruff')?.fixArgs).toEqual(['exec', 'ruff', 'check', '--fix', '.']);
    expect(pythonRow('ruff-format')?.args).toEqual(['exec', 'ruff', 'format', '--no-cache', '--check', '.']);
    expect(pythonRow('ruff-format')?.fixArgs).toEqual(['exec', 'ruff', 'format', '.']);
    expect(pythonRow('mypy')?.args).toEqual(['exec', 'mypy', '--output', 'json', '.']);
    expect(pythonRow('basedpyright')?.args).toEqual(['exec', 'basedpyright', '--outputjson']);
    expect(pythonRow('pytest')?.args).toEqual(['exec', 'pytest', '-q']);
  });

  test('detects each tool by its config file, its pyproject.toml table, or a pin', () => {
    const tables = (name: string) => pythonRow(name)?.detectTable?.map((t) => `${t.file} [${t.table}]`);
    for (const name of ['ruff', 'ruff-format']) {
      expect(pythonRow(name)?.detect, name).toEqual(['ruff.toml', '.ruff.toml']);
      expect(tables(name), name).toEqual(['pyproject.toml [tool.ruff]']);
      expect(pythonRow(name)?.detectPin, name).toBe('ruff');
    }
    expect(tables('mypy')).toEqual(['pyproject.toml [tool.mypy]']);
    expect(tables('basedpyright')).toEqual(['pyproject.toml [tool.basedpyright]', 'pyproject.toml [tool.pyright]']);
    expect(pythonRow('pytest')?.detect).toContain('conftest.py');
    expect(tables('pytest')).toEqual(['pyproject.toml [tool.pytest]']);
  });

  test('marks only ruff static, and runs every check offline', () => {
    expect(PACKS.python.adapters.filter((a) => a.static === true).map((a) => a.name)).toEqual(['ruff', 'ruff-format']);
    expect(PACKS.python.adapters.filter((a) => a.network === true)).toEqual([]);
  });

  test('gives every tool the PyPI package a uv.lock lists it by, and basedpyright, never the pyright wrapper', () => {
    for (const bin of ['ruff', 'mypy', 'basedpyright', 'pytest']) expect(toolRow(bin)?.pypi, bin).toBe(bin);
    expect(toolRow('pyright')).toBeUndefined();
  });
});

/** The terraform pack's row named `name`. */
const terraformRow = (name: string): Adapter | undefined => PACKS.terraform.adapters.find((a) => a.name === name);

describe('the terraform pack (R5.8)', () => {
  test('is marked by a lock file or any .tf file, pins through its version file, then mise, then PATH, and never prompts or calls home', () => {
    expect(PACKS.terraform.markers).toEqual(['.terraform.lock.hcl', '*.tf']);
    expect(PACKS.terraform.pins).toEqual(['tf-version', 'mise', 'path']);
    expect(Object.keys(PACKS.terraform.env)).toEqual([
      'CHECKPOINT_DISABLE',
      'TF_IN_AUTOMATION',
      'TF_INPUT',
      'TFENV_AUTO_INSTALL',
      'TOFUENV_AUTO_INSTALL',
      'TRIVY_SKIP_CHECK_UPDATE',
    ]);
  });

  test('runs terraform or tofu as toolchains, each declared in mise by its registry ids', () => {
    expect(TOOLCHAINS.find((t) => t.bin === 'terraform')?.mise).toEqual(['terraform', 'aqua:hashicorp/terraform']);
    expect(TOOLCHAINS.find((t) => t.bin === 'tofu')?.mise).toEqual(['opentofu', 'aqua:opentofu/opentofu']);
  });

  test('fills each slot R5.8 names and captures each tool in the form it prints', () => {
    expect(PACKS.terraform.adapters.map((a) => [a.slot, a.name, a.command, a.outputFile])).toEqual([
      ['format', 'terraform-fmt', 'terraform', null],
      ['lint', 'tflint', 'pnpm', 'lint.json'],
      ['types', 'terraform-validate', 'terraform', 'types.json'],
      ['security', 'trivy-config', 'pnpm', 'security.json'],
    ]);
    const optIn = new Map(SLOTS.map((s) => [s.name, s.optIn === true]));
    expect(PACKS.terraform.adapters.filter((a) => optIn.get(a.slot)).map((a) => a.name)).toEqual(['terraform-fmt', 'trivy-config']);
  });

  test('runs each tool with the flags verified at the pinned versions, trivy on the checks it ships with', () => {
    expect(terraformRow('terraform-fmt')?.args).toEqual(['fmt', '-check', '-recursive', '-diff']);
    expect(terraformRow('terraform-fmt')?.fixArgs).toEqual(['fmt', '-recursive']);
    expect(terraformRow('tflint')?.args).toEqual(['exec', 'tflint', '--recursive', '--format=json']);
    expect(terraformRow('terraform-validate')?.args).toEqual(['validate', '-json']);
    expect(terraformRow('trivy-config')?.args).toEqual([
      'exec', 'trivy', 'config', '--format', 'json', '--exit-code', '1', '--skip-check-update', '--cache-dir', '{out}/trivy-cache', '.',
    ]);
  });

  test('formats every target, lints where .tflint.hcl or a pin says to, scans where a pin does, and validates only a root module', () => {
    expect(terraformRow('terraform-fmt')).toMatchObject({ detect: [] });
    expect(terraformRow('terraform-fmt')?.detectPin).toBeUndefined();
    expect(terraformRow('tflint')).toMatchObject({ detect: ['.tflint.hcl'], detectPin: 'tflint' });
    expect(terraformRow('trivy-config')).toMatchObject({ detect: [], detectPin: 'trivy' });
    expect(terraformRow('terraform-validate')).toMatchObject({
      detect: ['.terraform.lock.hcl'],
      onlyWith: { file: '.terraform.lock.hcl', skip: 'no .terraform.lock.hcl marks a root module here' },
      setup: { dir: '.terraform', args: ['init', '-backend=false'], variable: 'TF_DATA_DIR' },
    });
  });

  test('marks all but validate static, runs every check offline, and pins tflint and trivy through mise', () => {
    expect(PACKS.terraform.adapters.filter((a) => a.static === true).map((a) => a.name)).toEqual(['terraform-fmt', 'tflint', 'trivy-config']);
    expect(PACKS.terraform.adapters.filter((a) => a.network === true)).toEqual([]);
    expect(toolRow('tflint')?.mise).toEqual(['tflint', 'aqua:terraform-linters/tflint']);
    expect(toolRow('trivy')?.mise).toEqual(['trivy', 'aqua:aquasecurity/trivy']);
  });
});

/** The odin pack's row named `name`. */
const odinRow = (name: string): Adapter | undefined => PACKS.odin.adapters.find((a) => a.name === name);

describe('the odin pack', () => {
  test('marks a package by its .odin files, pins the compiler through mise then PATH, sets no variable, and lets its targets nest', () => {
    expect(PACKS.odin.markers).toEqual(['*.odin']);
    expect(PACKS.odin.pins).toEqual(['mise', 'path']);
    expect(PACKS.odin.env).toEqual({});
    expect(PACKS.odin.toolchain).toBeUndefined();
    expect(PACKS.odin.nests).toEqual({ off: [] });
  });

  test('runs the compiler as a toolchain, declared in mise by its registry ids', () => {
    expect(TOOLCHAINS.find((t) => t.bin === 'odin')?.mise).toEqual(['odin', 'github:odin-lang/Odin']);
  });

  test('fills types, lint, dead and test, each the compiler itself printing to stderr, on in every odin target', () => {
    expect(PACKS.odin.adapters.map((a) => [a.slot, a.name, a.command, a.outputFile])).toEqual([
      ['types', 'odin-check', 'odin', null],
      ['lint', 'odin-vet', 'odin', null],
      ['dead', 'odin-unused', 'odin', null],
      ['test', 'odin-test', 'odin', null],
    ]);
    expect(PACKS.odin.adapters.every((a) => SLOTS.find((s) => s.name === a.slot)?.scope === 'target')).toBe(true);
    expect(PACKS.odin.adapters.every((a) => a.detect.length === 0 && a.detectPin === undefined)).toBe(true);
  });

  test('checks on one thread with the error cap lifted, vets with warnings as errors, names its package only to the unused-procedure vet, and never fixes', () => {
    const check = ['check', '.', '-no-entry-point', '-json-errors', '-thread-count:1', '-max-error-count:100000'];
    expect(odinRow('odin-check')?.args).toEqual(check);
    expect(odinRow('odin-vet')?.args).toEqual([...check, '-vet', '-vet-cast', '-vet-style', '-vet-semicolon', '-warnings-as-errors']);
    expect(odinRow('odin-unused')?.args).toEqual([...check, '-vet-unused-procedures', '-vet-packages:{odin-package}']);
    expect(odinRow('odin-test')?.args).toEqual(['test', '.', '-define:ODIN_TEST_FANCY=false']);
    expect(PACKS.odin.adapters.filter((a) => a.args.some((arg) => arg.includes('{odin-package}'))).map((a) => a.name)).toEqual(['odin-unused']);
    expect(PACKS.odin.adapters.filter((a) => a.fixArgs !== undefined || a.static === true || a.network === true)).toEqual([]);
  });
});
