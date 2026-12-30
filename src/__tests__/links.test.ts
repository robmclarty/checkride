import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, test } from 'vitest';

import { checkLinks } from '../links.js';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'checkride-links-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function write(rel: string, body: string): Promise<void> {
  const full = join(dir, rel);
  await mkdir(join(full, '..'), { recursive: true });
  await writeFile(full, body);
}

test('passes when relative targets resolve', async () => {
  await write('TARGET.md', '# target\n');
  await write('README.md', 'see [target](./TARGET.md) and [ext](https://example.com)\n');
  const out = await checkLinks(dir);
  expect(out.ok).toBe(true);
  expect(out.exit_code).toBe(0);
  expect(JSON.parse(out.stdout)).toEqual({ ok: true });
});

test('fails and reports a broken relative target with its line number', async () => {
  await write('README.md', '# title\n\nbroken [link](./missing.md)\n');
  const out = await checkLinks(dir);
  expect(out.ok).toBe(false);
  expect(out.exit_code).toBe(1);
  const misses = JSON.parse(out.stdout) as { link: string; file: string; line: number }[];
  expect(misses).toHaveLength(1);
  expect(misses[0]?.link).toBe('./missing.md');
  expect(misses[0]?.line).toBe(3);
  expect(out.stderr).toContain('broken link in README.md:3');
});

test('skips external links, bare anchors, and strips fragments', async () => {
  await write('TARGET.md', '# t\n');
  await write(
    'README.md',
    [
      '[ext](http://example.com/missing.md)',
      '[mail](mailto:a@b.c)',
      '[anchor](#section)',
      '[frag](./TARGET.md#heading)',
    ].join('\n'),
  );
  const out = await checkLinks(dir);
  expect(out.ok).toBe(true);
});

test.each([
  ['a title in double quotes', '[a](./x.md "A title")'],
  ['a title in single quotes', "[a](./x.md 'A title')"],
  ['a title in parentheses', '[a](./x.md (A title))'],
  ['a title that holds a parenthesis', '[a](./x.md "a smile :)")'],
  ['angle brackets', '[a](<./my file.md>)'],
  ['angle brackets and a title', '[a](<./my file.md> "A title")'],
  ['a percent escape', '[a](./my%20file.md)'],
  ['a name with a percent sign of its own', '[a](./50%.md)'],
  ['a name that reads as an escape', '[a](./a%20b.md)'],
  ['a query', '[a](./x.md?raw=1#top)'],
  ['a name with a question mark of its own', '[a](./why?.md)'],
  ['a pair of parentheses', '[a](./x_(y).md)'],
  ['escaped parentheses', String.raw`[a](./x_\(y\).md)`],
  ['a query of its own page', '[a](?tab=readme)'],
])('%s is read as Markdown and a URL read it', async (_, link) => {
  await Promise.all(['x.md', 'my file.md', '50%.md', 'a%20b.md', 'why?.md', 'x_(y).md'].map((file) => write(file, '# t\n')));
  await write('README.md', `${link}\n`);
  expect(JSON.parse((await checkLinks(dir)).stdout)).toEqual({ ok: true });
});

test.each([
  ['./gone.md "A title"', 'gone.md'],
  ['<./gone file.md>', 'gone file.md'],
  ['./gone%20file.md', 'gone file.md'],
  ['./gone.md?raw=1', 'gone.md'],
  ['./gone_(y).md', 'gone_(y).md'],
  ['./gone%zz.md', 'gone%zz.md'],
  ['./gone file.md', 'gone file.md'],
])('a broken link to %s is reported as written, with the file it names', async (link, resolved) => {
  await write('README.md', `[a](${link})\n`);
  expect(JSON.parse((await checkLinks(dir)).stdout)).toEqual([{ file: 'README.md', line: 1, link, resolved }]);
});

test('any URL scheme or host is external, but a file: URL and a file’s line are not', async () => {
  await write('README.md', '[a](tel:+15550100) [b](HTTPS://example.com) [c](//example.com/x) ![d](data:image/png;base64,AAAA)\n');
  expect((await checkLinks(dir)).ok).toBe(true);
  await write('README.md', '[a](file:///gone.md) [b](config.ts:12)\n');
  const misses = JSON.parse((await checkLinks(dir)).stdout) as { link: string }[];
  expect(misses.map((m) => m.link)).toEqual(['file:///gone.md', 'config.ts:12']);
});

test('a percent escape can’t hide that a link leads outside the repository', async () => {
  await mkdir(join(dir, '.git'));
  await write('README.md', '[a](..%2F..%2Fetc/hosts)\n');
  expect(JSON.parse((await checkLinks(dir)).stdout)).toMatchObject([{ link: '..%2F..%2Fetc/hosts', outside: true }]);
});

test('an external host that looks like a path is still skipped', async () => {
  // If isExternal were broken, this https target would resolve as a relative
  // path, miss on disk, and fail.
  await write('README.md', '[x](https://example.com/does/not/exist.md)\n');
  const out = await checkLinks(dir);
  expect(out.ok).toBe(true);
});

test('reads no file but a .md one', async () => {
  await write('README.md', '# ok\n');
  await write('notes.txt', '[a](./nope.md)\n');
  expect((await checkLinks(dir)).ok).toBe(true);
});

test('ignores markdown under excluded directories', async () => {
  await write('node_modules/pkg/README.md', '[broken](./nope.md)\n');
  await write('envs/prod/.terraform/providers/registry.opentofu.org/hashicorp/random/3.9.1/darwin_arm64/README.md', '[resource](docs/resources/id.md)\n');
  await write('README.md', '# clean\n');
  const out = await checkLinks(dir);
  expect(out.ok).toBe(true);
});

test('never walks the dependencies Go, uv and Cargo install in the tree', async () => {
  await write('vendor/github.com/acme/y/README.md', '[contributing](CONTRIBUTING.md)\n');
  await write('.venv/lib/python3.12/site-packages/pkg/README.md', '[guide](docs/guide.md)\n');
  await write('target/package/crate-0.1.0/README.md', '[changes](CHANGELOG.md)\n');
  await write('README.md', '# clean\n');
  const out = await checkLinks(dir);
  expect(out.ok).toBe(true);
});

test('never walks a fixtures directory, at any depth', async () => {
  await write('test/fixtures/probe/README.md', '[deliberately broken](./nope.md)\n');
  await write('packages/core/test/fixtures/README.md', '[deliberately broken](./nope.md)\n');
  await write('README.md', '# clean\n');
  const out = await checkLinks(dir);
  expect(out.ok).toBe(true);
});

test('config exclude skips a directory the walk would otherwise fail on', async () => {
  await write('.ridgeline/builds/x/spec.md', '[illustrative](target)\n');
  await write('README.md', '# clean\n');
  // Without the extra exclude, the .ridgeline markdown fails.
  expect((await checkLinks(dir)).ok).toBe(false);
  // With it, the directory is never walked.
  expect((await checkLinks(dir, { exclude: ['.ridgeline'] })).ok).toBe(true);
});

test('config allowlist tolerates a matching broken link but still catches others', async () => {
  await write(
    'README.md',
    ['[illustrative](foo/bar)', '[real miss](./missing.md)'].join('\n') + '\n',
  );
  const out = await checkLinks(dir, { allowlist: ['^foo/'] });
  expect(out.ok).toBe(false);
  const misses = JSON.parse(out.stdout) as { link: string }[];
  expect(misses.map((m) => m.link)).toEqual(['./missing.md']);
});

test.each([
  ['the target', '^gone file\\.md$', true],
  ['the link as written', '"A title"$', true],
  ['neither', '^other', false],
])('an allowlist pattern that matches %s', async (_, pattern, ok) => {
  await write('README.md', '[a](<gone file.md> "A title")\n');
  expect((await checkLinks(dir, { allowlist: [pattern] })).ok).toBe(ok);
});

test('an allowlist that matches every broken link passes', async () => {
  await write('docs/spec.md', '[a](x) and [b](y/z)\n');
  const out = await checkLinks(dir, { allowlist: ['.'] });
  expect(out.ok).toBe(true);
});

const TICKS = '`'.repeat(3);

test('skips links inside a fenced code block, but not after it closes', async () => {
  await write(
    'README.md',
    [
      `${TICKS}markdown`,
      '[example](./does-not-exist.md)',
      TICKS,
      '',
      '[real miss](./missing.md)',
    ].join('\n') + '\n',
  );
  const out = await checkLinks(dir);
  expect(out.ok).toBe(false);
  const misses = JSON.parse(out.stdout) as { link: string; line: number }[];
  expect(misses.map((m) => m.link)).toEqual(['./missing.md']);
  expect(misses[0]?.line).toBe(5);
});

test('skips links inside a tilde fence', async () => {
  await write('README.md', ['~~~', '[example](./nope.md)', '~~~'].join('\n') + '\n');
  expect((await checkLinks(dir)).ok).toBe(true);
});

test('a fence is not closed by a shorter marker or a different character', async () => {
  // The inner ``` and ~~~ lines are content of the ```` block, not terminators.
  await write(
    'README.md',
    ['````', TICKS, '[a](./nope.md)', TICKS, '~~~', '[b](./nope.md)', '````'].join('\n') + '\n',
  );
  expect((await checkLinks(dir)).ok).toBe(true);
});

test('a closing fence may be longer than the opening one', async () => {
  await write('README.md', [TICKS, '[a](./nope.md)', '`````', '[b](./missing.md)'].join('\n') + '\n');
  const out = await checkLinks(dir);
  expect(out.ok).toBe(false);
  const misses = JSON.parse(out.stdout) as { link: string }[];
  expect(misses.map((m) => m.link)).toEqual(['./missing.md']);
});

test('an indented fence still opens a block', async () => {
  await write('README.md', [`   ${TICKS}`, '[a](./nope.md)', `   ${TICKS}`].join('\n') + '\n');
  expect((await checkLinks(dir)).ok).toBe(true);
});

test('skips links inside inline code spans', async () => {
  await write(
    'README.md',
    [
      'write `[example](./nope.md)` to link a file',
      'a doubled span: ``[example](./nope.md)`` too',
      'but [real miss](./missing.md) still counts',
    ].join('\n') + '\n',
  );
  const out = await checkLinks(dir);
  expect(out.ok).toBe(false);
  const misses = JSON.parse(out.stdout) as { link: string; line: number }[];
  expect(misses.map((m) => m.link)).toEqual(['./missing.md']);
  expect(misses[0]?.line).toBe(3);
});

test('an unclosed backtick is literal text, not a span that swallows a link', async () => {
  await write('README.md', 'a stray ` tick then [broken](./missing.md)\n');
  const out = await checkLinks(dir);
  expect(out.ok).toBe(false);
  const misses = JSON.parse(out.stdout) as { link: string }[];
  expect(misses.map((m) => m.link)).toEqual(['./missing.md']);
});

test('a backtick-fence info string containing backticks does not open a block', async () => {
  // ``` `a` ``` is an inline span holding `a`, so the next line is ordinary text.
  await write('README.md', [`${TICKS} \`a\` ${TICKS}`, '[broken](./missing.md)'].join('\n') + '\n');
  const out = await checkLinks(dir);
  expect(out.ok).toBe(false);
  const misses = JSON.parse(out.stdout) as { link: string; line: number }[];
  expect(misses.map((m) => m.link)).toEqual(['./missing.md']);
  expect(misses[0]?.line).toBe(2);
});

/** The links the check reports as broken in a README that holds `lines`. */
async function broken(lines: readonly string[], newline = '\n'): Promise<string[]> {
  await write('README.md', lines.join(newline) + newline);
  const out: unknown = JSON.parse((await checkLinks(dir)).stdout);
  return Array.isArray(out) ? (out as { link: string }[]).map((miss) => miss.link) : [];
}

test.each([
  ['wraps a line', ['[the text', 'goes on](./missing.md)']],
  ['wraps a line of a quote', ['> [the text', '> goes on](./missing.md)']],
  ['wraps a line of a quote with no marker on the next', ['> [the text', 'goes on](./missing.md)']],
  ['holds an image', ['[![badge](https://example.com/b.svg)](./missing.md)']],
  ['holds brackets', ['[a [1] b](./missing.md)']],
])('a link whose text %s is checked', async (_, lines) => {
  expect(await broken(lines)).toEqual(['./missing.md']);
});

test.each([
  ['a bracket that nothing opened', ['for x in (0, 1](./nope.md)']],
  ['a bracket whose opening one is escaped', [String.raw`\[a [b] c](./nope.md)`]],
  ['text that holds a link', ['[see [this](./README.md)](./nope.md)']],
  ['a bracket opened in another paragraph', ['[a', '', 'b](./nope.md)']],
  ['a bracket opened in another list item', ['- [a', '- b](./nope.md)']],
])('%s makes no link', async (_, lines) => {
  expect(await broken(lines)).toEqual([]);
});

test.each([
  ['a list item', [`- ${TICKS}sh`, '  [a](./nope.md)', `  ${TICKS}`]],
  ['a numbered item', [`1. ${TICKS}sh`, '   [a](./nope.md)', `   ${TICKS}`]],
  ['a nested list', ['1. one', '   - two', '', `     ${TICKS}`, '     [a](./nope.md)', `     ${TICKS}`]],
  ['a quote', [`> ${TICKS}md`, '> [a](./nope.md)', `> ${TICKS}`]],
  ['a quoted list', [`> - ${TICKS}`, '>   [a](./nope.md)', `>   ${TICKS}`]],
  ['a list indented with tabs', ['-\tone', '', `\t${TICKS}`, '\t[a](./nope.md)', `\t${TICKS}`]],
  ['an item whose text wraps with no indentation', ['10. one', 'and on:', '', `    ${TICKS}`, '    [a](./nope.md)', `    ${TICKS}`]],
])('a fence in %s is a block of code, and what follows it is not', async (_, lines) => {
  expect(await broken([...lines, '', '[b](./missing.md)'])).toEqual(['./missing.md']);
});

test.each([
  ['a quoted fence', `> ${TICKS}`],
  ['a fence 4 columns further in', `    ${TICKS}`],
  ['a fence that opens a list item', `- ${TICKS}`],
  ['a fence with words after it', `${TICKS} sh`],
])('%s does not close a fence that is not in one', async (_, line) => {
  expect(await broken([TICKS, line, '[a](./nope.md)', TICKS, '[b](./missing.md)'])).toEqual(['./missing.md']);
});

test('a fence up to 3 columns in closes a block, however far in the block opened', async () => {
  expect(await broken([TICKS, `   ${TICKS}`, '[a](./missing.md)'])).toEqual(['./missing.md']);
  expect(await broken([`  ${TICKS}`, `    ${TICKS}`, '  [a](./nope.md)', `  ${TICKS}`, '[b](./missing.md)'])).toEqual(['./missing.md']);
});

test.each([
  ['the next list item', [`- ${TICKS}sh`, '  npm i', '- next [a](./missing.md)']],
  ['the next numbered item', ['1. one', '', `    ${TICKS}sh`, '    npm i', '', '2. two [a](./missing.md)']],
  ['the end of its quote', [`> ${TICKS}sh`, '> npm i', '[a](./missing.md)']],
])('a fence left open ends at %s', async (_, lines) => {
  expect(await broken(lines)).toEqual(['./missing.md']);
});

test.each([
  ['a struck word', '~gone~ since 2.0'],
  ['a word struck twice over', '~~gone~~ since 2.0'],
  ['backticks after some text', `see ${TICKS} here`],
  ['a fence shown in an indented block', `    ${TICKS}js`],
])('%s opens no block, so the lines after it are checked', async (_, line) => {
  expect(await broken([line, '[a](./missing.md)'])).toEqual(['./missing.md']);
});

test('a code span runs to a run of its own length, past a shorter one inside it', async () => {
  expect(await broken(['``a ` [b](./nope.md)`` then [c](./missing.md)'])).toEqual(['./missing.md']);
});

test('a file with Windows line endings is read the same', async () => {
  expect(await broken([`${TICKS}md`, '[a](./nope.md)', TICKS, '[b](./missing.md)'], '\r\n')).toEqual(['./missing.md']);
});

test('broken links are listed in the order of their files, on every run', async () => {
  const files = Array.from({ length: 30 }, (_, i) => `docs/${String(i).padStart(2, '0')}/README.md`);
  await Promise.all(files.map((file) => write(file, '[a](./missing.md)\n')));
  const misses = JSON.parse((await checkLinks(dir)).stdout) as { file: string }[];
  expect(misses.map((miss) => miss.file)).toEqual(files);
});

test('an unterminated fence skips the rest of the file', async () => {
  await write('README.md', [TICKS, '[a](./nope.md)', '[b](./nope.md)'].join('\n') + '\n');
  expect((await checkLinks(dir)).ok).toBe(true);
});

test('a 4-space indented code block is still checked', async () => {
  // Deliberate: indented blocks are ambiguous with list continuation, so the
  // check stays strict there rather than risking false negatives.
  await write('README.md', '    [indented](./missing.md)\n');
  expect((await checkLinks(dir)).ok).toBe(false);
});

test('a long line of unclosed brackets is read in linear time', async () => {
  // 200,000 `[` with no link among them. Rescanning the line from every one of
  // them is quadratic, and took minutes; the check has no timeout of its own.
  await write('TARGET.md', '# target\n');
  await write('README.md', `${'['.repeat(200_000)}\n\nand a real [link](./TARGET.md) and a [broken](./missing.md) one\n`);
  const started = Date.now();
  const out = await checkLinks(dir);
  expect(Date.now() - started).toBeLessThan(5000);
  expect(out.ok).toBe(false);
  expect(out.stdout).toContain('missing.md');
  expect(out.stdout).not.toContain('TARGET.md');
});

test.each([
  ['unclosed links', '[a]('.repeat(100_000)],
  ['links with an escaped parenthesis', String.raw`[a](b\) `.repeat(25_000)],
  ['list items one in another, over blank lines,', `${'- '.repeat(50_000)}${'\n'.repeat(50_000)}`],
])('%s are read in linear time', async (_, text) => {
  await write('README.md', `${text}\n\n[broken](./missing.md)\n`);
  const started = Date.now();
  const out = await checkLinks(dir);
  expect(Date.now() - started).toBeLessThan(5000);
  expect(JSON.parse(out.stdout)).toMatchObject([{ link: './missing.md' }]);
});

test('a link that follows a stray bracket is still checked', async () => {
  await write('README.md', 'see [1] and [ then [the one](./missing.md)\n');
  const out = await checkLinks(dir);
  expect(out.ok).toBe(false);
  expect(out.stdout).toContain('missing.md');
});

test('a link that leads outside the repository is reported whether or not anything is there', async () => {
  // Both leave the repo. One names a file every machine has, one a file none has; a check
  // that looked would report only the second, and so say which paths exist out there.
  await mkdir(join(dir, '.git'));
  await write('README.md', '[there](../../../../../../etc/hosts)\n[not there](../../../../../../etc/definitely-not-here)\n');
  const out = await checkLinks(dir);
  expect(out.ok).toBe(false);
  const misses = JSON.parse(out.stdout) as { link: string; outside?: boolean }[];
  expect(misses.map((m) => [m.link, m.outside])).toEqual([
    ['../../../../../../etc/hosts', true],
    ['../../../../../../etc/definitely-not-here', true],
  ]);
  expect(out.stderr).toContain('leads outside the repository, where no link is followed');
});

test('a symlink inside the repo that points out of it is not followed', async () => {
  await mkdir(join(dir, '.git'));
  await symlink('/etc', join(dir, 'outside'));
  await write('README.md', '[hosts](./outside/hosts)\n');
  const out = await checkLinks(dir);
  expect(out.ok).toBe(false);
  expect(JSON.parse(out.stdout)).toMatchObject([{ link: './outside/hosts', outside: true }]);
});

test('a package checked from its own directory may link up to the top of its git repo, and no further', async () => {
  await mkdir(join(dir, '.git'));
  await write('LICENSE', 'MIT\n');
  await write('packages/a/README.md', '[license](../../LICENSE) and [above](../../../above.md)\n');
  const out = await checkLinks(join(dir, 'packages', 'a'));
  expect(JSON.parse(out.stdout)).toMatchObject([{ link: '../../../above.md', outside: true }]);
});

test('a broken link inside the repo is a miss as before, with no outside mark', async () => {
  await mkdir(join(dir, '.git'));
  await write('README.md', '[gone](./missing.md)\n');
  const misses = JSON.parse((await checkLinks(dir)).stdout) as { outside?: boolean }[];
  expect(misses).toHaveLength(1);
  expect(misses[0]).not.toHaveProperty('outside');
});
