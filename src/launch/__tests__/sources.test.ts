/**
 * The pieces each pin source reads with: the mise `[tools]` scanner, the
 * upward walk that stops at the repo root, the `PATH` lookup, and the
 * package manager a check's own directory declares.
 */

import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, test } from 'vitest';

import { TOOLCHAINS, TOOLS } from '../../packs/index.js';
import { goModDeclaration, readGoWorkspace } from '../go-mod.js';
import { detectPackageManager, jsLockfileDeclares, jsLockfileMajor, nearestPackageManager, odinPackage, resolveEntry, resolveSlotTool } from '../index.js';
import { loadPinsFile, miseDeclaration, miseToolKeys, miseToolVersions, miseVersion, miseWhereVersion } from '../mise.js';
import { findOnPath, withoutEmptyEntries } from '../path.js';
import { rustToolchainDeclaration } from '../rust-toolchain.js';
import { tfVersionDeclaration } from '../terraform.js';
import { uvLockDeclaration } from '../uv.js';
import { dirsUpTo } from '../walk.js';

/** Run `body` in a fresh temp directory, removed afterwards. */
async function inTemp(body: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'checkride-sources-'));
  try {
    await body(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('miseToolKeys reads the tools a mise config declares', () => {
  test('bare and quoted keys under [tools], whatever their value', () => {
    const keys = miseToolKeys(
      [
        '[tools]',
        'shellcheck = "0.11.0"',
        '"aqua:koalaman/shellcheck" = "0.11.0"',
        "'npm:checkride' = 'latest'",
        'rust = { version = "1.99.0", profile = "minimal" }',
        'go = "1.27"  # a trailing comment',
      ].join('\n'),
    );
    expect([...keys].toSorted()).toEqual(['aqua:koalaman/shellcheck', 'go', 'npm:checkride', 'rust', 'shellcheck']);
  });

  test('[tools.<key>] tables and top-level tools.<key> dotted keys', () => {
    const keys = miseToolKeys(['tools.shfmt = "3.14.1"', '', '[tools."github:robmclarty/checkride"]', 'version = "0.16.0"'].join('\n'));
    expect([...keys].toSorted()).toEqual(['github:robmclarty/checkride', 'shfmt']);
  });

  test('keys in other tables, and lines inside a value that spans lines, declare nothing', () => {
    const keys = miseToolKeys(
      [
        '[env]',
        'shellcheck = "not a tool"',
        '[tools]',
        'python = [',
        '  "3.12",',
        '  "3.14", # a comment with a ] in it',
        ']',
        'uv = "0.13.1"',
        '[settings]',
        'experimental = true',
        '[tools] # back again',
        'trivy = "0.76.0"',
      ].join('\n'),
    );
    expect([...keys].toSorted()).toEqual(['python', 'trivy', 'uv']);
  });

  test('an escaped quote doesn’t end a string, so a `[` after it opens nothing', () => {
    const task = ['[tasks.greet]', String.raw`run = "echo \"\033[32mready\033[0m\""`];
    expect([...miseToolKeys([...task, '[tools]', 'shellcheck = "0.11.0"'].join('\n'))]).toEqual(['shellcheck']);
  });

  test.each(["'''", '"""'])('a %s script that writes a config of its own declares nothing', (quote) => {
    const text = ['[tasks.setup]', `run = ${quote}`, "cat > ci/mise.toml <<'EOF' # not \"\"\" an end", '[tools]', 'shfmt = "3.14.1"', 'EOF', quote, '[tools]', 'go = "1.27"'];
    const lines = quote === '"""' ? text.map((line) => line.replace('""" an', 'an')) : text;
    expect([...miseToolKeys(lines.join('\n'))]).toEqual(['go']);
    expect(miseToolVersions(lines.join('\n'))).toEqual(new Map([['go', '1.27']]));
  });

  test("reads this repo's own mise.toml", async () => {
    const text = await readFile(join(import.meta.dirname, '..', '..', '..', 'mise.toml'), 'utf8');
    const keys = miseToolKeys(text);
    for (const tool of ['go', 'rust', 'shellcheck', 'shfmt', 'opentofu', 'trivy']) expect(keys.has(tool), tool).toBe(true);
  });
});

describe('dirsUpTo walks from a directory to the repo root, and no further', () => {
  test('nearest first, the root included', () => {
    expect(dirsUpTo('/repo/apps/web', '/repo')).toEqual(['/repo/apps/web', '/repo/apps', '/repo']);
    expect(dirsUpTo('/repo', '/repo/')).toEqual(['/repo']);
  });

  test('a directory outside the repo is the only one searched', () => {
    expect(dirsUpTo('/elsewhere/x', '/repo')).toEqual(['/elsewhere/x']);
    expect(dirsUpTo('/repo-two', '/repo')).toEqual(['/repo-two']);
  });
});

describe('the files a pin search reads stay in the repository', () => {
  test('a dangling lockfile stops the install search without selecting its package manager', () =>
    inTemp(async (dir) => {
      const repo = join(dir, 'repo');
      await mkdir(repo);
      await mkdir(join(dir, 'node_modules', '.bin'), { recursive: true });
      await writeFile(join(dir, 'node_modules', '.bin', 'fallow'), '');
      await symlink('../missing', join(repo, 'yarn.lock'));
      expect(resolveSlotTool(repo, 'fallow')).toBeNull();
      expect(detectPackageManager({ cwd: repo })).toBe('pnpm');
    }));

  test('external manifests, installs and lockfiles declare neither a manager nor a check script or tool', () =>
    inTemp(async (dir) => {
      const repo = join(dir, 'repo');
      await mkdir(join(repo, '.git'), { recursive: true });
      await mkdir(join(repo, 'node_modules'));
      await writeFile(join(dir, 'package.json'), JSON.stringify({
        packageManager: 'bun@1.2.0', scripts: { check: 'checkride' }, devDependencies: { fallow: '4.1.0' }, version: '4.1.0',
      }));
      await symlink(dir, join(repo, 'node_modules', 'fallow'));
      await symlink('../package.json', join(repo, 'package.json'));
      for (const name of ['yarn.lock', 'npm-shrinkwrap.json']) await symlink('../package.json', join(repo, name));
      expect(detectPackageManager({ cwd: repo })).toBe('pnpm');
      expect(nearestPackageManager(repo, repo)).toBe('pnpm');
      expect(resolveEntry(repo, 'pnpm')).toEqual({ kind: 'path' });
      expect(jsLockfileDeclares(repo, repo, 'fallow')).toBe(false);
      expect(jsLockfileMajor(repo, repo, 'fallow')).toBeUndefined();
    }));

  test('a package may link to a manifest elsewhere in its own worktree', () =>
    inTemp(async (repo) => {
      const app = join(repo, 'app');
      await mkdir(join(repo, '.git'));
      await mkdir(app);
      await writeFile(join(repo, 'shared.json'), '{"packageManager":"yarn@4.0.0","devDependencies":{"fallow":"4.1.0"}}');
      await symlink('../shared.json', join(app, 'package.json'));
      expect(detectPackageManager({ cwd: app })).toBe('yarn');
      expect(nearestPackageManager(app, repo)).toBe('yarn');
      expect(jsLockfileDeclares(app, repo, 'fallow')).toBe(true);
      expect(jsLockfileMajor(app, repo, 'fallow')).toBe(4);
    }));

  test('pin files and Odin sources that link out are unreadable, while an explicit --pins file is still the caller’s', () =>
    inTemp(async (dir) => {
      const repo = join(dir, 'repo');
      await mkdir(repo);
      const files = {
        'mise.toml': '[tools]\n"npm:checkride" = "1.0.0"\n',
        'rust-toolchain': '1.99.0',
        '.opentofu-version': '1.13.13',
        'uv.lock': '[[package]]\nname = "ruff"\nversion = "0.11.0"\n',
        'main.odin': 'package main\nmain :: proc() {}\n',
        'go.work': 'go 1.24\nuse ./a\n',
        'go.mod': 'module m\ntool m/tool\n',
      };
      for (const [file, text] of Object.entries(files)) {
        await writeFile(join(dir, file), text);
        await symlink(join(dir, file), join(repo, file));
      }
      expect(miseDeclaration(repo, repo, ['npm:checkride'])).toBeNull();
      expect(loadPinsFile(join(dir, 'mise.toml')).get('npm:checkride')).toBe('1.0.0');
      expect(rustToolchainDeclaration(repo, repo)).toBeNull();
      expect(tfVersionDeclaration(repo, repo)).toBeNull();
      expect(uvLockDeclaration(repo, repo, 'ruff')).toBeNull();
      expect(odinPackage(repo)).toBeNull();
      expect(goModDeclaration(repo, repo, 'm/tool')).toBeNull();
      expect(readGoWorkspace(repo)).toBe('unreadable');
    }));

  test('an absolute go.work use inside the repo still matches workspace-relative changed paths', () =>
    inTemp(async (repo) => {
      const mod = join(repo, 'lib');
      await mkdir(mod);
      await writeFile(join(mod, 'go.mod'), 'module m\n');
      await writeFile(join(repo, 'go.work'), `go 1.24\nuse ${mod}\n`);
      expect(readGoWorkspace(repo)).toMatchObject({ modules: [{ dir: 'lib', path: 'm' }] });
    }));

  test('without git, nested targets can read sibling files only within their explicit repo', () =>
    inTemp(async (dir) => {
      const repo = join(dir, 'repo');
      const target = join(repo, 'target');
      await mkdir(target, { recursive: true });
      await writeFile(join(repo, 'source'), 'package app\nmain :: proc() {}\n');
      await symlink('../source', join(target, 'main.odin'));
      expect(odinPackage(target, repo)).toEqual({ name: 'app', program: true });
      await writeFile(join(dir, 'go.mod'), 'module outside\n');
      await writeFile(join(target, 'go.work'), 'go 1.24\nuse ../..\n');
      expect(readGoWorkspace(target, repo)).toBe('unreadable');
      expect(odinPackage(target, target)).toBeNull();
    }));

  test.each(['..', './linked'])('a go.work use of %s outside the repo supplies neither module information nor a tool', (use) =>
    inTemp(async (dir) => {
      const repo = join(dir, 'repo');
      await mkdir(repo);
      await writeFile(join(dir, 'go.mod'), 'module m\ntool m/tool\n');
      await symlink('..', join(repo, 'linked'));
      await writeFile(join(repo, 'go.work'), `go 1.24\nuse ${use}\n`);
      expect(goModDeclaration(repo, repo, 'm/tool')).toBeNull();
      expect(readGoWorkspace(repo)).toBe('unreadable');
    }));
});

describe('miseDeclaration finds the config that declares a tool', () => {
  test('the nearest config wins, .mise.toml counts, and the result names the file and key', () =>
    inTemp(async (repo) => {
      await mkdir(join(repo, 'scripts'), { recursive: true });
      await writeFile(join(repo, 'mise.toml'), '[tools]\nshellcheck = "0.10.0"\n');
      await writeFile(join(repo, 'scripts', '.mise.toml'), '[tools]\n"aqua:koalaman/shellcheck" = "0.11.0"\n');
      expect(miseDeclaration(join(repo, 'scripts'), repo, ['shellcheck', 'aqua:koalaman/shellcheck'])).toEqual({
        file: join('scripts', '.mise.toml'),
        id: 'aqua:koalaman/shellcheck',
      });
      expect(miseDeclaration(repo, repo, ['shellcheck'])).toEqual({ file: 'mise.toml', id: 'shellcheck' });
      expect(miseDeclaration(repo, repo, ['shfmt'])).toBeNull();
    }));

  test('a cargo plugin pinned through the deprecated `ubi:` backend still counts beside `github:`', () =>
    inTemp(async (repo) => {
      const ids = ['github:bnjbvr/cargo-machete', 'ubi:bnjbvr/cargo-machete', 'cargo:cargo-machete'];
      await writeFile(join(repo, 'mise.toml'), '[tools]\n"ubi:bnjbvr/cargo-machete" = "0.9.2"\n');
      expect(miseDeclaration(repo, repo, ids)).toEqual({ file: 'mise.toml', id: 'ubi:bnjbvr/cargo-machete' });
      await writeFile(join(repo, 'mise.toml'), '[tools]\n"github:bnjbvr/cargo-machete" = "0.9.2"\n');
      expect(miseDeclaration(repo, repo, ids)).toEqual({ file: 'mise.toml', id: 'github:bnjbvr/cargo-machete' });
    }));

  test.each([['go', 'golang'], ['gofmt', 'golang'], ['cargo-nextest', 'cargo-nextest']])('%s counts under %s, another name mise takes for it', (bin, id) =>
    inTemp(async (repo) => {
      const tool = [...TOOLS, ...TOOLCHAINS].find((t) => t.bin === bin);
      await writeFile(join(repo, 'mise.toml'), `[tools]\n${id} = "1.0.0"\n`);
      expect(miseDeclaration(repo, repo, tool?.mise ?? [])).toEqual({ file: 'mise.toml', id });
    }));
});

describe('the version mise says it resolved a pin to (R6.3)', () => {
  test('`mise which --version` names it on its last line, and a line that is no release names none', () => {
    expect(miseVersion({ stdout: '0.11.0\n' })).toBe('0.11.0');
    expect(miseVersion({ stdout: 'a notice\n1.27.2\n\n' })).toBe('1.27.2');
    expect(miseVersion({ stdout: 'dev-2026-11a\n' })).toBe('dev-2026-11a');
    for (const stdout of ['system\n', 'ref:main\n', 'path:/opt/go\n', 'latest\n', 'dev\n', '', '\n']) expect(miseVersion({ stdout }), stdout).toBeUndefined();
  });

  test('`mise where` names it as the install directory it prints last', () => {
    expect(miseWhereVersion({ stdout: '/home/dev/.local/share/mise/installs/go/1.27.2\n' })).toBe('1.27.2');
    expect(miseWhereVersion({ stdout: 'a notice\n/opt/mise/installs/shellcheck/0.11.0' })).toBe('0.11.0');
    expect(miseWhereVersion({ stdout: '' })).toBeUndefined();
    expect(miseWhereVersion({ stdout: '/\n' })).toBeUndefined();
  });
});

describe('findOnPath', () => {
  test('finds the first executable file, in PATH order', () =>
    inTemp(async (dir) => {
      for (const sub of ['a', 'b']) {
        await mkdir(join(dir, sub));
        await writeFile(join(dir, sub, 'tool'), '#!/bin/sh\n');
        await chmod(join(dir, sub, 'tool'), 0o755);
      }
      expect(findOnPath('tool', { PATH: `${join(dir, 'a')}:${join(dir, 'b')}` })).toBe(join(dir, 'a', 'tool'));
    }));

  test('skips a file that is not executable, a directory, and an empty entry', () =>
    inTemp(async (dir) => {
      await mkdir(join(dir, 'plain'));
      await writeFile(join(dir, 'plain', 'tool'), '');
      await mkdir(join(dir, 'dirs', 'tool'), { recursive: true });
      expect(findOnPath('tool', { PATH: `${join(dir, 'plain')}::${join(dir, 'dirs')}` })).toBeNull();
      expect(findOnPath('tool', {})).toBeNull();
    }));

  test('a spawn is given no empty entry either, and an environment without a PATH stays without one', () => {
    expect(withoutEmptyEntries({ PATH: ':/usr/bin::/bin:', HOME: '/h' })).toEqual({ PATH: '/usr/bin:/bin', HOME: '/h' });
    expect(withoutEmptyEntries({ HOME: '/h' })).toEqual({ HOME: '/h' });
  });
});

describe('nearestPackageManager', () => {
  test("a target with its own lockfile runs under it, and one without runs under the root's", () =>
    inTemp(async (repo) => {
      await writeFile(join(repo, 'pnpm-lock.yaml'), '');
      await mkdir(join(repo, 'apps', 'legacy'), { recursive: true });
      await mkdir(join(repo, 'apps', 'web', 'src'), { recursive: true });
      await writeFile(join(repo, 'apps', 'legacy', 'package-lock.json'), '{}');
      expect(nearestPackageManager(join(repo, 'apps', 'legacy'), repo)).toBe('npm');
      expect(nearestPackageManager(join(repo, 'apps', 'web', 'src'), repo)).toBe('pnpm');
      expect(nearestPackageManager(repo, repo)).toBe('pnpm');
    }));

  test("a packageManager field declares as a lockfile does, and nothing above the repo counts", () =>
    inTemp(async (dir) => {
      const repo = join(dir, 'repo');
      await mkdir(join(repo, 'tools'), { recursive: true });
      await writeFile(join(dir, 'yarn.lock'), '');
      await writeFile(join(repo, 'tools', 'package.json'), JSON.stringify({ packageManager: 'bun@1.2.0' }));
      expect(nearestPackageManager(join(repo, 'tools'), repo)).toBe('bun');
      expect(nearestPackageManager(repo, repo)).toBe('pnpm');
    }));

  test("a shrinkwrap names npm at the repo root, and says nothing in a package that publishes one", () =>
    inTemp(async (repo) => {
      const cli = join(repo, 'packages', 'cli');
      await mkdir(cli, { recursive: true });
      await writeFile(join(cli, 'npm-shrinkwrap.json'), '{}');
      expect(nearestPackageManager(cli, repo)).toBe('pnpm');
      await writeFile(join(repo, 'npm-shrinkwrap.json'), '{}');
      expect(nearestPackageManager(cli, repo)).toBe('npm');
      await writeFile(join(repo, 'yarn.lock'), '');
      expect(nearestPackageManager(cli, repo)).toBe('yarn');
    }));
});

describe('miseToolVersions reads what a --pins file pins (R13.3)', () => {
  test('a string, or an inline table’s version, under [tools] or as a dotted key, comments aside', () => {
    const text = [
      'tools.shfmt = "3.14.1" # dotted',
      '[env]',
      'FOO = "bar"',
      '[tools]',
      '# a comment',
      'shellcheck = "0.11.0"',
      '"aqua:rvben/rumdl" = { version = \'0.2.79\', os = ["linux"] }',
      'go = { os = ["macos"], version = "1.27" }',
    ].join('\n');
    expect(miseToolVersions(text)).toEqual(new Map([['shfmt', '3.14.1'], ['shellcheck', '0.11.0'], ['aqua:rvben/rumdl', '0.2.79'], ['go', '1.27']]));
  });

  test.each([
    ['[tools]\nnode = ["20", "22"]', '[tools] node must be a version string or an inline table with a version (got ["20", "22"])'],
    ['[tools]\nnode = { os = ["linux"] }', '[tools] node must be a version string or an inline table with a version'],
    ['[tools]\nnode = ""', '[tools] node must be a version string'],
    ['[tools.node]\nversion = "22"', '[tools.node] is a table: pin it as node = "<version>" under [tools]'],
  ])('anything else is a problem: %s', (text, problem) => {
    const read = miseToolVersions(text);
    expect(read).toHaveProperty('problem');
    expect('problem' in read ? read.problem : '').toContain(problem);
  });

  test('loadPinsFile names the file in its error', () =>
    inTemp(async (dir) => {
      const path = join(dir, 'pins.toml');
      await writeFile(path, '[tools]\nnode = 22\n');
      expect(() => loadPinsFile(path)).toThrow(`invalid ${path}: [tools] node must be a version string`);
      expect(() => loadPinsFile(join(dir, 'gone.toml'))).toThrow(`invalid ${join(dir, 'gone.toml')}:`);
      await writeFile(path, '[tools]\nnode = "22"\n');
      expect(loadPinsFile(path)).toEqual(new Map([['node', '22']]));
    }));

  test('a pins file that pins nothing is an error, a mistyped [tool] table among them', () =>
    inTemp(async (dir) => {
      const path = join(dir, 'pins.toml');
      for (const text of ['[tool]\nnode = "22"\n', '[tools]\n', '# nothing yet\n']) {
        await writeFile(path, text);
        expect(() => loadPinsFile(path), text).toThrow(`invalid ${path}: it pins no tool; a --pins file names each tool under [tools], as mise.toml does`);
      }
    }));
});
