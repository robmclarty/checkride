# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.28.4] - 2026-12-31

0.28.3 never reached npm: a test that failed only under CI stopped it from
being published. Coming from 0.28.2 or earlier on npm, read the 0.28.3 notes
before moving the pin, "Not additive" under Contract above all.

### Fixed

- **Under Cursor, `protect` again denies a write that reaches a baseline or
  `.check` through a symlink after `..`.** 0.28.3 let one through where the
  part before `..` was missing, a file or another symlink, as in
  `missing/../alias.json`. An editor that tidies such a path before it writes
  would have changed the baseline. If 0.28.3 wrote the hook as a script, run
  `checkride hooks add protect` again.

### Internal

- The end-to-end tests for a preset package under Yarn's Plug'n'Play let Yarn
  create a lockfile under CI, where it refuses to by default.

## [0.28.3] - 2026-12-31

This release changes a surface: read "Not additive" under Contract before
moving the pin. It undoes part of 0.28.2, which refused more symlinks than it
had to. If you skipped that version, read its notes too.

### Fixed

- **A symlink that stays inside the repo works again.** 0.28.2 refused every
  symlink on the way to a file it writes. Where `AGENTS.md` links to
  `CLAUDE.md`, or `.claude` or `.cursor/skills` to another folder of the repo,
  `init`, `agent-setup` and `hooks` stopped with exit 2, and where `.check` is
  a link, so did every run. checkride now writes the file a link names and
  leaves the link in place. If 0.28.2 wrote the `dirty` hook in a repo whose
  `.check` is a link, run `checkride hooks add dirty` again: that hook marks no
  edits there, so the stop gate would let every turn end unchecked.
- **A baseline that is a symlink is updated in the file it names.** 0.28.2
  stopped a green run with exit 2 when it had entries to prune there. Earlier
  releases put a copy in the link's place and left the file it named out of
  date.
- **A linked `.check` keeps the repo's tracked files safe.** This covers
  reports, the `dirty` marker and the files `snippets` and `smoke` generate,
  even if the directory name differs in case. The gate blocks if the edit
  hook lacks permission to create the marker. Refresh an installed hook
  with `checkride hooks add dirty`.
- **`smoke` checks the package it runs in.** If `.check` links to another
  directory, a working copy of the same package there can no longer hide
  a broken import or `require`.
- **A suite can't borrow another suite's baseline through a link.** A run
  stops before masking findings or replacing the file. `recover --exact`
  also checks the link's destination for uncommitted work before writing.
- **Setup checks the whole set of files for collisions.** A link could
  make `init` or `agent-setup` append instructions to `package.json`, or
  make two Cursor skills overwrite each other.
- **A preset package loads again under Yarn's Plug'n'Play.** 0.28.2 looked for
  one only in `node_modules`, which Yarn doesn't write there, so a config with
  `"extends": "@acme/preset"` stopped every run with exit 2. The preset is now
  read from the archive Yarn keeps it in, by default in your home folder. Only
  a process Yarn starts can find it, so run `yarn checkride`. Started another
  way, checkride exits 2 and says to run it like that. A folder named
  `*.zip` outside the repo doesn't count as an archive. A relative preset
  in a different workspace uses that workspace's dependencies.
- **A config that is a symlink finds its relative `extends` beside the link
  again.** 0.28.2 looked for them beside the file the link names.
- **Under Cursor, `protect` guards a baseline or a `.check` that is a
  symlink.** The hook has let an agent edit either one since 0.10.0 added it.
  It now goes by each name a path has as its symlinks are followed, and
  refuses a write to the file the root baseline leads to as well, even
  where `..` follows a linked directory. In a repo that runs checkride
  through a package manager the hook is a script, so run
  `checkride hooks add protect` there to replace the old one.
- **Under Claude Code, `protect` guards the file a linked baseline leads to.**
  Its deny rules go by the baseline's name, so an agent could edit that file
  directly. `init`, `agent-setup` and `hooks add protect` now write one more
  rule that names it, such as `Edit(/config/quality.json)`. In a repo that's
  already set up, run `checkride hooks add protect` to get it, and again
  whenever you point the link at another file.

### Contract

#### Not additive

- A config that is a symlink finds its relative `extends` beside the link, and
  not beside the file it names, where 0.28.2 looked.

#### Additive

- A path checkride writes can hold a symlink that stays inside the work tree,
  the output directory's own path included. These still stop a command with
  exit 2: a symlink that leads out of the work tree, into its `.git` or to
  nothing; one that makes two of the files being written the same file; any
  below the output directory; and any on the way to an output directory outside
  the work tree. Where `.check` is a symlink, a run also stops before it clears
  or replaces a file that git tracks. If git can't list the files there, the run
  goes by the last summary's `artifacts`, as it does for `--out`, and lists its
  own there. A report inside a nested repository below that directory or
  a check that redirects the link also stops the run. A built-in check
  fails if it would replace a tracked scratch file.
- Under Yarn's Plug'n'Play a preset package is read from the archive Yarn keeps
  it in, inside the work tree or not. Every other preset stays inside it.
- `checkride protect` and Cursor's generated script deny a write that reaches a
  baseline or `.check` through a symlink, and one to the file a baseline at the
  project's root leads to.
- Setup writes a `permissions.deny` rule for Claude Code that names the file a
  baseline at the project's root leads to, where that is a symlink. It lists
  the extra rules it added in `.claude/checkride-protect.json`. Commit that
  file with the settings. `hooks remove protect` removes the record and the
  rules it lists for current links, leaving rules the project already had.

### Internal

- The docs say where to start Claude Code. It reads the hooks and the `protect`
  rules only from the folder a session starts in, so one started in a subfolder
  has neither.
- The docs name the shell commands that Claude Code's deny rules stop, and the
  ones that still get through. They used to say that none were stopped.
- The interrupt test publishes each child's pid by rename, so it can no longer
  read an empty file as pid 0.

## [0.28.2] - 2026-12-31

This release changes a surface: read "Not additive" under Contract before
moving the pin.

### Security

- Configs, preset manifests, detection markers, pin discovery and static
  checks now resolve repo inputs inside their work tree. An unreadable
  config can no longer clear a check for `--static-only`. Run both review
  passes inside a sandbox.
- `triage`, `qa` and `findingsFor` read reports only from inside the output
  directory. A summary can no longer point them at a file elsewhere, by
  name or through a symlink.
- Setup, generated hooks, scratch files and reports refuse redirected writes.
  A shared `--out` directory can hold other files without letting a check
  clear them by name. Atomic writes use a new, unpredictable temporary file
  and preserve existing file permissions subject to the process umask.
- Standalone releases verify each binary archive against the release
  workflow, source tag and commit before attaching it or publishing its
  checksum. A failed verification leaves the workflow red.
- On a host with no standalone binary, a generated mise scaffold pins the
  same Node release the security suite audits. The dependency audit guidance
  limits advisory exceptions to projects that have applied and verified the
  matching patches.

### Fixed

- A local target's hook runs the owning config's preflight from the owning
  root. A wrapper that exits successfully can no longer hide a fresh red
  summary or one that ran no checks.
- An unexplained audit failure, invalid severity or malformed count leaves
  the dependency check unverified. An interrupted fallow process cannot
  pass on the strength of a report it printed before it stopped.
- Moving baseline entries writes and verifies their new copies before
  cleaning up the originals. Capture and recovery check for intervening
  changes before overwriting a file.
- A check that runs `vitest` or `jest` in another slot writes its report
  under that slot's name. It wrote `test.json`, the file the `test` check's
  own report uses.
- The `snippets` check clears only the snippets it generated. It emptied its
  whole scratch directory on every run.
- A `go.work` that names a module by an absolute path is read, so a tool that
  module declares is found and `--changed` narrows there.

### Contract

#### Not additive

- Unsafe input and output paths now stop a command with exit 2. An input is
  unsafe when it leads outside the work tree, and an output when its path
  holds a symlink, as a linked `AGENTS.md` or `.check` does. `gate.preflight`
  has to name a regular file in the repo, with no symlink in its path. Keep
  package presets inside the work tree. Use a fresh output directory when a
  previous version left reports there without an inventory. Rerun `hooks add`
  or `agent-setup` to refresh existing hooks.
- The gate blocks on a fresh failed or empty run even when the script exits
  0. A script with no fresh summary still supplies its own exit status.

#### Additive

- A run writing outside its suite's usual output directory can add
  `artifacts` to the version 1 summary. It lists the reports checkride can
  still identify, including those left untouched by a partial run.

## [0.28.1] - 2026-12-30

This release changes a surface: read "Not additive" under Contract before
moving the pin.

### Fixed

- **Checks run in a repo that uses yarn's Plug'n'Play.** Every run there has
  stopped with `checkride: Method not implemented.` and exit 2 since 0.9.3.
  Plug'n'Play is how yarn 2 and later install unless `.yarnrc.yml` sets another
  `nodeLinker`. It gives each process an `fs` of yarn's own, where an open file
  has no working `sync()`, and checkride called that to flush each file it
  writes to `.check/`. The files are flushed as before, by a call yarn has.
- **In a bun repo, a red stop gate names a triage command that runs.** It named
  `bun exec checkride triage`, and `bun exec` runs a shell command, which finds
  no checkride in the repo. It now names `bunx --no-install checkride triage`.
- **A red stop gate blocks in a yarn 1 repo.** yarn 1 prints lines of its own
  above and below a command's output, so what the gate printed wasn't the JSON
  a harness reads, and Claude Code let the turn end on a red check. The gate
  script now calls `yarn run --silent checkride gate`, which later yarns take
  too. To repair a gate, run `checkride hooks add gate` again.
- **`init --baseline` in a local target's directory grandfathers what a run
  reports.** It took the directory for a repo of its own, so `web/` got an
  entry named `lint` where a run reads `web:lint`, and the check stayed red.
  Beside an included file it wrote a `checkride.baseline.json` that no run
  opens. It now captures the checks of the targets the directory holds, in the
  files a run reads. What an earlier `init --baseline` left there is read by
  nothing, and can be deleted.
- **`init`, `agent-setup` and `hooks` work in a local target that lists its
  files.** They took the globs in its `include` for configs to read, so each
  stopped with exit 2 and `includes **/*.sh/checkride.config.json, which is
  missing`.
- **The stanza and the hooks written there run checkride as the repo does.**
  `init`, `agent-setup` and `hooks` looked for a package manager and a
  `mise.toml` in that directory alone. In an npm, yarn or bun workspace they
  named pnpm, and with no `package.json` there a bare `checkride`, so the stop
  gate could stand down without running a check. They now read up to the
  repo's root. To repair a gate, run `checkride hooks add gate` there again.
- **The stanza lists the checks a run there runs.** `init` and `agent-setup`
  named `lint` and `links` in a directory whose run checks `web:lint` alone.
- **`init` names only the targets a repo could add.** Inside a local target it
  also named the ones the repo declares already, and ones of that target's own
  language, which the root's config refuses.
- **`init` no longer offers to scaffold over a local target.** Where a bash
  target's `include` picks out files `init` doesn't know, `*.zsh` for one, it
  saw no project there, and `--force` would have written a TypeScript one.

### Contract

#### Not additive

- `agent-setup`, `hooks add`, and `init` in a directory that holds a config
  look above it for the config that claims it, as a run does. One that
  declares a local target or an included file and can't be loaded is exit 2,
  with nothing written, where none of them read it before.

#### Additive

- `init` and `agent-setup` say on stderr which config they found, in the line
  the other commands write, which reads `reading the checks of <targets>`.

## [0.28.0] - 2026-12-30

This release carries changes that are not additive: read "Not additive" under
Contract before moving the pin.

### Added

- **fallow 4 works.** Its reports are read, and each check runs the commands
  it renamed: `fallow duplication` for `dupes`, and for `dead` the dead-code
  and architecture analyses together, since cycles and boundary violations
  moved into the second. checkride goes by the release a repo installed, so
  one on fallow 3 runs what it always has, and `checkride.baseline.json` holds
  under either. To move, run `pnpm add -D fallow@4`, then
  `pnpm exec fallow migrate v4 --write`. An entry whose own `args` name
  `fallow dead-code` needs `--only-analyses dead-code,architecture` in its
  place, or it no longer sees a cycle.

### Changed

- **The scaffold's tool pins move to current releases.** `checkride init` now
  writes typescript 7.1.2, @types/node 22.20.8, oxlint 1.100.0,
  oxlint-tsgolint 7.1.2000, fallow 4.1.0, markdownlint-cli2 0.25.0 and
  ast-grep 0.51.4, in a `mise.toml` too. Its `fallow.toml` takes fallow 4's
  rule names, which fallow 3.59 and later read as well. An existing repo keeps
  its own pins. After a bump `lint` can turn red: `prefer-optional-chain`,
  which the scaffold turns on, now reports `x === null || !x.ok()`.
- The `qa` reader says how many findings `health` has, where it called each
  one a function: a stylesheet's or an untested file's is counted beside them.

### Fixed

#### A run that was green and shouldn't have been

- **A word that belongs to no flag is refused.** `checkride --only lint types`,
  its list cut short by a space, ran `lint` alone and was green. It is now exit
  2, as is a stray word after `fix`, `doctor`, `init` or `agent-setup`. A flag
  after a bare `--` is read, so `pnpm check -- --only lint` narrows the run.
- **A check that fails keeps its baseline keys.** A syntax error hides every
  other finding in its file from a linter. The ratchet took those for fixed,
  so they came back as new debt once the error was gone. A check now prunes
  only on a run it passes, and fallow keeps the keys of a file it couldn't
  read whole.
- **A tool that a signal killed is never masked.** pnpm, yarn 1 and a shell
  turn a killed tool into an ordinary failure. When what it had printed was
  all grandfathered, the check passed and the rest of its keys were pruned.
- **One crate's clippy lint no longer hides another's.** cargo checks no crate
  that depends on one with an error, which `-D warnings` makes of every lint.
  A baseline that held a library's lints passed new ones in the crates that use
  it. clippy now runs under `-W warnings`, so cargo reaches every crate, and
  its report fails the check.
- **A cspell run that skipped a file isn't masked.** cspell names a file, a
  config or a dictionary it couldn't read on stderr alone, and under
  `failFast` it stops at the first file with a finding.
- **A warning that oxlint's config makes fail is a finding.** With
  `denyWarnings` or `maxWarnings` set there, a new warning failed oxlint and
  the baseline still passed the check.
- **A project whose content mapper failed isn't masked.** tsc 7.1 can check the
  TypeScript inside a `.vue` file, say, through a package its tsconfig names
  (`contentMappers`, under `--runExternalCode`). Where that package fails on a
  file, or reports an error in one, tsc type-checks nothing in the project, and
  a baseline passed the run without a word.
- **fallow's own gates fail the check.** A file it couldn't parse under
  `failOnParseError`, a coverage gap at `error`, a CSS rule at `error` under
  `health --css` and a score below its floor each failed fallow and passed
  here.
- **A fallow run that timed out is red,** whatever report it had printed.
- **Three findings the baseline missed.** A match of an ast-grep rule with no
  `message`, a script shellcheck couldn't open, and any finding of a tool run
  through a package script of the tool's own name, which hides its flags.
- **A Go, Rust, Python, Terraform or Odin root runs every check it lists.** A
  top-level entry for a slot the language's pack doesn't fill was dropped
  without a word.
- **The repo's own config beats a preset once targets are declared.** `false`
  or a `timeout` for a slot whose tool a preset picks had no effect, and a
  base preset beat the one that extends it.
- **yarn runs the tool, not a script of its name.** `yarn cspell` prefers a
  package script called `cspell`, whatever that checks.
- **`--static-only` runs the tools of a package under a Yarn PnP root,** or its
  pnpm linker. It took them for not installed and skipped their checks.
- **npm passes a script its flags.** `npm run api --strict` keeps them for
  itself without a `--` first.
- **A pin in `mise.toml` is read past any TOML string.** An escaped quote in
  a task could hide every later pin, and a script held in `'''` could declare
  one. `golang` and `cargo-nextest` count as the pins mise takes them for.
- **Version files are read as their tools read them.** A comment in
  `.nvmrc` or `.terraform-version` hid the pin, and
  `rust-toolchain` wins over `rust-toolchain.toml`, as it does in rustup.
- **A check turns on under more of the names its tool reads:** ESLint's and
  Jest's config as `.mts` or `.cts`; `.oxlintrc.jsonc`, `oxlint.config.ts` and
  `oxlint.config.mts`; `.fallowrc.json`, `.fallowrc.jsonc` and `.fallow.toml`;
  `.knip.jsonc`, `knip.ts` and `knip.js`; prettier's in every TypeScript form;
  `vitest.config.cts` and `.cjs`; `vale.ini`; `stryker.config.js` and `.cjs`,
  and `stryker.conf.mjs` and `.cjs`; and cspell's as JSONC, YAML, TOML,
  JavaScript or TypeScript, with a leading dot or without.
- **`links` reads Markdown as Markdown.** It missed a link whose text wraps a
  line or holds brackets or an image, and everything after a fence that opens
  a list item.
- **`pack` checks the manifest pnpm publishes,** `publishConfig` and its
  `directory` included.
- **`snippets` keeps two documents apart** whose names differ only in
  punctuation, or aren't Latin. One's snippets overwrote the other's.
- **A target's `exclude` takes a folder as `vendor/`,** and its globs take a
  path as `./a.sh`. Each matched nothing. A script whose name opens with `-`
  reached its tool as a flag.
- **`--changed` sees into a submodule.** git names one by its path alone, so a
  target or a Go module inside it read as unchanged.
- **A `timeout` that isn't a number is refused.** `"30s"` ran the check with no
  limit. A check that gives no command is now a warning, by name.

#### A run that was red and shouldn't have been

- **A baseline key leaves out a line its message names.** ruff's `from line 8`
  and the like made old debt new whenever something above it moved. A red run
  shows each such finding whole, on stderr and in the digest.
- **Six kinds of fallow finding key on what they name,** a duplicate export
  alias, a dependency override and a low-signal test among them, where they
  keyed on a position.
- **`smoke` passes sound packages.** It failed one that prints as it loads,
  exports a stylesheet or types beside its module, passes on a type as tsc
  writes it, or gives a `main` without an extension. One that leaves a timer
  running no longer holds it to the timeout. It stops looking for a name passed
  on from another package or a `#` import, which may be a type.
- **`links` ignores what a fence holds** in a CRLF file, a nested list or a
  quote.
- **`pack` finds a `main` or `types` with no extension,** or one that names a
  directory.
- **`schema` finds the files beside a schema whose `$id` is relative,** and
  takes two files that refer to each other, which it refused or crashed on.
- **`snippets` compiles where the tsconfig sets `baseUrl` with `paths`,** or
  maps aliases there and not the package.
- **An Odin warning is one wherever it sits,** so a deprecated call no longer
  gates as an error.
- **staticcheck's keys hold when the repo is entered through a symlink.**
- **A folder outside git is known as one whatever language git speaks.** Where
  git's messages are translated, `schema` and `unclaimed` failed there, and a
  bash target stopped the run.
- **A local target's root may be spelled `web/`.** Run from inside it,
  checkride took its file for a repo's own config.
- **A file that opens with a byte order mark is read:** `package.json`, a
  config and a baseline, as npm reads one.
- **`security` reads `--audit-level high` in two words.**
- **A lone `.markdownlint-cli2.json` no longer turns `docs` on,** since
  markdownlint-cli2 never reads it.
- **An opt-in custom check with no `detect` file stays out of the default
  run,** where it showed as skipped.

#### The baseline

- **`checkride baseline` keeps what it didn't look at.** A capture dropped the
  entry of a check that skipped itself and of an opt-in check. Both keep it,
  and stderr says so.
- **Two narrowed captures at once keep both results.** The second to finish
  wrote back the file it had read before its checks ran.
- **`recover` and the red-run hint find more history:** a checkride root below
  the git root, both sides of a merge, and a repo with `log.showSignature` set.
  `recover` also takes a sha of digits alone, says when no committed copy can
  be read, and refuses `--exact` over a file git doesn't track whatever
  `status.showUntrackedFiles` says.
- **A lone baseline that can't be parsed can be recaptured where targets are
  declared,** as it can where none are.
- **`baseline diff` and `recover` print control characters escaped.**
- **`--changed` says why git refused a repository,** where it blamed the ref.

#### The gate, `triage` and `qa`

- **`triage` and `qa` find the repo from inside a local target,** as the other
  commands do. `triage` said there that the repo had no `check` script, and to
  run `checkride init`.
- **`triage` and `qa` refuse a second word.** `triage . lint` read the whole
  repo, as if `lint` had narrowed it.
- **Removing the `dirty` hook puts the gate back on every turn.** The gate
  script kept waiting for an edit marker that nothing made any more. Adding
  `dirty` later now guards a gate that was already there.
- **Hooks installed in a local target work.** The gate looked for the edit
  marker and for Cursor's hooks at the repo's root, and a broken config there
  answered outside the harness's protocol.
- **The edit guard reads a shell line better.** It denied reads such as
  `tee copy.json < .check/summary.json`, and allowed writes such as
  `cp x checkride.baseline.json 2>/dev/null`.
- **The gate doesn't wait on what the check script leaves behind,** a dev
  server, say, past two seconds.
- **The gate says what is missing.** A launcher that isn't on the hook's `PATH`
  is named, and a misspelled script inside `check` no longer reads as a repo
  with no `check` script.
- **`hooks` leaves a settings file alone when it has nothing to change,** and
  `hooks add protect` knows a hook that pins checkride's version.
- **`triage` explains this run, not an earlier one.** It listed an old red's
  failures for a check script that failed before checkride ran, called a green
  exit over failed checks a pass, and had narrow and full runs the wrong way
  round.
- **`triage` says when it stopped the gate itself,** at its 20-minute limit,
  and one long line no longer breaks the size it holds its report to.
- **`qa` places every finding it lists,** cycles and boundaries included, counts
  functions over the unit size, and says why a check sat out.
- **The skills' own readers read `CHECKRIDE_SUITE`** and refuse an unknown flag,
  as `checkride triage` and `checkride qa` do.

#### `init` and `doctor`

- **A second `init` leaves its own hook scripts alone.** It took them for the
  repo's shell scripts and declared a bash target for them.
- **`init` stops before it writes anything** when `package.json` can't be
  parsed or isn't an object.
- **`init --add` leaves a slot that another tool fills,** and a name that
  scaffolds nothing is exit 2.
- **`init` and `target add` keep a JSON file's indentation and line endings.**
- **`init` says which failing checks it left on,** and when the repo's own
  `check` script doesn't run checkride.
- **A new project's name works in its language.** `2048-game` and
  `@scope/app` scaffold green, and a name Go or Rust can't take is exit 2.
- **`doctor` reads the whole of `engines`,** upper bounds too, needs no `which`
  program, finds a workspace's install above the package and one Yarn's pnpm
  linker wrote, looks for a target's command where it runs, gives the reason a
  check is off, and leaves no `.check/` behind. `runDoctor` given a `cwd` asks
  each tool its version from there, where a `packageManager` pin decides which
  copy answers.
- **`target add` declares only the target asked for** where an included file
  already declares the repo's, and leaves off the terraform checks an outer
  root already runs.
- **`target add` refuses inside a local target,** and says where to run it. It
  wrote the new target to that target's own file, which the next run refused.
- **`init` leaves a local target's file alone,** and names the targets it found.
  It declared them in that file, which the next run refused.

#### Stopping a run

- **An interrupted `gate` or `triage` leaves no check running.** It could kill
  the run just before that run had stopped a check that ignores SIGTERM.
- **A stopped check's child meets its SIGKILL** though the check has exited.
- **A run a signal ended leaves no temp file in `.check/`.**

#### Reports

- **A fallow too new to read gets advice that helps.** checkride told that
  repo to upgrade fallow. It now says to pin `fallow@4`.
- **A `--bail` run lists what it never reached,** each as skipped with
  `not reached: --bail stopped at <check>`.
- **A built-in that timed out says so,** as any check does.
- **A JSON report is read with pnpm's or yarn's closing line after it.**
- **The digest counts findings, not keys,** shows the error of a Go dependency
  that didn't build, and lists each hanging Go test.
- **A check writes the files of its own slot.** `"format": "biome"` wrote
  `lint.json`, over the lint check's.
- **`links.json` lists its findings in one order** from run to run.
- **Dropping a target removes its files in folders too.**
- **A step summary keeps a check's name in its cell** when the name holds a `|`.
- **`runChecks` given one config object for two repos** reads each one's own
  local files, where the second took the first's.
- **go build's `too many errors` is no finding** in `checkride/findings`.

### Security

- **The standalone binary embeds Node 26.15.1,** up from 26.13.0, with the fixes
  of the two security releases between them. A new Go project's `mise.toml`
  pins Go 1.27.5, past three.
- **A target can't lead out of the repo through a symlink.** A root that did,
  or a script linked from elsewhere, was checked and, under `fix`, rewritten.
- **A check's name can't lead out of the output directory.** `../notes` wrote
  its raw files beside it.
- **`--static-only` skips more that runs the repo's code:** an entry whose args
  drop `exec`, so that a package script stands in for the tool, a rumdl
  code-block tool, oxlint's plugins in an `.oxlintrc.jsonc` or above the target
  and its `typeAware`, and a cspell reporter that is a script.
- **An empty `PATH` entry never runs a file from the checkout.**

### Contract

#### Not additive

- Refused with exit 2, where each ran before: a word no flag takes, after a run,
  `fix`, `doctor`, `init` or `agent-setup`, which a tool that appends file
  names, such as lint-staged, passes; a second word after `triage` or `qa`,
  which take the repo's path alone; `target add` typed inside a local target; a
  `timeout` that isn't a number of seconds, 0 or more; a check name with a `..`
  segment; a target root that links out of the repo; a top-level custom check
  with the name of a target's own; `use`, `command`, `args`, `changedArgs`,
  `fixArgs`, `detect`, `checks`, `requirePins` or `note` of the wrong type, and
  an empty `command`; `--hook` beside `--no-hook`; a flag of `init`'s given to
  `agent-setup`; a name in `init --add` that scaffolds nothing; a project name
  its language can't take; and, under `init` and `agent-setup`, a `package.json`
  that holds no object.
- A repo that was green can turn red, since each check under "A run that was
  green and shouldn't have been" now says what it found. The likeliest are
  `links`, a check a `go.mod` or `Cargo.toml` root lists, an oxlint warning
  under `denyWarnings`, and a slot whose config file wasn't detected.
- The rust pack runs clippy under `-W warnings`, not `-D warnings`. A lint
  fails the check with `exit_code: 0` and a `reason`, and is a `warning` in the
  report. A Rust repo with a clippy baseline can find lints in crates no run had
  reached.
- No baseline masks a clippy run that stopped at an error. For a lint the code
  or `Cargo.toml` sets to `deny` or `forbid`, set it to `warn`, which still
  fails the check. For a custom check named `clippy` under `-D warnings`, use
  `-W warnings`, under which its report decides, as the pack's does.
- `doctor` can exit 1 where it exited 0: on a Node or pnpm outside `engines`,
  and on a `package.json` that doesn't parse.
- Baseline keys change form. A place a message names is written `…`, and six
  fallow categories key on a name. An older baseline still masks what it did.
  The file takes `…` at the next ratchet or full capture, and fallow's six at
  the next full capture alone. `baseline diff` reads those six as added and
  removed, so its `--fail-on-added` exits 1 on the change that captures them.
- In an npm repo, a flag after the script's name in a `pnpm run` entry goes to
  the script, as it does under pnpm. One of npm's own, such as `--if-present`,
  goes before the name.
- A check that failed prunes none of its keys. A fix made while it's red is
  pruned by the next full run it passes.
- `baseline` keeps an opt-in check's entry, and a self-skipped one's, where a
  full capture dropped both.
- `--static-only` skips the checks named under Security.
- `gate` on a config above its target that can't be read answers in the
  harness's protocol, where it was exit 2.
- `triage` and `qa` typed inside a local target, or given one as their path,
  report on the whole repo, where they read that directory alone. A config
  above it that can't be loaded is exit 2.
- `init` typed in a local target's directory declares no targets, and names the
  ones it found.
- The structural rules `init` scaffolds catch forms they missed: a re-export,
  `import()`, a class expression, a barrel's top-level call. A repo that has
  them keeps its copies.
- Hooks written by an earlier release keep their old scripts until
  `checkride hooks add` or `agent-setup` runs again.

#### Additive

- A fallow 4 report keys as fallow 3's does. A finding's `rule` in
  `checkride/findings` is the name fallow 4's config takes, `unused-export`,
  where fallow 3's is its report's category, `unused_exports`.
- The exported `Adapter` type has an optional `fromMajor`, the arguments a row
  runs from a later major of its tool on.
- `summary.json` holds an entry for each check a `--bail` run never reached.
- A check no baseline could mask, since its tool stopped short, lists the
  findings the baseline doesn't hold in `new` and `new_count`. tsc's doesn't.
- A `--config`, `package.json` or baseline may open with a byte order mark.
- `checkride/findings` gives a fallow finding its `severity`, and a place for
  an unlisted dependency and a duplicate export, and reads oxlint's config
  where `repoRoot` is given. It reads a content mapper's own error in tsc's
  output as a finding, under the mapper's code, such as `vue2304`.

### Internal

- `pnpm check --suite security` asks for advisories on the npm packages, the
  tools `mise.toml` pins and the Actions the workflows use, and reads the
  workflows with zizmor. CI runs it weekly. `docs/suites.md` describes it, for
  a repo that wants the same.
- The publish workflow installs its tools from no cache, since another run can
  write one. The release workflow's `contents: write` goes to the one job that
  needs it.
- The dependency audit has no advisory left but two whose fix the repo patches
  in itself. cross-spawn and semver cleared with a re-resolve. tar, katex and
  minimatch took an override, each to a release its parent doesn't ask for yet.
  None of them ships: the package has no runtime dependencies.
- The toolchains the end-to-end tests run on move past 16 advisories, three of
  them critical: Python 3.14.11, uv 0.13.17 and OpenTofu 1.13.13. So do the
  examples that pinned a release with one, to fallow 3.44.0 and to vale 3.25.1
  on tar 8.
- The `dal-boundaries` example's policy passes on the fallow it now pins. Since
  3.31 fallow judges an import through a barrel by the file behind it, so the
  app's use of each domain's `index.ts` failed. `publicFiles` now names those
  files as the way in.
- The dev tools move to their current releases, the scaffold's among them, and
  so do the pins of the tools it doesn't write: prettier 3.10.3, biome 2.6.12,
  jest 30.5.2, eslint 10.17.0, knip 6.59.0, stryker 10.3.0 and
  `@arethetypeswrong/cli` 0.18.6. The examples stay on fallow 3. stryker runs on
  TypeScript 7 as it is since 10.2.0, so its config drops the way round that.
- Helpers that were written out several times now live once: a file read as
  text, an error's message, a parsed JSON object, a semver range, the directory
  a check runs in, and whether one path holds another. `semver.ts` reads
  `engines` as npm does.
- The conformance suite has no promise left that is expected to fail.
- CI uploads the `.check/` report again: `upload-artifact` leaves out a
  dot-directory unless told, here and in the workflows the docs give. The step
  that prints a failing check's output reads its JSON report too, and a release
  can't publish a short `SHA256SUMS`.
- The end-to-end tests spawn the Node they run on, and the rule that holds that
  covers the helper they use.
- The docs no longer speak of 1.x as if it were out. `SECURITY.md` says the
  latest release gets fixes, and `docs/reliability.md` and the site say to pin a
  0.x release exactly.
- The Go scaffold's template is no longer named `go.mod`. GitHub's dependency
  scan reads each file of that name, and failed over its placeholder. `init`
  writes the same `go.mod`.
- `pnpm mutation` starts where the `node` on `PATH` is a mise shim. mise refused
  the sandbox's copy of `mise.toml`, so each test that spawned a package manager
  there failed, and no mutant ran.

## [0.27.6] - 2026-12-26

### Fixed

- **A raw file keeps output that isn't UTF-8.** Each stream was decoded and
  the text written back, so `caf\xE9` reached `.check/<slot>.stdout.txt` with
  the three bytes of U+FFFD in place of `E9`. The file, a JSON `outputFile`
  included, now holds the bytes the tool printed, so it may hold some that a
  strict UTF-8 reader refuses. Parsers and the report read the same text as
  before.
- **An `outputFile` in a folder works.** `"outputFile": "reports/lint.json"`
  ended the run with exit 2 and no `summary.json`, because nothing made
  `reports/`. The run now makes it.
- **A check no longer deletes another check's `outputFile`.** Each check
  clears `<its name>.json` as it starts, so `licenses` deleted the
  `licenses.json` that `audit` had just written and the summary still named.
  A file that an earlier check of the run declared is now left alone.
- **A check that something killed says so.** One the system stopped for
  memory had `exit_code: -1` and, unless it wrote to stderr, no `reason`. The
  `reason` is now `killed by SIGKILL`, followed by its last stderr line, when
  it wrote one.
- **`checkride constructor` is an unknown command.** Every JavaScript object
  has something of that name, so the lookup found it, and the run ended in a
  stack trace and exit 1, which means that a check failed. It now exits 2, as
  any other unknown command does.

### Internal

- A conformance suite, `pnpm test:conformance`, runs a checkride executable
  from outside and holds it to what `docs/contract.md` promises. Promises it
  doesn't keep yet are written down as tests that are expected to fail.
- CI no longer runs macOS on Node 24. macOS keeps the supported floor and
  Node 26, and Linux keeps all three.
- A new workflow re-runs CI and Release jobs that GitHub cancelled for want of
  a runner. One left 0.27.5's release without its darwin-arm64 binary for a day.
- Several tests that failed on a loaded machine no longer depend on its speed.

## [0.27.5] - 2026-12-23

The CLI is unchanged from 0.27.4.

### Internal

- The README now gives the commands for a new project, after the ones for an
  existing repo, and says to skip `pnpm init` there. A project fresh from
  `pnpm init` that followed the existing-repo commands went green with one of
  eight checks run, since `init` found no tools to adopt.
- The Rust example commits its `Cargo.lock`. The `target/` a Cargo run leaves
  in an example is now gitignored, and the end-to-end test no longer copies it.

## [0.27.4] - 2026-12-20

This release changes a surface: read "Not additive" under Contract before
moving the pin.

### Changed

- **The terminal shows where the time goes.** Each check keeps a row with
  a bar showing elapsed time. The bars share a scale that starts from the
  previous run's timings when available and grows with the longest check.
  A strip groups the checks by wave. When space allows, the board keeps a
  failure in view while the remaining checks run.

### Contract

#### Not additive

- The default interactive board replaces the timed wave headings and
  results in completion order with a chart in check order. The final chart
  stays in the terminal, followed by failure details, skip reasons and other
  notes. Use `--progress log` to print results as checks finish. Pipes, CI,
  `TERM=dumb` and `--json` keep their existing output.

### Internal

- The README opens with a 15-second demo of a red run turning green, as a
  GIF linked to an MP4.
- The spec records a 1.0 readiness audit against 0.27.3.

## [0.27.3] - 2026-12-13

### Fixed

- **A fatal signal that arrives twice no longer orphans a check.** The run used to stop listening after the first SIGINT, SIGTERM, SIGHUP or SIGQUIT, so a second one arriving while it was stopping its checks killed it outright and left them running. pnpm 11.17 sends a script each stop twice (it keeps the script in its own process group and also passes the signal on), so `pnpm run check`, `checkride gate` and `checkride triage` could all leave a check behind on Ctrl-C or a harness kill. A repeat within 500 ms now counts as the same stop. A later one, an impatient second Ctrl-C, still ends the run at once, but SIGKILLs every running check first. This was the cause of the macOS CI failure 0.27.2 instrumented.

## [0.27.2] - 2026-12-13

### Internal

- The end-to-end test that SIGTERM to `checkride triage` stops the run it started, and that run's check, now reports the surviving check's process state (state, parent, process group) when it fails, since the race it guards has failed twice on macOS CI and never locally. No change to the package.

## [0.27.1] - 2026-12-13

This release changes a surface: read "Not additive" under Contract before
moving the pin.

### Changed

- **The terminal board fits any window.** 0.27.0's board listed every check,
  so a run with more checks than the window had rows (20 checks need 22)
  quietly fell back to the log. The board now holds only the checks running
  now, counting their time, and a progress line, `19/20 · 38s`. Each status
  line, and what the check found, prints above it for good as the check
  settles. A board that still outgrows the window shows the rows that fit and
  `… N more`.
- **The board shows the waves.** A run of more than one wave heads each
  wave's results with a light rule, `── wave 2 ───── 1.42s`, its time set in
  the column the check times end in. The rule counts up in place as the wave
  runs and settles on the wave's whole time, so a reader sees what each
  barrier cost. The progress line opens with a bar of one segment per
  wave and the wave running, `▰▰▰▰▰▰▱ wave 7 · 19/20 · 38s`. A `--bail` run,
  which takes its checks one at a time, shows neither.
- **The board times in seconds and recedes what's secondary.** Its status
  lines read `1.42s`, two places so the decimal points line up, and a running
  check `3.0s`; the log keeps `ms`. Times, descriptions, rules and the
  progress line draw faint, so the marks and names stand out. `NO_COLOR` turns
  the styling off.
- **A status line's tag appears only when checkride chose the check.**
  `[detected: <file>]` and `[defaults]` still end the line, since they explain
  a check the config never named. `[config]`, `[custom]` and `[built-in]` are
  gone: the repo asked for those checks, or they always run, and the tag on
  nearly every line drowned out the description. `origin` and `detected_by` in
  the summary are unchanged, and `checkride doctor` still tags every row.

### Contract

#### Not additive

- A run's stderr status line no longer ends in `[config]`, `[custom]` or
  `[built-in]`. A script that parsed those tags reads `origin` from
  `.check/summary.json` instead, which carries every origin as before.

#### Additive

- On an interactive terminal, the board holds only the running checks and a
  progress line, settled checks print above it in seconds in the order they
  settle, each wave opens with a rule timed in place, and secondary text is faint
  unless `NO_COLOR` is set. The log every other stream reads is unchanged.
- `RunOptions.faint`, whether a programmatic run's board may draw faint text.

## [0.27.0] - 2026-12-13

### Changed

- **On a terminal, each check keeps one line.** A run whose stderr is an
  interactive terminal lists every selected check up front and changes each
  line's mark in place as the check waits (`·`), runs (`▸`, counting the
  seconds it has run) and settles (`✔`, `✘` or `○`). What a check found prints
  once beneath the list when the checks are done, in the list's order, and a
  check `--bail` never reached says `not run`. A pipe, a file, CI (`CI` set), `TERM=dumb`, a window too short for the list
  and a `--json` run keep the line-per-event log, so a gate, an agent and a CI
  log read the same output they did.

### Added

- **`--progress <auto|log>` and `CHECKRIDE_PROGRESS`.** `log` keeps the
  line-per-event log on a terminal too; `auto`, the default, draws the list
  where it can. Any other value is exit 2, and `fix` and `doctor` refuse the
  flag, as they do `--annotate` and `--summary`.

### Internal

- `CONTRIBUTING.md` no longer reads as if 1.0.0 had shipped: a breaking change is a minor bump while below 1.0.0.

### Contract

#### Additive

- The run flag `--progress <auto|log>` and its variable `CHECKRIDE_PROGRESS`.
- On an interactive terminal, a run's stderr draws the checks as a board
  updated in place. Every other stream reads as it did.

## [0.26.0] - 2026-12-12

This minor carries changes that are not additive: read "Not additive" under
Contract before moving the pin.

### Changed

- **The scaffold's tool pins move to current releases.** `checkride init` now
  writes oxlint 1.97.0 and oxlint-tsgolint 7.0.2009, fallow 3.55.0, vitest and
  `@vitest/coverage-v8` 5.1.2, cspell 10.7.0 and markdownlint-cli2 0.24.2. An
  existing repo keeps its own pins. fallow 3.55 writes its dead-code report
  under `schema_version` 12, which checkride reads as it read 11.
- **A check that writes more than 128 MB is stopped.** stdout and stderr
  together: past that the check is killed like one that timed out and recorded
  as failed with an `output exceeded 128 MB` note. A tool that printed without
  end used to crash checkride at about 512 MB, with no summary written and
  the other checks left running.
- **A check is done when its own process exits.** If something it started
  still holds its output open, a build daemon in a session of its own, say,
  checkride waits two seconds for the rest of the output and moves on with the
  check's own exit code. Before, the check waited on that process and was then
  recorded as timed out though it had passed, and with a process that never
  exited the run never ended.

### Fixed

- **`checkride | head` no longer kills the run.** A reader that closed stdout
  or stderr early made the next line written throw: the process died with
  exit 1, wrote nothing to `.check/`, and left its checks running. The run now
  finishes, writes its artifacts and exits by its verdict.
- **`--json` output over 64 KiB arrives whole on a pipe.** The process exited
  before a pipe had taken everything, so a large summary was cut off
  mid-string and didn't parse. This covers `baseline diff --json`,
  `doctor --json`, `triage` and `qa` as well.
- **A closed terminal reaps the checks.** SIGHUP and SIGQUIT are forwarded as
  SIGINT and SIGTERM were, so a closed terminal or a dropped SSH session no
  longer leaves every check in flight running.
- **A signal to `gate` or `triage` reaps the run it started.** A harness that
  killed a slow stop hook left the whole inner run going.
- **A check that throws no longer leaves the others running.** When one check
  failed in checkride's own code, a full disk or an output directory removed
  mid-run, the run exited 2 while the rest of its wave kept going. They are
  stopped first.
- **A `timeout` over 2,147,483 seconds is no cap.** It overflowed the timer
  and killed its check a millisecond in.
- **A baseline that changes during a run isn't written over.** The ratchet
  wrote back the copy it read before the checks ran, so a pull, a capture or a
  second run that changed the file in the meantime lost its changes. The run
  now leaves the file as it is and says
  `baseline: not ratcheted, because <file> changed while the run was going`.
- **A green gate keeps an edit marker that was touched during its run.** An
  edit that landed while the pipeline ran wasn't checked, and the green
  cleared the marker that said so, so the next `--if-dirty` gate ran nothing.
- **Two patterns that never finished.** A `schemas` or target glob with a run
  of `**/` segments, and a markdown line of unclosed `[`, each took minutes
  or longer in checks that run inside checkride and so have no timeout.
- **The gate script's message survives a preflight that prints a tab.** A
  control character in what a preflight printed made the hook's JSON body
  invalid, so Cursor dropped a block and Claude Code a stand-down notice.
- **Two writes of one file at once no longer collide.** They shared a temp
  file name, and the second rename failed.
- **A `git` call whose output outgrew its buffer says so,** where it reported
  a timeout, and a timeout names the limit that applied.
- `--help` lists `--summary` among the flags `fix` refuses, and `recover`
  among the commands that take `--config`.

### Security

- **An `outputFile` can't lead out of the output directory.** checkride
  deletes a check's `outputFile` before the check runs and writes it after,
  and took the config's value as it came, so `"outputFile": "../../x"`
  deleted and replaced a file outside the repo, under `--static-only` too. A
  value that is absolute or has a `..` segment is now a config error, exit 2,
  before anything runs.
- **`--static-only` never loads the repo's copy of `ajv`.** From npm, the
  `schema` check validates with libraries under the repo's `node_modules`,
  and a static run loaded them when they were there. A checkout that
  committed one, or aliased the name to another package, ran its code in the
  reader's process. The check is now skipped under `--static-only`, with
  `static-only: validates with libraries loaded from the repo's node_modules`
  on the run and on `doctor`'s row. The standalone binary validates with its
  bundled copies, so a static run from it still checks the rules.
- **`links` follows no link out of the repository.** It tested whether a
  link's target existed wherever the link led, so a README with
  `[a](../../etc/passwd)` got a different answer by whether the file was
  there, and the report said which paths exist on the machine. A link that
  leads outside the git work tree, by `..` or through a symlink, is now a
  finding with `"outside": true`, and nothing outside is looked at.
- **The edit guard matches its names in any case.** On a filesystem that
  ignores case, macOS's by default, `Checkride.Baseline.json` and
  `.CHECK/summary.json` open the files the guard protects, and both were
  allowed. Both forms of the guard now deny them.

### Contract

#### Additive

- SIGHUP and SIGQUIT reap the checks in flight and end the process by that
  signal, as SIGINT and SIGTERM do.
- The run's line `baseline: not ratcheted, because <file> changed while the
  run was going; the next full run prunes`.

#### Not additive

- Changed: an `outputFile` that is absolute, empty, or has a `.`, `..` or
  empty segment or a backslash is exit 2 where the run started before. A
  nested path inside the directory, `reports/lint.json`, still stands.
- Changed: a check whose output passes 128 MB fails with exit code -1 and the
  note above, where it ran on.
- Changed: a check whose process exited keeps that exit code when something
  it left behind holds its streams, where it was recorded as timed out.
- Changed: from npm, a `--static-only` run skips the `schema` check where the
  repo has its libraries installed, where it ran. The binary is unchanged.
- Changed: a markdown link that resolves outside the git work tree fails
  `links` where it passed while the target existed. A link to keep goes in
  the check's `allowlist`. `links.json` gains an optional `outside` on such
  an entry.
- Changed: the edit guard denies a baseline's or `.check/`'s name in another
  case, a suite's included (`checkride.Evals.baseline.json`), where it allowed
  them.

### Internal

- This repo's modules sit in six declared layers, as boundary zones in
  `fallow.toml` that the `dead` check holds, and `docs/deep-modules.md` shows
  how to do the same.
- A `keyframes.md` records the project's intent, and an `intent` check runs
  `keyframes check` on it.
- cspell skips test files and the code spans of markdown here.
- The dev tools move to their current releases: vitest and its coverage
  provider to 5.1.2, oxlint to 1.97.0 with oxlint-tsgolint 7.0.2009, fallow to
  3.55.0, cspell to 10.7.0 and markdownlint-cli2 to 0.24.2. None of them ships.
- A test holds the package to no runtime dependencies.
- The docs and the site catch up with 0.20.0 to 0.25.0: the install commands
  and pin policy, slot and parser counts, suites, local targets, the `gate`
  config key, and three new diagrams under `docs/diagrams/`.
- The e2e suite runs from a shell where `mise activate` is on. Tests spawn
  the Node they run on, never a `node` from `PATH`, a structural rule holds
  that, and the dev `mise.toml` pins the development Node, which CI's mise
  step leaves out so each job keeps its matrix Node.

## [0.25.0] - 2026-11-21

### Changed

- **A `lint` check that runs oxlint without `--type-aware` says so.** Where
  no `package.json` declares `oxlint-tsgolint`, the check drops the flag and
  runs plain oxlint, yet it still read "Oxlint, type-aware with
  oxlint-tsgolint" and passed, so a green run looked as if the type-aware
  rules had run. Its description now reads "Oxlint, without type-aware
  rules", in the run's output and in `summary.json`, and `doctor` prints a
  line beneath the `lint` row saying the rules are off and what turns them
  on. A check whose own `args` leave the flag out reads the same, and a
  `description` the config sets stands.
- **Declaring `tsrs` keeps `--type-aware`.** oxlint 1.94 runs its
  type-aware rules through `tsrs` as well as `oxlint-tsgolint`, and a repo
  that declared only `tsrs` had the flag dropped.

### Fixed

- **The missing-tsgolint hint prints under oxlint 1.94.** That release
  reworded the message to `Failed to find type-aware linter executable`,
  which the hint's pattern didn't match, so a red `lint` check showed
  oxlint's message without the line saying to install `oxlint-tsgolint` or
  turn type-aware linting off. Both wordings match now.

### Contract

#### Not additive

- Changed: a check that runs oxlint without `--type-aware` records
  `description: "Oxlint, without type-aware rules"` where it recorded
  "Oxlint, type-aware with oxlint-tsgolint", a deliberate exception to
  legacy invariance. The invariance golden is re-recorded for the five
  examples it reaches.

### Internal

- The docs say what `--strict` and the `protect` hook leave open, and weigh
  the nearest alternatives to checkride.
- Three example READMEs show the `lint` line their runs print.

## [0.24.1] - 2026-11-18

### Added

- **A red `security` slot lists the advisories that failed it.** Each prints
  as its package and installed versions, its title, and the range that fixes
  it or `no fixed release`, with its GHSA id in brackets. Before, the slot
  printed only a count, under a line saying checkride could read no findings
  in the report. `checkride/findings` serves the same advisories:
  `isParseable('pnpm-audit')` is now true, and each is a finding with no file
  that gates at or above the argv's `--audit-level`. They are never keyed
  into the baseline.

### Changed

- **The scaffold's tool pins move to current releases.** `checkride init`
  now writes markdownlint-cli2 0.24.1 (was 0.23.3), which carries markdown-it
  15.0.3 (GHSA-r7fv-28h4-cvq7, GHSA-gfr2-rv44-r23c); fallow 3.43.1 (was
  3.31.0), which fixes GHSA-h4fr-cmh5-qr62 and GHSA-jfwm-3p3c-6hx5; oxlint
  1.94.0 and oxlint-tsgolint 7.0.2007; vitest and `@vitest/coverage-v8`
  5.1.0; cspell 10.5.1; `@vvago/vale` 3.25.1; and ast-grep 0.51.3, in
  `package.json` and in a `mise.toml`. An existing repo keeps its own pins.
  fallow 3.43 reports two things 3.31 did not, either of which can turn
  `dead` red after a bump: a binary a script or test spawns that no
  dependency provides (list it under `ignoreBinaries`), and a dependency
  only a `build/` directory imports, since it now skips that directory even
  when an `entry` names a file in it (list it under `ignoreDependencies`,
  or add `!build/**` to `ignorePatterns`).

### Fixed

- **A fallow `unlisted_binaries` finding is listed and keyed.** fallow 3.43
  counts a binary that a script or a test spawns and no dependency provides,
  and checkride read it as a finding it could not name: a red `dead` printed
  `no findings checkride can read in the JSON report`, and a baseline could
  not grandfather it. It now prints as the binary's name at the first place
  that runs it, under the key `dead-code:unlisted_binaries:<binary>`.

### Internal

- This repo's own dependency audit is clean at `--audit-level=high`: both
  installed copies of picomatch carry a patch for GHSA-fc5q-39xc-vjpf, which
  no release fixes, and vite, zod, markdown-it, fast-uri and qs moved to
  fixed releases. None of them ships: the package has no runtime dependencies.

## [0.24.0] - 2026-11-18

### Added

- **`SECURITY.md` says how to report a security problem** and which versions
  get fixes. It ships in the package, and `docs/contract.md` points to it.
- **`docs/team.md` walks a team merging agent-written code** through the
  gate, the baseline guard and local targets, and `examples/local-targets`
  gains the CI workflow the page describes.
- **`docs/agents.md`, `docs/baseline.md`, `docs/configuration.md` and
  `docs/distribution.md` hold the reference** the README and
  `docs/getting-started.md` used to carry.

### Changed

- **`init` writes a caret pin from 1.0.0 on.** A new TypeScript project's
  `package.json` pins `"checkride": "^<version>"`, where the lockfile holds
  the exact copy, and a `init --lang go|rust` scaffold's `mise.toml` keeps the
  exact version, since no lockfile sits beside it. An `init` from a 0.x
  release writes the exact version in both, as before.
- **The install commands drop `-E`.** The README, `docs/getting-started.md`
  and `docs/distribution.md` install with `pnpm add -D checkride`, which
  writes the caret. `docs/distribution.md` says to add `-E` for a 0.x release.
- **`SECURITY.md` names the latest 1.x release** as the one that gets fixes.
- **The README is the happy path.** It holds the pitch, one install and a
  real run in under 200 lines, and its reference sections moved to the pages
  under `docs/` that own them. `docs/README.md` lists those pages by the job
  a reader has, and `docs/getting-started.md` shrank to the first run.
- **`checkride baseline --help` and `checkride recover --help` link to
  `docs/baseline.md`** in place of the README.

### Contract

- **The pin policy is a caret from 1.0.0 on.** In a `package.json`, pin a
  caret range; in a `mise.toml`, an exact version; below 1.0.0, exactly in
  both. The policy said to pin exactly and named the caret as what would
  follow 1.0.
- **A minor's limits are promised.** A 1.x minor adds a field, a flag, an
  adapter or a pack, and never turns a green repo red with the same tools and
  config. Raising the Node floor is a minor change, announced one minor
  ahead, and the floor never passes a Node line that still gets security
  fixes; only the npm channel is affected. No surface a consumer reads
  changed.
- **`docs/contract.md` gains the `.check/` directory and "Reading a red run"
  sections** the README held. The surfaces they describe did not change.

### Internal

- **`test/integration/docs-currency.test.ts` proves the moved docs.** Every
  link to a README heading from `docs/`, `examples/` and the fixtures names a
  heading the README has, and the pin wording agrees across the pages.

## [0.23.0] - 2026-11-15

### Added

- **`checkride baseline diff <ref> --fail-on-added` guards the baseline.** It
  exits 1 when the working tree grandfathers more than `<ref>`: a key the
  ref's copy lacks, or a key both hold counted more often, where a count that
  becomes "any number" counts as grown and one already "any number" never
  grows. Removals alone exit 0, and a ref with no baseline file reads as
  empty, so every key there fails it. The report and the `--json` object are
  the ones `baseline diff` prints without the flag, and stderr says why it
  failed. `docs/ci.md` runs it as a job of its own, against the merge base
  so a key `main` pruned since the branch left doesn't read as added, and
  outside the required checks, since adopting checkride, a new target over
  old code or a tool upgrade grows the baseline honestly and the flag has no
  override.

- **`--summary github` puts the verdict on the run's page.** A run appends a
  Markdown table to the file `GITHUB_STEP_SUMMARY` names: each check that
  ran, its status and time, how many new findings it failed on, and the
  baseline keys it added and removed against the base `--changed` reads
  (`CHECKRIDE_BASE`, then `changedBase`, then `origin/main`), with the checks
  that sat out named beneath. `CHECKRIDE_SUMMARY=github` asks the way the
  flag does, for a job that runs a package script. A second run in the step
  appends its own table under a heading naming its suite. A base that can't
  be read drops the two key columns and says why, and an unset
  `GITHUB_STEP_SUMMARY` warns and writes nothing; neither changes the exit
  code. `docs/ci.md` shows the recipe, and this repo's CI sets it in one job.

- **A target can keep its config beside its code.** A target entry that says
  `"local": true` holds only `root`, `local` and `note`, and
  `<root>/checkride.config.json` holds the rest: its `lang`, `checks`,
  `include`, `exclude`, `timeout` and `extends`. The file's `checks` rank
  where a target's own do, above `packs.<pack>.checks` and the top level,
  and `timeout`, new at target level, is the default for that target's
  checks. A key in the wrong place is exit 2 naming the file it belongs in,
  and so are a missing local file, two local targets at one root, and a
  local file or a preset path that resolves outside the repository. A preset
  the file extends hands over only what a local file may hold, and each
  other key is dropped with a warning. A named suite reads
  `<root>/checkride.<suite>.config.json`. The file has a schema of its own,
  `schema/checkride.local.schema.json`, bundled as
  `checkride:checkride-local`. [Targets](docs/targets.md#local-targets) has
  the rules.

- **A config can include the files that declare more targets.** A root config
  lists `"include": ["services"]`, and `services/checkride.config.json` then
  declares targets with roots relative to itself. An included file holds
  `targets`, `include`, `note` and `$schema`, and may include others. Target
  names stay one flat set across every file, so `--only api`, `api:lint` and
  `.check/api/` don't change with where a target is declared. A name two
  files declare is exit 2 naming both, and so are a cycle, a key an included
  file can't hold, a missing file, and `include` in a `--config` file or a
  preset. `checkride doctor` lists each target with the file that declares
  it. [Targets](docs/targets.md#included-config-files) has the rules.

- **`checkride` works from inside a target.** Typed in `web/`, or anywhere
  below it, a command finds the config that claims the directory and runs
  from that config's directory, saying so on stderr. A run is narrowed to
  the targets the directory holds, exactly as `--only web` from the root, so
  a frontend developer gets the repo's verdict for their part and no Go tool
  starts; from `services/`, beside an included file, it covers every target
  that file declares. `doctor`, `fix`, `baseline`, `baseline diff`, `recover`
  and `gate` act on the whole repo. The search stops at the git top level,
  and without a git work tree, or with `--config`, there is none.
  [Targets](docs/targets.md#running-from-inside-a-target) has the rules.

- **A run reads a local target's own baseline file.** A local target's keys
  live in `<root>/checkride.baseline.json`, a schema version 1 file holding
  only that target's checks, and the root file keeps the repo-scope checks
  and every target that isn't local. A run masks each check from the file
  that owns it. It also reads a local target's keys still in the root file,
  and a file left at the root of a target that is no longer local, so
  turning `local` on or off turns no grandfathered finding red. A file that
  can't be parsed masks nothing of its own, and the others mask as usual. A
  named suite's file is `<root>/checkride.<suite>.baseline.json`.

- **The ratchet prunes each baseline file on its own.** A full run writes a
  file only when what it holds changes, so a key fixed in `web` rewrites
  `web/checkride.baseline.json` and leaves the root file and every other
  target's byte-identical: two changes in two targets edit two files. On
  the way, a key in a file that doesn't own its check moves home. A local
  target's keys still in the root file move to its own, and a file left by
  a target that is no longer local gives its keys to the root file and is
  removed. A file that can't be parsed is never written, the warning under
  the summary names it, and the red-run hint names the file whose history
  held the findings. A partial run writes none of them, as before.

- **`checkride baseline` writes each target's keys to its own file.** A
  capture puts every check's entry in the file that owns it and takes it out
  of any other, so stray keys move both ways at once. `--only` and `--skip`
  rewrite only the files that own a check the capture recorded, or held a
  stray entry for one. `baseline --versions` re-records each file's copies
  in place, and moves no key between files. With more than one baseline
  file, none of them writes over a file that can't be parsed: the command
  is exit 2 naming the file, before anything runs.

- **`baseline diff` walks every baseline file.** It reads the working tree
  as a run does, and `<ref>` for the files its own config or the working
  tree's declares, so `--fail-on-added` exits 1 on a key added to any
  target's file, and a key that only moved between files is no change. The
  `--json` object keeps its eight fields. It takes `--config` and
  `CHECKRIDE_CONFIG` now, and a config that can't be read is a warning: the
  root file is compared alone. `--summary github` counts the same files.

- **`recover` rebuilds every baseline file from their joint history.** A
  commit to any of the files is a candidate, read as the one baseline a run
  would have masked with, and `--pick` writes each restored key to the file
  that owns its check, and only the files that change: a clobbered
  `web/checkride.baseline.json` comes back and every other file stays
  byte-identical. It is the one command that writes over a file that can't
  be parsed. It takes `--config` and `CHECKRIDE_CONFIG`, and a config that
  can't be read is a warning: the root file is recovered alone.

- **The edit guard covers a local target's baseline, and `doctor` counts
  it.** `checkride protect` and Cursor's generated hook script deny a write
  to a file named `checkride.baseline.json`, or a suite's
  `checkride.<name>.baseline.json`, at any depth inside the project, as
  Claude Code's deny rules already did. `doctor`'s `baseline` row counts
  every file, says how many keys are waiting to move to the file that owns
  them, and names a file at no declared target's root, which nothing reads.
  [Targets](docs/targets.md#a-local-targets-baseline) has the whole of it.

### Removed

- **The package root exports only what its consumers import.** It keeps
  `runChecks` and `runDoctor`, with the types `RunOptions`, `RunResult`,
  `Summary`, `SummaryCheck` and `DoctorCheck`, and drops `runFix`,
  `selectChecks`, `runInit`, `loadConfig`, `resolveChecks`, `suiteNamed`,
  `ADAPTERS`, `SLOTS`, `PACKS`, `TOOLS`, `SCHEMA_VERSION`,
  `DEFAULT_TIMEOUT_SECONDS` and eighteen types. No surveyed consumer imported
  any of them, and no doc's example shows one. Run `init`, `fix` and the rest
  through the CLI. `checkride/findings` is unchanged.

### Fixed

- **Cursor's protect hook reads its payload before it answers without
  checkride.** On a `PATH` with no checkride, the command-form hook used to
  exit before Cursor had finished writing the payload, which broke the pipe
  under the writer (EPIPE) and failed a CI run. It now reads stdin to the end
  with a shell builtin first, so it needs no `cat` either.

### Contract

- **The baseline may be more than one file.** A run reads the root file and
  the file of its name at each declared target's root below it, as one
  baseline: which checks each file is read for, which file stands where two
  hold one check, each file's own state, and the containment rule on a
  target's file are promised, and locked by `baseline.contract.test.ts`. A
  repo with no file at any target's root reads the one file it always has.
- **The ratchet may write more than one file, and remove one.** Each file is
  written only when what it holds changes, a stray key moves to the file
  that owns its check, a file its target left behind is removed once its
  keys are in the root file, and a file that couldn't be read is never
  written. stderr's `baseline: ratcheted <file> to N grandfathered
  finding(s)` now comes once for each file written, and the unparseable
  warning and the red-run hint name a target's file. A repo with one
  baseline file sees the lines it saw before.
- **`baseline` and `baseline --versions` may write more than one file.**
  `baseline: wrote <file> — N finding(s) across <checks>` comes once for
  each file written, naming that file's checks, and `--versions` names each
  file it wrote. With the baseline spread over more than one file, a file
  that couldn't be read is a new exit 2 for `baseline`, `baseline --only`,
  `baseline --skip` and `baseline --versions`. A repo with one baseline file
  is written, and refused, exactly as before.
- **`baseline diff` reads a config, and takes `--config`.** It used to read
  none and reject the flag. It now loads the config as a run does, reads
  `CHECKRIDE_CONFIG`, and refuses a named file that is missing, or one
  beside `--suite`, with exit 2. Which files each side is read for, the
  comparison across them, and the two warnings for a config that can't be
  read are promised. A repo with one baseline file gets the diff it got
  before.
- **`recover` reads a config, takes `--config`, and may write more than one
  file.** Which commits it walks, how each is read, the files an apply
  writes, and the warning for a config that can't be read are promised. The
  `--json` listing and apply result gain `files` when the baseline is more
  than one file. A repo with one baseline file recovers exactly as before.
- **Under Cursor, `protect` denies a baseline file by its name at any
  depth.** A write to `fixtures/checkride.baseline.json`, which the command
  and the generated script used to allow, is now denied, as it always was
  under Claude Code. The same name outside the project is still allowed.
  Run `checkride agent-setup` to refresh a generated script.
- **`doctor`'s `baseline` row may say more.** With more than one baseline
  file its `found` reads `N grandfathered finding(s) across K files`, and it
  is `outdated` for a file at no declared target's root. A repo with one
  baseline file gets the row it got before.
- **`targets.<name>` gains `local`, and a local target's file is read.** An
  entry with `"local": true` and its `<root>/checkride.config.json` compose
  into one target, for the repo's config, a `--config` file and a config
  handed to `runChecks` alike. The keys each may hold, the six refusals and
  their exit 2, the preset warning and the containment rule on the file and
  its preset paths are promised, and locked by `targets.contract.test.ts`.
  A config with no local target reads as before.
- **A command reads the config above the directory it's typed in.** Inside
  a local target or beside an included file, a run, `fix`, `doctor`,
  `baseline`, `baseline diff`, `recover` and `gate` now run from the root of
  the config that claims the directory, where they used to read the
  directory as a repo of its own. The claim, where the search stops, what a
  run there covers and the stderr line are promised. A directory no config
  claims, and any directory outside a git work tree, reads as before.
- **`include` joins the config's top-level keys.** The targets of the files
  it names join the config's own under flat names, the refusals above are
  exit 2, and each names the file at fault. `doctor --json`'s `targets`
  entries gain `file` once a config includes one, and the table a fourth
  column; a config that includes nothing reports as before.
- **A third bundled schema, `checkride:checkride-local`.** The error for an
  unknown bundled id now lists three, as `a, b and c`.
- **The programmatic surface shrinks to two functions and five types.** The
  package root exports `runChecks` and `runDoctor`, and the types
  `RunOptions`, `RunResult`, `Summary`, `SummaryCheck` and `DoctorCheck`;
  every other name it exported is gone, and the promises about the
  registries' data go with them. Each name that stays is bound for the
  whole of 1.x. The 600-second default timeout and the summary's
  `schema_version` of 1 are unchanged, though neither is exported now.
- **A run gains `--summary github` and `CHECKRIDE_SUMMARY`.** The flag joins
  the promised run flags; `fix` and `doctor` refuse it with exit 2, and
  `gate` strips the variable from the check it spawns, as it does
  `CHECKRIDE_ANNOTATE`. The table's heading, verdict line, base line and six
  columns are promised, and so is the append. `runChecks` takes
  `stepSummary: { format, file }`.
- **`baseline diff` gains `--fail-on-added`, and exit 1.** Without the flag
  the command exits 0 whenever it ran, as before. With it, a key added or a
  count grown since `<ref>` is exit 1, never 2, and the `--json` object keeps
  its eight fields.

### Internal

- **`examples/local-targets` shows a web and an api target with local
  configs.** The examples e2e suite runs it against its `expected.json`.

## [0.22.0] - 2026-11-11

### Changed

- **A language scaffold pins the standalone binary, and needs no Node.**
  `init --lang go|rust` writes `"github:robmclarty/checkride" = "<version>"`
  at the head of its `mise.toml`, where it wrote `npm:checkride` with a
  `node` beside it, when the machine it runs on is one a release carries a
  binary for: macOS or glibc Linux, on arm64 or x64. mise's `github:` backend
  installs that release's binary, and nothing else the scaffold pins installs
  through Node or runs on it, so the project carries none. The entry sets no
  tool option, so mise reads the file without a `mise trust`, and the setup
  `init` prints there opens with `mise install`. Anywhere else, such as
  Alpine, whose musl can't run the glibc build, or Windows, the scaffold is
  what it was: the npm pin with `node` beside it and `mise trust` first, with
  a line saying no binary ships for the platform. The `npm:checkride` pin
  works as it did in any repo that wants it, and `docs/distribution.md` has
  both, with what a platform without a binary sees and the few minutes after
  a release before its binaries attach. mise finds the binary through
  GitHub's API, whose anonymous limit a hosted CI runner shares, so an
  install there wants a token: `jdx/mise-action` passes one by default, and
  `docs/ci.md` shows `GITHUB_TOKEN` for a job that runs `mise install`
  itself. A scaffold written by 0.21.0 or earlier keeps its npm pin until
  someone swaps the entry.
- **A Rust scaffold pins cargo-machete through mise's `github:` backend.**
  `init --lang rust` writes `"github:bnjbvr/cargo-machete"` where it wrote
  `"ubi:bnjbvr/cargo-machete"`: mise deprecated the `ubi:` backend and
  removes it in mise 2027.1.0. A `ubi:` pin still counts for the `dead`
  check, so a repo that has one keeps working until its mise moves. The
  install hint for cargo-machete names the `github:` pin, and the one for
  cargo-mutants names the `cargo:` backend, since cargo-mutants publishes
  x86_64 builds alone, which `github:` won't install on an arm64 machine.

### Contract

- **The pin policy names both of checkride's mise entries.** Pinning exactly
  in a `mise.toml` means an exact version on `github:robmclarty/checkride` or
  on `npm:checkride`, where the policy named the npm entry alone, and it says
  which one `init --lang go|rust` writes on which platform. The policy itself
  is unchanged, and so is every other surface.

### Internal

- `ci.yml` runs with `permissions: contents: read`, and its e2e step passes
  the job's token so mise's GitHub lookups aren't rate-limited on a shared
  runner.
- The e2e case that installs a released binary through mise lives in the
  binary's e2e file, which the npm publish skips, so a GitHub API failure
  can't hold back a publish.

## [0.21.0] - 2026-11-11

### Added

- **A repo can keep more than one suite of checks (#24).** `--suite <name>`,
  or `CHECKRIDE_SUITE`, runs a named suite in place of the default one. A
  suite named `evals` is three paths at the repo root, each fixed by its name:
  the config `checkride.evals.config.json`, the baseline
  `checkride.evals.baseline.json`, and the output directory
  `.check/suites/evals/`. It runs exactly the checks its config declares, so
  detection fills no slot and no built-in joins on its own, and a full run
  ratchets its own baseline and never another suite's. Run, `fix`, `doctor`,
  `baseline` with `--versions` and `diff`, `recover`, `gate`, `triage` and
  `qa` take the flag, and `doctor` without it lists the suites it finds. A
  suite with no config is exit 2, naming the path and the suites that exist,
  and so is `--suite` beside `--config`, `--defaults` or `--discover`. An
  entry that tunes a slot and names no tool is a config error in a suite,
  whatever tools the repo holds. The stop-gate hook stays on the default
  suite: `gate` strips `CHECKRIDE_SUITE` from the check it runs, and only
  `gate --suite` gates another, passing the suite to the check as a flag, as
  `triage --suite` does. A name `gate --suite` can't gate blocks with the
  reason in the harness's protocol and is never a usage error, and
  `triage --suite` refuses, before it starts a run, a `check` script or an
  environment that names a config or a defaults layer. Every hint a suite's
  command prints names a command with `--suite` on it, a suite's config
  errors name `checkride.<name>.config.json`, and `triage` and `qa` name the
  suite's files in their reports. The `snippets` and `smoke` built-ins keep a
  suite's scratch files under `.check/suites/<name>/`, apart from the default
  suite's. `docs/suites.md` has the guide, with an evals suite as its
  example and a note on what `gate --suite` needs of the `check` script.
- **A standalone binary.** `pnpm build:sea` builds checkride as one
  executable for the machine it runs on: a Node single executable
  application holding the bundled CLI, with `package.json` and every file
  under `templates/`, `schema/` and `skills/` embedded, so a Go, Rust,
  Python, Terraform or Odin repo can run its gate with no Node installed. It
  runs the npm CLI's code on the Node it embeds, pinned in
  `build/sea/.node-version`: `--version` prints the same string, and `init`
  scaffolds the same files, byte for byte. `src/resources.ts` serves the
  bundled files from the embedded assets there and from the package
  directory otherwise. In the binary, an `extends` entry that names a
  package is exit 2, `invalid checkride.config.json: package presets need
  the npm distribution; use a file path: extends "<entry>" (in <file>)`,
  where a file path resolves as before. The Node it embeds never stands for
  the repo's: the gate's Node-pin alignment and `doctor` read the `node` on
  `PATH`, and `doctor`'s `node` row fails nothing when there is none. Where
  the entry command is the `checkride` on `PATH`, its `gate` and `triage`
  run the binary itself, `triage` asks the `doctor` of the checkride its
  gate ran, and the pin its hints recommend is
  `mise use github:robmclarty/checkride@<version>`. The programmatic API,
  `checkride/findings` and the plugin's `dist/` readers stay with the npm
  package, and `checkride triage` and `checkride qa` are the readers there.
  The release workflow builds it on a native runner for `darwin-arm64`,
  `darwin-x64`, `linux-x64` and `linux-arm64` (glibc), tests each where it
  was built, and attaches `checkride-<version>-<os>-<arch>.tar.gz`,
  `SHA256SUMS` and a build provenance attestation for each tarball to the
  GitHub release, failing a target whose tag, `package.json` and printed
  version differ. Binaries never hold back the npm publish or the release:
  each target stands alone, and the ones that pass attach a few minutes
  after the release. This is the first release to carry them.
  `docs/distribution.md` covers installing one, verifying it and pinning it
  through mise's `github:` backend.
- `checkride doctor` names the channel it runs from, `channel: npm` or
  `channel: binary (embedded Node <version>)`, under the package manager's
  line.
- **`checkride protect`, so Cursor's edit guard runs without Node.** The
  command reads a Cursor hook payload on stdin and denies a write to
  `checkride.baseline.json`, a named suite's baseline or `.check/`, with the
  output and exit code the generated `.cursor/hooks/checkride-protect.cjs`
  gives: a `permission: 'deny'` body and exit 0 for a denied write, no output
  and exit 0 for anything else, a payload it can't read included. The
  decision is written twice, as the script's text and as the command's code,
  and one table of payloads is tested against both, each held to the other's
  exit code and output. A fault of the command's own is never an allow: one
  line on stderr and exit 1, as a script that crashed gives. It takes
  `--harness cursor`, the only harness whose guard is a hook, and refuses any
  other with exit 2. `--help` lists it as a hook command.
- The `protect` hook denies an agent's edits to a named suite's baseline,
  `checkride.<name>.baseline.json`. Under Claude Code that's a third
  `permissions.deny` rule, `Edit(**/checkride.*.baseline.json)`, which the
  next `agent-setup` or `hooks add` appends.
- **A run can annotate a pull request on GitHub.** `--annotate github`, or
  `CHECKRIDE_ANNOTATE=github`, writes each finding of a red check to stderr
  as a GitHub Actions workflow command, below the report and above the
  digest a `--digest` run prints last, so it shows on the
  line of the diff it's about and in the job's annotation list:
  `::error file=src/a.ts,line=3,col=7,title=lint: no-unused-vars::<message>`.
  The findings are the ones the report lists beneath a red check, all of
  them where it lists five, and only the new ones where a baseline
  grandfathers the rest. A key found more often than the baseline
  grandfathers is one annotation, on its first occurrence, with
  `(4 found, 3 grandfathered)` after its message. A failing vitest or `go test` run gets one
  annotation for each failing test, and any other red check, a custom
  `command`, a timeout or a refusal, gets one with no file that holds its
  reason or the first line of its excerpt. GitHub shows ten error
  annotations for a step, so a run writes its first ten, in the order it
  reports its checks, then one `::notice` counting the rest. Paths are named
  from the top level of the git work tree, whichever target the check ran in
  and wherever in the work tree the run started. An annotation names a file
  only when it is one on disk inside the work tree, and a line or a column
  only from 1 up, so a finding about a package or a file outside it keeps
  its annotation without a place. It is never switched on by
  `GITHUB_ACTIONS`, `github` is its only value and any other is exit 2, and
  nothing else about the run changes: the exit code, `summary.json`, the
  digest and the report are the same, `--json` still prints the summary
  alone on stdout, and a green run writes nothing. The run takes it, with
  `--suite`, `--changed` or `--only` as without; `fix` and `doctor` refuse
  the flag, every command but the run ignores the variable without a word,
  so a CI job can set it for all its steps, and `gate` strips it from the
  check it runs, since a hook's output goes to an agent. `docs/ci.md` has the workflow snippet.
- **The `schema` slot validates data files against JSON Schemas.** The
  `schemas` key a config could already hold now runs: each rule names `files`
  globs and a `schema`, and the built-in reads every file the repo lists that
  a glob matches and validates it. A file is read as strict `json`, `jsonc`
  (comments and trailing commas), `yaml` (YAML 1.2 core, a duplicate key an
  error) or `frontmatter` (the YAML between a file's opening `---` line and
  the next), by the rule's `format` or by its extension. A schema is draft
  2020-12 or draft-07, `format` keywords aren't asserted, and a `$ref`
  reaches the schema file and sibling files by relative path; one to a URL is
  a finding, since a check makes no network call. A rule that matches no file
  fails, as `prose` fails on exemplars that are gone, and so does a file that
  doesn't parse. Two schemas ship: `checkride:agent-skill`, for a skill's
  `SKILL.md` frontmatter, which also checks that `name` is the directory's
  name, and `checkride:checkride-config`, the config schema. The report is
  `.check/schema.json`, its errors are findings the baseline keys by file,
  keyword, pointer and the property a keyword names, a red run
  lists them as `path:line  message  [keyword]`, and `--annotate github`
  annotates them. `--only`, `--skip`, `order`, `timeout`, `optIn` and a
  `checks.schema` entry work as for any slot, `--changed` still runs every
  rule, and a named suite runs it when its own config holds `schemas`.
  **checkride still has no runtime dependency.** `ajv` (8.x), `yaml` (2.x)
  and `jsonc-parser` (3.x) are optional peer dependencies, loaded from the
  repo's own `node_modules` and only when a rule needs them: `ajv` for any
  rule, `yaml` for `yaml` and `frontmatter`, `jsonc-parser` for `jsonc`. One
  the repo lacks fails the check before it reads a file, with the package
  and the install command as the reason, and `doctor` reports the slot as
  not configured, ready with the versions it would load, or missing a
  library. A Yarn Plug'n'Play repo, which has no `node_modules` to read them
  from, is told to use the binary or `nodeLinker: node-modules`. The
  standalone binary bundles all three, so a repo with no Node installs
  nothing, and nothing the npm package ships imports any of them. The slot
  reads no file outside the repository, which is what lets `--static-only`
  check a stranger's repo: a rule's `schema` that is absolute, in POSIX or
  Windows spelling, or holds a `..` segment is a config error; a schema, or a
  `$ref`'s target, whose real path is outside the repo fails the check
  unread; a matched data file that is a symlink out of the repo is a
  `symlink` finding, unread; and a schema that isn't JSON is reported with
  where it stops and none of its text. This repo runs the slot on its own
  skills and on every checkride config in its tree. `docs/tools.md` has the
  guide.

### Changed

- **A red check says why, in the terminal.** A red check that checkride
  parses named one finding beneath its status line, and one it doesn't
  parse, a custom `command` or a test runner, named nothing, so a CI log
  said that a check failed and never on what. Beneath its status line and
  its reason, a red check now prints a bounded excerpt of its cause, then
  `full output: <file>`, the file under the output directory that holds the
  rest, under `<target>/` for a target's check and in a named suite's own
  directory. For a tool with a parser the excerpt is up to five of the
  findings that can fail the check, in the tool's order, each as
  `path:line:col  message  [rule]`, then `… and N more`. This replaces the
  single `path:line:col message (+N more)` line, and a tsc finding now reads
  as any other, its code as the rule. For any other check it's the last
  eight lines the check printed that aren't blank, with escape sequences and
  control characters removed, a carriage return read as a line break, and
  each line cut at 200 characters. They come from whichever stream holds
  any. When both do, both are shown, under `stderr:` and `stdout:`, four
  lines each with either taking what the other leaves unused, and the
  pointer names both files, since nothing says which stream a tool reports
  on. A tool its `failOnOutput` verdict failed shows stdout alone. A JSON
  report is never shown as text: a check that failed with one checkride
  reads no finding in, oxlint exiting 1 on warnings alone or a tool with no
  parser, prints `exit N, no findings checkride can read in the JSON
  report`. A red `go test` run still names its failing tests, and now
  prints up to eight of the lines they printed beneath them, the first
  failing test's first. A red vitest run names the tests that failed, up to
  four, each as vitest names it, `<file> > <suite> > <test>`, with the
  first line of its error beneath it, then `… and N more`: a tail of its
  output ended in a code frame and named neither. A file that threw as it
  was imported and an error thrown outside any test are named the same
  way. That reading is for display alone, of the text vitest's default
  reporter prints, so vitest stays outside `checkride/findings` and the
  baseline, and a run it reads no failure in shows its last lines as any
  other check does. A check that captured nothing says `no output
  captured (exit N)`. A check whose cause is already on screen prints the
  pointer alone: one that lists its new findings, one that reached no
  verdict (a timeout, a tool that couldn't start), one refused before its
  tool ran, and a tsc run a baseline couldn't mask because it stopped short.
  A passing check prints nothing new, and `--json`, `summary.json` and exit
  codes are as they were.

- **Which `protect` hook a Cursor repo gets follows its entry command.** A
  repo whose entry is `mise exec -- checkride` or `checkride` from `PATH`,
  the standalone binary's case, now gets hook entries that call
  `<entry> protect --harness cursor` and no script file, where every repo
  used to get a Node script that such a repo might have no Node to run. A
  repo whose entry is a package-manager script keeps the generated script
  and the entries that run it, byte for byte. Re-running `agent-setup`, or
  `hooks add`, after a repo gains or drops its `package.json` moves it to the
  other form: both entries are rewritten in place, and the script is written
  or deleted to match. The call sits behind a guard, as the gate's does.
  Where `checkride` isn't on the `PATH` Cursor gives its hooks, or mise
  hasn't installed it, or it fails, the hook allows the call with a
  `user_message` and an `agent_message` saying the edit guard didn't run and
  how to fix it, writes the same to stderr, and exits 0, since Cursor reads a
  bare non-zero exit as a broken hook and lets the edit through in silence.
  An entry is recognised by what it invokes, any command that runs
  `checkride protect`, so one a person shortened or wrapped is refreshed and
  removed, and never doubled.

### Fixed

- **The digest points a stderr-parsed tool at the file its findings are
  in.** A digest section's `Raw:` line named `<slot>.stdout.txt` whenever
  the check printed anything on stdout. markdownlint-cli2 and the Odin
  compiler print their findings on stderr, so their sections listed
  findings from one file and pointed at the other. The line now names the
  stream the tool's parser reads, `<slot>.stderr.txt` for those two, and
  the `full output:` line beneath a red check names the same file. Where
  such a tool printed no finding its parser reads, a config it couldn't
  load, the section's excerpt is the end of that stderr file too, where it
  was the end of stdout. Every other tool's section is as it was.

### Security

- **A config can no longer use a path to ask what is outside the
  repository.** Two checks told a config whether a path of its choosing
  existed elsewhere on the machine, which matters under `--static-only`,
  where the config is a stranger's. The `prose` slot's pre-flight listed
  whatever directory `exemplars` named, with no guard on the path, and
  failed differently for one that was missing, empty or holding a file. It
  read no file's contents and printed no file's name. This has been
  reachable since the key shipped. The `schema` slot, unreleased, refused a
  schema or a `$ref` that was a symlink out of the repo with one message
  when its target existed and another when it didn't, because it resolved
  the link to find out. Both now share one rule, in `src/contain.ts`: a path
  is walked a segment at a time from the repository's real root, each link
  is read and resolved as text, and one that lands outside is `outside`
  there and then. Nothing outside the repository is opened, listed, or
  asked about, and the answer doesn't depend on what is there. For
  `exemplars`: a path whose real location is outside the repository fails
  the check with `` the `prose` slot names `docs/voice` as its voice
  exemplars, and that path resolves outside the repository ``; an absolute
  path, in POSIX or Windows spelling, and one that climbs out of the repo as
  written are exit 2 at load; and inside the directory a symlink that
  leaves the repository is passed over, never followed. A symlink to a file
  inside the repository now counts as an exemplar, where a symlink used to
  count as none, an entry that can't be read is passed over where it used to
  fail the check as `does not exist`, and a directory that can't be listed
  says `can't be read (<code>)`. For `schemas`, messages and exit codes are
  as they were; a schema path that names the repository root now reads
  `can't be read`, where it read `resolves outside the repository`.

### Contract

- Additive: the run flag `--suite <name>` and the variable `CHECKRIDE_SUITE`;
  the file names `checkride.<name>.config.json` and
  `checkride.<name>.baseline.json` and the directory `.check/suites/<name>/`;
  a top-level `suite` field in `summary.json`, present only on a named
  suite's run, and in the summary schema; a `suite` field in `doctor --json`
  under `--suite`, and a `suites` row without it in a repo that holds any. A
  run of the default suite writes what it wrote before.
- Additive: the package root exports `suiteNamed` and the `Suite` type, the
  value `runChecks`, `runFix` and `runDoctor` take as `suite`. With `config`
  omitted they load the suite's own config file.
- Additive: `suites` joins the reserved target names, since a target's
  artifacts would land in `.check/suites/`. A config that names a target
  `suites` is now a config error, and the config schema refuses the name.
- Additive: the run flag `--annotate github` and the variable
  `CHECKRIDE_ANNOTATE`; the three lines a run asked for them writes to
  stderr, `::error file=…,line=…,col=…,title=…::…`, `::error title=…::…` and
  `::notice title=checkride::<N> more finding(s) not annotated; see <summary
  path>`, with the cap of ten errors a run; and `annotate` on the options
  `runChecks` takes. A run that isn't asked writes what it wrote before.
- Additive: the command `checkride protect` and its `--harness cursor`, with
  the verdict `docs/contract.md` gives it: exit 0 with a `permission: 'deny'`
  body on stdout for a write to the baseline, a named suite's baseline or
  `.check/`, exit 0 with no output for anything else, exit 1 with a line on
  stderr for a fault of its own, and exit 2 for another harness. Under
  Cursor, `agent-setup` writes the `protect` hook as a guarded call to it,
  with no script, in a repo whose entry command isn't a package-manager
  script; the guard's `permission: 'allow'` body, for a command that isn't
  there to run, is part of that.
- A `prose` entry's `exemplars` that is absolute, or climbs out of the repo
  as written, is now a config error, exit 2, where it loaded before and the
  check failed or passed on what the path held.
- Additive: a `channel` field in `doctor --json`, `"npm"` or `"binary"`,
  with `embeddedNode` beside it in the standalone binary alone, and a
  `channel: …` line in `doctor`'s table under the package manager's. The
  exported `DoctorReport` type gains both. `docs/contract.md` names what
  differs in the binary: the `extends` refusal above, the `node` on `PATH`
  standing for the repo's Node in the gate and in `doctor`, `doctor`'s
  `node` row reading `n/a` and not required when `PATH` holds none, `gate`
  and `triage` running the binary itself for the `checkride` on `PATH`,
  the `doctor` that `triage` asks, and the `github:` pin its hints name.
  From npm, every command behaves as it did.
- Additive: the `schema` slot, the last entry of `SLOTS`, with its `schema`
  adapter the last of `ADAPTERS` and of the repo pack, and `schema` on
  `AdapterOptions`. It is inactive until the config holds a `schemas` rule,
  as `unclaimed` is without `targets`: a repo that configures none gets the
  output and the `summary.json` it got before, under every flag. With a rule
  it writes `schema.json` in the output directory, `{ rules, errors }` as
  `docs/contract.md` gives it, and exits 0 or 1. `isParseable('schema')` is
  true, `parseFindings` and `findingsFor` read the report, and its baseline
  key is `<file>:<keyword>:<instancePath>`, then `:<param>` for an error
  whose keyword names what is at fault, with no message in it.
  `package.json` gains `peerDependencies` on `ajv` `^8.0.0`, `yaml` `^2.0.0`
  and `jsonc-parser` `^3.0.0`, each optional in `peerDependenciesMeta`, and
  still no `dependencies`. `doctor` gains a `schema` row in every report,
  `not configured` and required by nothing in a repo with no rule. In a
  named suite the `schemas` rules declare the check, with no `checks.schema`
  entry beside them.
- Additive: in a file with `extends`, the config schema accepts an entry of
  the top-level `checks`, or of a `packs` block's `checks`, that overrides
  part of a check a preset declares, such as `{ "description": "…" }` with no
  `use` or `command`, which the loader has always deep-merged.
  `examples/shared-preset` holds one, and the schema refused it. A file with
  no `extends` is held to what it was, and so is a target's `checks` in any
  file, since a preset declares no targets for one to merge with.
- A `schemas` rule is now held to what the slot can run, where a load used to
  check its `schema` reference alone: `files` is an array of globs, `format`
  is one of the four, a `checkride:<id>` is one of the two that ship, and
  with no `format` each glob's extension names one. A config that carried a
  rule outside those, ahead of the slot, is exit 2 until it is fixed.
- A target's `root` is refused when it is absolute in Windows spelling as
  well as POSIX (`C:\x`, `C:/x`, `C:x`, a leading backslash, a UNC share),
  and when a `..` segment sits behind a backslash. It shares the path rule a
  `schemas` rule's `schema` is held to, and the config schema's patterns for
  both say the same. No such root named a directory in the repo before, so
  each was already an error, under another message.
- A custom check named `schema`, a `command` entry with no `use`, runs as it
  did in a config with no `schemas` rule: the slot stands aside. A config
  that holds both that check and a `schemas` rule is exit 2, naming the clash
  and saying to rename the custom check, so neither replaces the other.

### Internal

- A pull request that touches the binary's build runs the release workflow's
  `binaries` job on all four platforms as a dry run: each builds, tests and
  packs its tarball, and nothing is released, attested or attached.
- The test process clears `CHECKRIDE_*` variables, bar the two the suites
  read themselves, so a setting in CI or a shell can't change a test, and
  this repo's CI sets `CHECKRIDE_ANNOTATE: github` on its own check.
- `src/channel.ts` holds one `runtime()` value for how this checkride runs,
  which call sites read where they branched on the channel, and the e2e suite
  builds the binary and runs it for real with `node` off `PATH`.

## [0.20.0] - 2026-11-05

### Added

- **The odin pack checks Odin packages.** An odin target checks one Odin
  package from its directory, every row the compiler itself, which a
  `mise.toml` pins through mise's registry entry for it or `PATH` holds:
  `odin check` for `types`, `odin check` with the compiler's vet flags and
  `-warnings-as-errors` for `lint`, the vet of unused procedures for `dead`,
  which names its package through the new `{odin-package}` token and sits a
  library package, one with no `main` procedure, out with its reason, and
  `odin test` for `test`. Each check row prints every error as JSON on
  stderr, which `checkride/findings` reads and the baseline keys; the
  compiler's error cap is lifted, and a syntax error, which stops it before
  it checks anything, marks the run as stopped short. A repo with several
  packages declares one target each, a package nested in another's directory
  included, `--discover` proposes one per directory holding `.odin` files,
  and a root `.odin` file makes a repo without `targets` an odin repo.
  `docs/packs.md` has the section, with the override that adds `-vet-tabs`
  and `-disallow-do`.
- A `mise.toml` pin of an Odin release (`dev-2026-11a`) now records its
  `tool_version`, where a `mise which --version` answer not starting with a
  digit recorded none.

### Contract

- Additive: `PACKS` gains `odin` (marker `*.odin`, the pin chain `mise`,
  `path`, no environment, and targets that may nest with nothing switched
  off), the exported `Pack` type's `name` takes `odin`, and the config
  schema's pack names take `odin`. A repo without `targets` whose root holds
  only `.odin` files now records `pack: "odin"` on its checks.
- Additive: `PACKS.odin` holds its rows (`odin-check`, `odin-vet`,
  `odin-unused` and `odin-test`), and `TOOLCHAINS` gains `odin`, declared in
  mise as `odin` or `github:odin-lang/Odin`. `checkride/findings` parses the
  three check rows' output, so `isParseable` is true for `odin-check`,
  `odin-vet` and `odin-unused`, in the contract doc and both contract tests.
- Additive: an adapter's argument may carry `{odin-package}` inside it, which
  a run replaces with the package name at the check's root before it spawns,
  as it replaces `{go-packages}`, and skips the check with `no package clause
  in <root>` or `no main procedure in <root>: unused procedures are vetted
  from a program` where it can't.

### Internal

- The e2e suite runs the odin pack against the release the root `mise.toml`
  pins (`odin = "dev-2026-11a"`, which CI's mise-action installs on ubuntu
  and macOS), and its pin test accepts Odin's dated releases beside `x.y.z`.
- `examples/odin-package/` checks an Odin program and the library it imports
  as two targets, with a packs block adding `-vet-tabs` and `-disallow-do`
  and five planted violations, and the README, the docs, the site and
  `package.json` name Odin beside the other languages.

## [0.19.3] - 2026-11-03

### Changed

- **The stop gate is opt-in.** `init` and `agent-setup` without `--hook` now
  write `protect` and leave out `gate` and `dirty`, where they wrote all three.
  A full pipeline run at the end of every editing turn is a lot to charge every
  repo by default, and the AGENTS.md stanza carries the same "exit 0 = done"
  rule as instruction. The default only decides what a repo starts with: a run
  without `--hook` also refreshes every hook the harness's config already
  carries, so a repo that has the gate keeps it current, and upgrading changes
  nothing there. To opt in, run `checkride hooks add`, which still writes every
  hook, or pass `--hook gate,dirty,protect`. `docs/contract.md` states the new
  default, and `test/contract/flags.contract.test.ts` locks it.

### Internal

- The README, the docs, the CLI help and the site say the stop gate is opt-in
  and how to ask for it, where several still had `init` writing it.

## [0.19.2] - 2026-10-31

### Fixed

- **The quality report's dead-code table lists only the arrays `total_issues`
  counts.** The `qa` reader skipped fallow's `next_steps` and nothing else,
  where the findings parser skips six arrays the count leaves out, so a clean
  run whose `fallow.toml` sets `workspaces.changedSince`, or whose config
  fallow 3.36 marks with a "redundant config entry" diagnostic, read
  `0 issue(s) · 1 non-empty bucket(s)` and drew a bucket table where "No
  finding bucket is non-empty." belonged, and such an array could push a real
  bucket past the eight the table shows. The reader now takes the parser's
  list, so `package_baselines`, `workspace_diagnostics` and the opt-in health
  signals (`prop_drilling_chains`, `thin_wrappers`, `duplicate_prop_shapes`)
  are not buckets, and the report's buckets and the baseline's keys agree on
  what the count leaves out. Report-only: the gate and the baseline went by
  fallow's count throughout.

### Changed

- **`init` pins stryker at 10.1.1.** A project that turns `mutation` on gets
  `@stryker-mutator/core` and `@stryker-mutator/vitest-runner` 10.1.1, which
  ships the vitest 5 test-name separator fix (stryker-js #6210), where 0.19
  pinned 10.0.0 and told a vitest 5 project to carry the fix as a pnpm patch.
  A project on 10.0.0 bumps both, or stays on vitest 4.

### Internal

- checkride's own stryker moves to 10.1.1 and the pnpm patch that carried the
  fix on 10.0.0 retires, with its `patchedDependencies` entry. The mutation
  canary, `test/e2e/mutation-canary.e2e.test.ts`, now guards the release
  rather than the patch, and `AGENTS.md` counts two patched dependencies.
- The go and rust shape e2e cases name the slots that went red, with the tail
  of each one's captured output, where they asserted only checkride's exit
  code: v0.19.1's one failing CI leg (a flake, green on re-run) left a log
  that read `expected 1 to be +0` and nothing else.

## [0.19.1] - 2026-10-28

### Fixed

- **An import across a fallow zone boundary has a key, and so does a package
  cycle.** fallow names a `boundary_violations` entry by its two ends,
  `from_path` and `to_path`, where other findings carry a `path`, and a
  `package_cycles` entry by its `packages` and `package_roots`, where a file
  cycle carries `files`, so checkride read no key for either (#23). Both
  still failed the `dead` slot, but `--digest` left them out, and showed the
  raw JSON's tail when one was all a run found. `checkride baseline` wrote
  only the other findings and counted only those, and the slot stayed red
  after the capture with no word on why. An import now keys on its two ends,
  `dead-code:boundary_violations:<from>:<to>`, with no position, since
  fallow reports one per pair of files, however many statements import
  across, and a package cycle keys on its sorted package roots, as a file
  cycle keys on its files. Checked against fallow 3.31.0, whose every counted
  `dead-code` array now has a field checkride keys on.
- **A `fallow.toml` that sets `workspaces.changedSince` no longer keeps a
  baseline from masking `dead`.** fallow then lists each package's git ref
  in a `package_baselines` array, which holds no finding, and checkride read
  each entry as a finding its keys missed, so no baseline could mask the
  check (#23). The array is skipped now, as `next_steps` is.
- **A fallow check a baseline can't mask says why.** Where a report counts
  findings checkride can't key, a capture says so on stderr, as in
  `baseline: dead has 3 finding(s), 1 checkride can't key (<array>), so the
  baseline can't mask it and it stays red`, and the line beneath a red run's
  status line says the same, where it gave only the count (#23).

### Contract

#### Not additive

- Changed: fallow's `dead` parser keys `boundary_violations`, as
  `dead-code:boundary_violations:<from>:<to>`, and `package_cycles`, on the
  cycle's sorted package roots, where 0.19 keyed neither, so `checkride
  baseline` records them, `--digest` lists them, and a masked run lists them
  as new keys until a capture grandfathers them.
- Changed: a `dead` report's `package_baselines` counts as no finding, so a
  baseline masks a `dead` check whose `fallow.toml` sets
  `workspaces.changedSince`, where 0.19 held it at its raw verdict.
- Changed: the line beneath a red fallow check a baseline can't mask names
  what its keys miss, where 0.19 gave only the count.

#### Additive

- `checkride baseline` names on stderr each fallow check whose report counts
  findings its keys don't cover.

### Internal

- The publish workflow runs in two jobs, so a compromised dev dependency
  can't mint its npm identity. `build` verifies the tag, installs, runs the
  gate and the e2e suite, and packs the tarball, with only `contents: read`.
  `publish` alone holds `id-token: write` and the approval gate, runs nothing
  from the repo, and publishes that tarball with `--ignore-scripts`. The gate
  now runs before the approval, so the reviewer approves a green build.

## [0.19.0] - 2026-10-24

### Added

- **eslint and biome findings join the baseline.** The `lint` slot's two
  alternates had no parser, so a repo whose lint runs eslint or biome could
  adopt a stricter rule set only at zero findings: `init --baseline` disabled
  a failing eslint or biome check rather than grandfather it, and no baseline
  held its keys (#8). Both parse now, keyed `<file>:<rule>:<message>` as
  oxlint is: eslint's errors, a file it couldn't parse keyed on an empty rule,
  and biome's `error` diagnostics, its formatting and parse errors among them,
  each one's warnings only where the argv lets them fail (`--max-warnings`,
  `--error-on-warnings`), and never a biome `info`. Biome calls its JSON
  reporter unstable, so a report whose diagnostics don't add up to its
  summary's counts reads as untrustworthy: it masks nothing and prunes
  nothing. Checked against eslint 9.36.0 and biome 2.5.6. `checkride/findings`
  parses both, and a custom check whose `name` is a parsed adapter's, such as
  an eslint rule set run as a check of its own with `"name": "eslint"`, is
  read by that adapter's parser, as
  [Tools](./docs/tools.md#a-custom-check-whose-findings-the-baseline-keys)
  shows. A repo with a baseline whose `lint` check runs eslint or biome now
  sees that check's findings listed as new beneath its red status line, and
  its verdict holds until `checkride baseline` grandfathers them.
- **`checkride baseline --only` and `--skip` recapture part of the file.**
  `baseline` re-ran every check and rewrote every entry, so adopting one check
  per commit meant hiding the others from the capture by hand, an `optIn` set
  and then removed (#8). The flags select as a run's do, an unknown token
  being exit 2, and the capture rewrites only the checks it recorded: each one
  they leave out keeps its keys, counts and `captured_with` record byte for
  byte. A capture that records no check, because none it selected is one the
  baseline keys or none ran to a verdict, writes nothing and says so, and a
  file that can't be parsed stops a narrowed capture before anything runs.
  `baseline --versions` takes them too, and names only the checks they
  select.
- **A red `--digest` run prints its digest.** A red run marked each failing
  check and pointed at `.check/summary.json`, but showed no diagnostics, so an
  agent learned what failed only by reading the summary and then each failing
  check's raw output. That's several tool calls per look at the gate, and it
  nudged a step-limited agent to run `vitest` or `tsc` alone, since they print
  their errors, and skip the gate (#22). `--digest` built the right excerpt but
  only wrote it to `.check/digest.md`. A red run now prints the same text on
  stderr, last, below its `report:` and `digest:` lines and the warnings and
  `hint:` beneath them, so one run shows what to fix and nothing that changes
  how its red reads, such as a baseline that couldn't be parsed, is scrolled
  past the digest. The stop gate, which runs the check with `--digest`, hands the agent
  the same text: below the instruction in the `reason` a blocked Claude Code
  turn is given, and in Cursor's `followup_message`, while `systemMessage`,
  the line the user reads, stays the one-line verdict. The instruction names
  `.check/digest.md` as the digest's copy rather than asking for a read.
  stdout still carries only `--json`'s summary, and a `--json` run prints no
  report, so there the summary carries the digest instead (below). A green
  run, and a run without the flag, print nothing new.
- **A red `--digest` run's summary carries its digest.** A harness that
  parses `--json` got the summary and then had to read `.check/digest.md` for
  what failed, the second read #22 asks to avoid. The summary now has a
  top-level `digest`, after `checks`, holding the same text as the file,
  present exactly when the run wrote one: under `--digest`, when a check
  failed. It's at most 8,000 bytes, and only on a red run that asked for it,
  where it's what a reader would open next.
- **The agent instructions name `--digest`.** The AGENTS.md stanza `init`
  and `agent-setup` write never mentioned it, and the `check` script doesn't
  pass it, so an agent running the check as instructed got one line beneath
  each red check and never the excerpt (#22). Below the steps for a red
  check, the stanza now says `pnpm check --digest` (`mise exec -- checkride
  --digest` where mise pins checkride) prints a capped excerpt of what
  failed below its report, each section naming the raw file that holds the
  rest. A stanza an earlier release wrote, untouched, takes the new wording
  on the next `init` or `agent-setup`.
- **A red check names its first finding beneath its status line.** A red
  check that no baseline masked printed nothing beneath its ✘ line, even when
  checkride had parsed what it found, so a run without `--digest` named
  nothing to fix (#22). Beneath such a check the run now prints the first
  finding its parser read that can fail it, in the tool's order, and how
  many more: `src/a.ts:3:7 Variable 'x' is declared but never used. (+4
  more)`, or for tsc the line tsc printed, the message's first line cut at
  200 characters. A check that lists its new findings or its failing tests
  already names them, a tsc run a baseline couldn't mask because it stopped
  short already names the diagnostic that stopped it on its reason line, and
  a check checkride doesn't parse, such as vitest, gets no new line, since
  the digest covers it. With no baseline, a tsc run that stopped short names
  its first finding as any other red check does. The status line still ends
  with its provenance tag.

### Changed

- **tsc's errors join the baseline.** No type checker's errors were keyed
  (D31), so a repo with type errors could keep its `types` check on only by
  fixing every one: `init --baseline` wrote `"types": false` for a failing
  tsc, and no baseline held its keys (#8). tsc's errors key now, as
  `<file>:<code>:<message>`, the message the first line of tsc's with what
  tsc filled into it written `…`: each quoted span, in single quotes, double
  quotes or backticks, the list a "following …:" message ends on, and every
  number, since that text changes on edits elsewhere: `src/a.ts:TS2322:Type
  '…' is not assignable to type '…'.`, or `src/a.ts:TS2554:Expected …
  arguments, but got ….` The errors one file has of one code and wording
  count under one key. A key no longer says which name or type an error is
  about, so a run lists each new key's findings beneath it on stderr as tsc
  printed them, place and message whole, the first five of a key's, and the
  digest lists them the same way. A run that stopped tsc short of some errors
  masks nothing and prunes nothing, as a timed-out run doesn't, and its
  check's `reason` says why, while `checkride/findings` still serves its
  findings. tsc type-checks none
  of a project with a syntax error, or whose tsconfig it rejects, and a file
  importing a project whose declarations weren't built (`TS6305`) loses that
  project's types, so a run stopped short when it reports one of these or a
  diagnostic with no file, when tsc was killed or crashed part way (pnpm
  turns a killed tool into exit 1, with only a line on stdout to say so, as
  yarn and typescript 7's own launcher on Node before 22.15 do on stderr), or
  when it found anything in a build that skips each project depending on one
  with errors: under `--stopBuildOnErrors`, and before TypeScript 5.6, as the
  check's pin names the version, under a `--build` of project references,
  where 5.5.4 left such a project unchecked and so a new error in it
  unreported. A build of one project, with nothing to skip, keys as on 5.6.
  `init`, with or without `--baseline`, leaves a tsc check that stopped short
  on, where it disabled it, on a line of its own that names what stopped it
  and says `checkride baseline` grandfathers the rest once that's fixed, and
  `init --baseline` grandfathers a failing tsc check instead of disabling it.
  Checked against tsc 7.0.2. A repo with a baseline whose `types` check runs
  tsc now sees its findings listed as new beneath its red status line, and
  its verdict holds until `checkride baseline` grandfathers them. The digest
  still shows a failing tsc check's own lines where no baseline masked it. The
  other type checkers stay parse-only, since each can stop before it reports
  every error, which leaves a run unable to say which errors it never
  reached were fixed: go build at ten errors in a package and before any
  package that imports a broken one, cargo check at the first crate with
  errors, mypy at a blocking error, such as a syntax error or a module
  shadowing the standard library's, and basedpyright past a syntax error in
  the same file. mypy 2.4.0's cache re-reports every error and basedpyright
  1.40.2 caches nothing, so neither was held back by a cache. terraform
  validate stays parse-only too, since a configuration that fails it can't
  plan either.
- **A run lists a check's first ten new keys on stderr.** Beneath a red
  check, a run lists each key with findings its baseline doesn't
  grandfather, and it listed every one. A baseline captured before tsc keyed
  holds no `types` entry, so every type error reads as new, and 60 of them
  printed 207 lines on a plain run, up to five findings beneath each key
  included. The list now stops at ten keys, as the digest's does, sorted as
  the summary's `new` is, then says
  `` … and N more (the summary's `new` lists the first 50) ``. A key found
  past its count still reads `(3 found, 2 grandfathered)`.
- **A baseline capture runs only the checks whose findings it can key.**
  `checkride baseline`, and `init --baseline` with it, ran every default
  check, a long test suite included, though only a check with a parser can add
  a key (#8). It now skips each other check, with `baseline: <adapter>'s
  output adds no key` as its reason, so a capture costs only the checks it
  records, and the summary it writes says `run.partial: true`. The file it
  writes is unchanged.
- **An Angular component's roll-up and a template file keep their `health`
  key when code moves.** fallow names these units `<component>` and
  `<template>`, and checkride keyed each with its position, as it keys an
  `<arrow>`, so an import added above a component moved its key, and the gate
  reported a grandfathered finding as new on an unrelated edit: 228 of one
  Angular repo's 634 complexity findings were such roll-ups (#8). A
  `<component>` roll-up, which fallow emits once for a component file, and
  the one `<template>` of a markup file, an Angular `templateUrl` file or a
  `.vue`, `.svelte` or `.astro` component, now key without a position. An
  inline template keeps its own, since nothing but its decorator's position
  tells two in one `.ts` file apart, and so does a Svelte `<snippet:NAME>`,
  since two in one file may share a name. A baseline captured before reads
  the old keys as the new ones, so upgrading changes no verdict. The file
  keeps the old form until the ratchet or a full `checkride baseline`
  rewrites it; a narrowed capture and `baseline --versions` leave the checks
  they don't touch as they are.

### Fixed

- **`security` reaches a verdict on pnpm 9, 10 and 12.** The adapter passes
  `--fetch-retries=1 --fetch-timeout=15000` to bound the wait on the advisory
  endpoint, and only pnpm 11 takes them on `audit`: pnpm 9 and 10 exit with
  `Unknown options: 'fetch-retries', 'fetch-timeout'`, and 12 with
  `unexpected argument`, so the slot failed with `pnpm audit produced no
  readable JSON verdict` on every run (#8). The built-in now takes each
  `--fetch-<setting>` flag out of the args and sets it as the variables pnpm
  reads instead: `npm_config_fetch_timeout` and the like for pnpm 10 and
  earlier, and `pnpm_config_fetch_timeout` for 11 and later, each ignoring the
  other's. The adapter's args are unchanged, and a config that overrides them
  sets its own bounds, or none. Checked against a registry that never answers
  under pnpm 9.15.9, 10.19.0, 10.34.7, 11.0.0, 11.28.5 and 12.15.0, each
  giving up in about the time set. The `--config.fetch-timeout` form the issue
  suggested breaks pnpm 11's fetch.
- **A `fallow.toml` fallow can't read says so.** fallow prints its own error
  report when it can't run, such as `{"error":true,"message":"invalid value:
  integer 1000000, expected u16 in …/fallow.toml","exit_code":2}`, and
  checkride read it as a report with no `schema_version` and failed the slot
  as if it held findings, which hid the cause (#8). A `dead`, `dupes` or
  `health` check that gets one now records `exit_code: -1`, could not verify,
  with `check-<slot>: fallow could not run: <message> (exit 2)` as its reason
  and beneath its status line. `triage` and the check skill read it as a
  harness problem to fix first, and `init` names it.
- **fallow's schema floor names the schema, not a release.** A report below
  `schema_version` 7 said `checkride needs fallow >= 3.5`, but fallow 2.104.0
  already emits 7 (#8). It now says `checkride reads schema_version 7 and
  later`.
- **A red gate points the agent only at files this run wrote.** It sent the agent to
  `.check/digest.md` whenever the file existed, one an earlier run left
  included, and to `.check/summary.json` otherwise, whether or not this run
  had written it. It now points at the digest only when this run wrote it, the
  summary only when this run wrote that, and, where the `check` script failed
  before checkride ran, as `tsc --build && checkride` can, no `.check/` file
  at all: it says to run the check to see why.
- **The agent instructions pass npm a flag past `--`.** In an npm repo the
  stanza's tight-loop commands read `npm run check --bail`, and npm keeps a
  flag after the script's name for itself, so that ran the whole check
  without bailing, as `--only` and `--changed` ran it unnarrowed. They now
  read `npm run check -- --bail`, as the gate already runs the check.
- **A checkride the `check` script can't find is a launch refusal, not a red.**
  In a repo whose `check` script runs checkride but whose dependencies were
  never installed, the script's shell prints `sh: checkride: command not
  found`, or dash's `sh: 1: checkride: not found`, and the package manager
  fails, pnpm with exit 1, as it does for a failing check. So a gate run by a
  checkride from outside the repo, a global install or the bundled plugin's,
  reported a red and sent the agent to fix a check that never ran, and so did
  `triage` under pnpm. The gate now says it could not run, names the install,
  `<pm> install` where the repo declares checkride and `<pm> add -D
  checkride` where nothing does, and stands down, as the generated hook does
  when it finds no checkride to start. `triage` reports `could-not-start`
  where the package manager exits 1, as pnpm does, and off-contract where it
  exits 127, as npm, yarn and bun do. Only the `check` script's own shell's
  line counts: the same line a recursive run prefixes with one of its
  packages, as `pnpm -r` does, is still a red, since another package's checks
  may have run.
- **The digest holds to its budget.** Its first section was kept whole
  whatever its size, so a check that prints its report as one compact JSON
  line, as knip does, made the digest that whole report: 83 KB for 4,000
  unused files, against a budget of 8,000 bytes. A first section past the
  budget is now cut where it runs out, with a line saying so, and the
  section's `Raw:` line names the file holding the rest. The note naming the
  failing checks a full digest leaves out now fits within the budget too,
  where it went on top of it.

### Contract

#### Not additive

- Changed: a `checkride baseline` capture, `init --baseline`'s included, skips
  each check whose adapter has no parser the baseline keys with, recording it
  skipped with `baseline: <adapter>'s output adds no key`, where 0.18 ran it,
  and its summary's `run.partial` is `true`. The baseline file it writes is
  unchanged.
- Changed: fallow's `health` keys for a `<component>` and a markup file's
  `<template>` carry no position, where 0.18 appended `:<line>:<col>`. A
  baseline holding the old form reads it as the new one.
- Changed: eslint and biome have parsers, so `checkride baseline` records a
  `lint` check either one runs, `init --baseline` grandfathers a failing one
  instead of disabling it, and a masked run lists its findings as new keys.
- Changed: tsc's parser keys the baseline, its key's message the first line
  of tsc's with what tsc filled in written `…` (each quoted span in single
  quotes, double quotes or backticks, the list a "following …:" message ends
  on, and every run of digits), so `checkride baseline` records a `types`
  check tsc runs, `init --baseline` grandfathers a failing one instead of
  writing `"types": false`, and a masked run lists its findings as new keys,
  each key's findings beneath it on stderr as tsc printed them. A tsc run
  that stopped short of some errors (a syntax error, a diagnostic on a
  `.json` file or with no file, `TS6305`, a tsc killed or crashed part way,
  or any error under `--stopBuildOnErrors`, or under a `--build` of project
  references before TypeScript 5.6) masks nothing and prunes nothing, and
  `init`, with or without `--baseline`, leaves its `types` on rather than
  writing `"types": false`. go build's, cargo check's, mypy's and
  basedpyright's errors stay unkeyed, since each tool can stop before it
  reports every one, and so do terraform validate's and trivy's.
- Changed: a fallow check whose output is fallow's own error report records
  `exit_code: -1` and a `reason`, where 0.18 recorded fallow's exit code and
  no reason.
- Changed: a red gate's instruction names `.check/digest.md` and
  `.check/summary.json` only when this run wrote them, and points at no `.check/` file
  when it wrote no summary, where 0.18 named the digest whenever the file
  existed and the summary otherwise.
- Changed: stderr lists the first ten of a check's keys with new findings,
  then how many more, where 0.18 listed every one.
- Changed: a `check` script whose shell finds no `checkride` is a could-not-run
  the gate stands down on, naming the install, and, where the package manager
  exits 1, as pnpm does, `triage`'s `could-not-start`, where 0.18 reported a
  red that blocked.

#### Additive

- `baseline` takes `--only` and `--skip`, and so does `baseline --versions`.
- `isParseable` answers `true` for `eslint` and `biome`.
- The exported `RunOptions` takes `fingerprintableOnly`.
- A summary check's `reason` is present on a failed check a committed
  baseline couldn't mask because its tool stopped short of some errors (tsc's),
  saying why.
- The exported `ProbeFailure` takes `stopped`, marking a `setup` failure whose
  tool ran but stopped short of some errors.
- A red `--digest` run prints its digest on stderr, last, below the
  `report:` and `digest:` lines and the notices beneath them.
- A red gate's `reason` and `followup_message` carry this run's digest below
  the instruction.
- The summary takes a top-level `digest`, present when `--digest` was given
  and a check failed, holding the text of `digest.md`.

## [0.18.0] - 2026-10-24

### Changed

- **A Nix dev shell's Rust toolchain runs the checks a toolchain file pins.**
  Only rustup reads a `rust-toolchain.toml`, so without `rustup` on `PATH`
  every rust check under one failed: `cargo check`, clippy, rustfmt and the
  cargo plugins alike. That held even in a dev shell that rust-overlay's
  `fromRustupToolchainFile` or fenix's `fromToolchainFile` built from that
  very file (#9). Without rustup, such a check now runs on the shell's
  toolchain where the file names an exact release, such as `1.85.0`, and each
  executable its cargo subcommand runs is the shell's copy of it, by the
  version its store path names: `cargo` and `rustc` for every check,
  `cargo-clippy` for `clippy`, `cargo-fmt` and `rustfmt` for `fmt`, and
  `rustdoc` for `test` and `doc`, a custom check's `cargo fmt` included. A
  pre-release such as `1.85.0-beta.7` doesn't count. It records
  `pin_source: "rust-toolchain"` with that release, as a run through rustup
  does, so a baseline captured under one sees the same copy under the other.
  A channel only rustup resolves to a release, such as `stable` or `1.85`,
  still fails, and so does a shell at another release or without one of those
  executables, naming each copy and the release the file asks for. A cargo
  plugin such as nextest builds through the shell's `cargo` on the same terms,
  and still runs the copy its own pin names. `doctor` asks the run's launcher
  about `cargo`, clippy and rustfmt, so it reports what a run does for them.
  The store names were checked against both shells as Nix 2.35.4 built them on
  aarch64-linux, and [Packs](./docs/packs.md#pin-sources) has the rules.

### Contract

#### Not additive

- Changed: a check a toolchain file pins, run without `rustup` on `PATH`
  where a Nix dev shell's toolchain is the exact release the file names, runs
  and records `pin_source: "rust-toolchain"` with that release, where 0.17
  refused it. A cargo plugin under such a file runs there too.

## [0.17.0] - 2026-10-22

### Added

- **A baseline key grandfathers as many findings as it was captured with.** A
  key names a finding by its file, rule and message, with no line, so two of
  one finding in a file share a key, and grandfathering one grandfathered any
  number: on a Go workspace 476 golangci-lint findings fit into 309 keys, and
  adding a second unchecked `x.Close()` to a file that had one passed (#14, #8).
  `checkride baseline` now counts each check it captures: `counts` in
  `checkride.baseline.json` records each key found more than once with how many
  times, and a key it doesn't list grandfathers one. A finding past a key's
  count is new and fails the check, listed on stderr with both numbers, as in
  `(3 found, 2 grandfathered)`. The ratchet lowers a count as findings are
  fixed and never raises one, `checkride baseline --versions` lowers one too
  and leaves a check that found more, `recover`'s union keeps each current
  key's count, and `checkride baseline diff` lists each key whose count
  changed under `recounted`. A baseline captured by an earlier release has no
  `counts`, and each of its keys still grandfathers any number of findings, so
  upgrading changes no verdict: run `checkride baseline` to count them, and
  review the diff. A summary's `baselined` now counts the findings the
  baseline grandfathered, which the contract always said, rather than its
  keys, and the ratchet's and capture's stderr lines count findings too.
- **What failed a baselined check is in the files an agent reads.** stderr
  listed a check's new findings apart from its grandfathered ones, but the
  artifacts the gate points an agent at didn't: `digest.md` listed the first 10
  of 311 findings, all grandfathered, with the 2 new ones in "… 301 more", and
  `summary.json` and `triage` gave only counts (#13). A check that fails on
  findings its baseline doesn't grandfather now records `new_count` and `new`,
  the first 50 of their keys, in `summary.json`; its digest section lists those
  and counts the grandfathered ones; and `triage` names the first few beneath
  its line. A `go test` check's digest section, which showed the last raw JSON
  events and so never a test's name, now lists each failing test with the last
  lines it printed, each test still running when a timeout stopped the run,
  and the compile error of a package that failed to build, and its status
  line names the tests, up to 10 of each. And a check that never
  reached a verdict records what stopped it as its `reason`, such as
  `timed out after 600s`.
- **A narrowed run says what a full run would prune.** A run with `--only`,
  `--skip` or `--changed`, or one `--bail` stopped early, never prunes
  `checkride.baseline.json`, so an agent loop behind a
  `"gate": { "changed": true }` profile never learned that the baseline held
  fixed debt, and a fix reverted inside the loop never showed (#21). Such a
  run of the repo's own now says, on stderr, how many grandfathered findings
  the checks it ran no longer report, which a full run would prune. It counts only
  the checks that read every file they cover, not one whose `changedArgs` ran
  or whose Go packages `--changed` narrowed, so the count is a floor.
  [Getting started](./docs/getting-started.md#when-the-gate-is-too-slow) says
  where pruning happens instead.
- **A run says which ts configs no check reaches.** In a workspace whose root
  only installs tools, with a `tsconfig.base.json` and no `tsconfig.json`,
  and vitest only in its packages, the one ts target at `.` ran oxlint alone:
  `types` and `test` found no tool, and nothing said 17 nested `tsconfig.json`
  files went unchecked, so an agent reading the stanza's active checks
  believed TypeScript was covered (#12). A run now warns beneath its summary,
  for each ts target whose `types` or `test` found no tool while configs for
  it sit in the packages below, naming them and the fix: a root
  `tsconfig.json` whose `references` name them, or a root vitest config whose
  `projects` do, or one ts target for each package in place of the one at
  the root. `doctor` gives it an
  `unchecked ts configs` row, `init` prints it, and the AGENTS.md stanza names
  it under `Not covered`. It fails nothing, and `unclaimed.ignore` quiets it.
  [Polyglot repos](./docs/polyglot.md) has the fix.

### Changed

- **golangci-lint shows every issue it finds.** The go pack ran golangci-lint
  with its default caps, which show at most 50 issues a linter, 3 with one
  message, and one a line across linters, so on a 60-module workspace a run
  showed 136 of 476 issues: errcheck stopped at 50 of 205, and gosec at 10 of
  92 (#10). A baseline captured from it grandfathered under a third of the
  debt, the hidden findings surfaced as new as the visible ones were fixed,
  and the counts were wrong. The `lint` check now passes
  `--max-issues-per-linter=0 --max-same-issues=0 --uniq-by-line=false`, which
  change what golangci-lint shows, not what it finds, and override an
  `issues:` block in the repo's config. `run --fix` is unchanged: it fixes
  before the caps apply. A Go repo with a baseline will see the findings the
  caps hid as new on its first run: have a human review them and run
  `checkride baseline`, which counts each key's findings too.
- **Discovered targets whose names collide get names that say what they
  check.** With ts and go both rooted at `.` and two Terraform roots named
  `infra`, discovery named the targets `app`, `app-2`, `infra` and `infra-2`,
  and the AGENTS.md stanza listed checks such as `app-2:lint` (#18). Every
  target in a collision now takes a longer name, whatever order discovery
  found them in: targets that share a root take their pack's name (`ts`,
  `go`), targets at different roots the shortest run of their root's trailing
  segments that tells them apart (`api-infra`, `web-infra`), and one that
  would take a slot's or a reserved name its pack's name after its own
  (`test-ts`), with a number only when nothing else is free. A custom check's
  name in the config counts as taken, which before made `init` stop with a
  config error. `unclaimed` suggests names by the same rule. A target with a
  name of its own keeps it, so most repos see no change.

### Fixed

- **`init --baseline` grandfathers the targets it discovers.** Existing-mode
  `init` ran each adopted check and captured the baseline before it wrote the
  targets it discovered, so both saw only the root's own pack: on a monorepo
  whose go, terraform and bash targets discovery found, `init` probed the ts
  root alone, and the first `pnpm check` was red on 309 un-baselined
  `go:lint` keys until a separate `checkride baseline` (#11). `init` now plans
  the config it would write, the discovered targets included, runs each
  default-on check it resolves, a dry run's too, never an opt-in one, a custom
  check or `unclaimed`, and names each by its check name, such as `api:lint`.
  A failing check it disables is written `false` in its own entry, a target's
  under that target's `checks`, in a repo with its own config for each target
  it declares there, and under `--baseline` the capture runs after the config
  declares every target. In a repo whose config
  already declared targets, a failing target check was never grandfathered,
  since the probe named it `api:lint` and adoption looked for `lint`; it is
  now.
- **A Terraform root module nested in another is validated.** A root module
  with its own `.terraform.lock.hcl` below another, `infra/registry/` under
  `infra/`, was claimed by the outer target, whose `terraform validate` never
  reads it, since no module call does, so no check validated it (#20).
  Terraform targets may now nest, and discovery proposes each such root as a
  target of its own that runs `validate` alone, with `lint`, `format` and
  `security` off, since the outer target's `tflint --recursive`,
  `fmt -recursive` and `trivy config` already read its files. `target add`
  switches them off in a terraform target it adds inside or around another,
  and `unclaimed` suggests a target above one, saying to switch them off in
  the one it holds.
- **The generated gate script passes shellcheck.** Once a bash target covered
  the repo root, `.claude/hooks/checkride-gate.sh` and its Cursor twin were
  findings of their own: SC2016 for the backticks its messages quote on
  purpose, and SC1003 for the `tr` set a preflight's output runs through
  (#19). The script now switches SC2016 off for the whole file, on the line
  after the shebang, and says why in its header, and the `tr` set is written
  so shellcheck doesn't read it as a quote escape. A repo picks up the new
  script on its next `checkride agent-setup` or `init`.
- **`init --dry-run` writes nothing, `.check/` included.** Existing-mode
  `init` runs the checks it adopts once to see which fail, and that run wrote
  its summary and raw output into `./.check/` before any `.gitignore` covered
  it, so a dry run left an untracked directory behind (#17). The run now
  writes to a temporary directory it removes afterwards, under `--dry-run`
  and otherwise, since `init` reads only the outcomes it holds in memory.
- **`doctor` no longer reads an empty `node_modules` as installed.** After a
  failed `pnpm install` left an empty `node_modules/` behind, `doctor` printed
  `✔ install  node_modules + lockfile` (#15). The install row now asks for the
  file each package manager writes as an install finishes: pnpm's
  `.modules.yaml`, npm's `.package-lock.json`, and Yarn's `.yarn-integrity`
  or, under Berry's node-modules linker, `.yarn-state.yml`. bun writes none,
  so for bun the row asks for a package in `node_modules/`. Without it the row
  is `missing`, says no install finished there, and names `<pm> install`, so
  `doctor` exits 1, as it does with no `node_modules/` at all.
- **A package manager's refusal reads as one, not as a parse error.** With
  pnpm 12 on `PATH` and a `packageManager` pin of `pnpm@11.x`, pnpm refuses
  every command, `--version` included, and `doctor` reported "Could not parse
  `pnpm --version` output" (#16). A `--version` probe that exits non-zero now
  says why on its row: the pin and the pnpm it refused, read from pnpm 11's and
  12's own wording, or the first line naming an error. npm, yarn, bun and git,
  which `doctor` checks for presence only, read `unknown` with that line, or
  with the timeout, rather than `ok` when `--version` fails or times out, so
  `doctor` exits 1 there. A check that pnpm refuses this way names the pin
  beneath its red status line. The gate stands down on it, as it does on
  pnpm's `ERR_PNPM_OTHER_PM_EXPECTED` and corepack's refusal of another
  manager, since the fix is the machine's package manager, not an edit: the
  generated hook, when the package manager it launches checkride through fails
  `--version` as well, rather than reporting that checkride didn't answer, and
  `checkride gate` itself, started through mise or from `PATH`, when the
  `check` script's launch is refused. A repo picks up the hook on its next
  `checkride agent-setup` or `init`. And each `digest.md` section now quotes
  the line the check's status line printed, or its refusal, above the
  excerpt, so a pnpm error that a stray `undefined` line led no longer stands
  alone.

### Contract

#### Not additive

- Changed: the gate counts a pnpm the repo's `packageManager` pin refuses,
  and a `packageManager` that names another manager, among the refusals only
  the environment can fix, so it stands down on them where 0.16 blocked. The
  generated hook stands down when the package manager it launches checkride
  through fails `--version`, where 0.16 blocked once as checkride not
  answering. The contract names the pin among its examples.
- Changed: the exported `InitOptions`'s `probeFailures` is asked about each
  check by its check name, `api:lint` for a target's, and handed the config
  the checks resolve under as a third argument, where 0.16 passed the root
  pack's slot names alone. `InitResult`'s `grandfathered`, `disabled` and
  `setup` name checks the same way.
- Changed: two terraform targets may nest, which config validation refused
  in 0.16, and discovery proposes a lock-file root below another as a target
  of its own, whose `checks` switch `lint`, `format` and `security` off, as
  `target add` does for a target inside another of its pack.
- Changed: discovery and `unclaimed` name colliding targets by pack or by
  their roots' trailing segments, where 0.16 numbered all but the first, so a
  `--discover` run in such a repo names its checks, its `.check/<target>/`
  directories and its summary's `targets` differently.
- Changed: the go pack's golangci-lint `lint` check runs with
  `--max-issues-per-linter=0 --max-same-issues=0 --uniq-by-line=false`, so its
  `argv`, its `lint.json` and the keys it reports include findings 0.16 hid.
- Changed: a summary check's `baselined` counts the findings the baseline
  masked, where 0.16 counted their distinct keys, so two grandfathered
  findings under one key count 2, not 1.
- Changed: `checkride baseline` writes `counts` for every check it observes
  that holds a key, and a run fails a check that finds more of a key than its
  count. A file written before this release is uncounted, and masks as before.
  A release before this one drops `counts` when its ratchet rewrites the file.

#### Additive

- `checkride.baseline.json` and its schema take `counts`, and the reader's
  tolerance rules cover it. `baseline diff --json` takes `recounted` and
  `recounted_count`.
- `doctor` reports an `unchecked ts configs` workspace row, and the AGENTS.md
  stanza a `Not covered` line, when a ts target leaves configs below it to no
  check.
- The exported `Pack` type takes `nests`, which the terraform pack sets: its
  targets may nest, and a nested one switches the slots `nests.off` names off.
- The exported `Adapter` type's `options.unclaimed` takes `taken`, the names
  a suggested target can't have.
- A summary check and its schema take `new_count` and `new`, and the exported
  `SummaryCheck` type takes both. A failed check's `reason` is also present on
  one that never reached a verdict (`exit_code: -1`), naming what stopped it.

## [0.16.0] - 2026-10-22

### Added

- **A Nix dev shell's tools count as pinned.** Inside `nix develop`, a tool
  from the Nix store read as `unpinned (from PATH)`, and `doctor` suggested
  `mise use` for a copy the repo's flake already fixed (#9). Where a
  `flake.nix`, `flake.lock`, `shell.nix`, `default.nix`, `devenv.nix`,
  `devbox.json` or `.flox` sits between the check and the repo root, a copy
  the shell put on `PATH` now records `pin_source: "nix"`, with the version
  its store path names as `tool_version`, and passes `requirePins`. That
  holds for `nix develop`, `nix-shell`, nix-direnv, devenv, devbox and flox.
  A user's own profile, such as `~/.nix-profile`, stays unpinned: it's the
  machine's, not the repo's. `doctor` reads the copy the same way and lists
  no unpinned tool for it. [Packs](./docs/packs.md#pin-sources) has the rules.
- **The baseline records which copy of each tool captured its keys.** A key
  carries the tool's own wording, so a baseline captured with one golangci-lint
  and checked with another reported 3 "new" findings and lost 6 keys with no
  code change (#9). `checkride baseline` now writes `captured_with`: for each
  check whose tool resolved through a pin source, that source and the version
  it named, and for a go check the Go release it ran on. Every go check
  records that release as `toolchain_version`, read without running `go`,
  since golangci-lint compiles gofmt and its type checker in, and a Nix bump
  can move Go under a golangci-lint that keeps its name. A run whose copy
  differs, by a Go release on another minor line, by version where both sides
  name one, and by source otherwise, still fails on a new key. The difference
  is named in the summary as `baseline_captured_with`, in a `baseline:` line
  on stderr, which says how many keys are new and how many the ratchet held
  back, and in the check's digest section when it fails. The ratchet prunes
  none of that check's keys, so a run with a different toolchain can't prune
  keys CI's still reports. A baseline captured before this release has no
  record, and ratchets as it always has.
- **`checkride baseline --versions` records a tool upgrade, and grandfathers
  nothing.** After an upgrade, a check whose copy differs from its
  `captured_with` record is held back from the ratchet, and a re-capture would
  grandfather whatever else was new in the run. `--versions` runs the checks
  as a capture does. Then, for each check that ran to a verdict, reported no
  key its entry lacks, and ran a copy the repo's pins chose, the Go it ran on
  included, it records that copy and prunes the keys the copy no longer
  reports. Every other check is left as it was, and stderr says why: it didn't
  run, it reached no verdict, it reported new keys, or its tool or toolchain
  came from the machine rather than a pin. It never adds a key, so an agent
  may run it, and the check skill says when. A drift notice with no new keys
  names it, and one with new keys asks for a human's review.

### Changed

- **`doctor` says when a tool on `PATH` doesn't turn its slot on.** A tool only
  a Nix dev shell provides, such as a shellcheck with no `.shellcheckrc` and
  no pin, turned no slot on, and `doctor`'s hint never said the copy was
  there, or that a config entry would run it (#9). An empty slot whose tool
  `PATH` holds, in a pack whose chain would run that copy, now leads with it,
  as in `shellcheck is on PATH (0.10.0, nix), but nothing in the repo turns
  the slot on`, and every hint that names what would turn a tool on, in
  `doctor`, the run's vacuous-green warning and `qa`, adds naming it in
  `checkride.config.json`. [Packs](./docs/packs.md#the-bash-pack) shows the
  one entry that runs shellcheck from a Nix shell, and why the shell isn't
  read.
- **A tool mise pins records the version mise ran.** A check whose tool a
  `mise.toml` pins recorded only `pin_source: "mise"`, so a run after a
  `mise.toml` bump looked the same as one before it. The `mise` source now
  asks `mise which --version <tool>`, the one spawn that already confirmed the
  pinned copy is installed, and records the version mise resolved the pin to
  as `tool_version`: `0.11.0` for `shellcheck = "0.11"`, and none for a pin
  such as `system` that names no release. The tool is still never run to ask.
  A tool the `--pins` file pins records the release `mise where` resolved its
  version to, `2.14.0` for a `2.14`, as `doctor` already reported it. `doctor`
  asks the run's launcher about a tool mise pins, so a version mise hasn't
  installed reads as missing, with the refusal a run fails with, and its pin
  column shows the version a run records.
- **oxlint runs type-aware only where `oxlint-tsgolint` is a dependency.**
  `--type-aware` runs tsgolint, and a repo that lints with plain oxlint and
  never installed `oxlint-tsgolint` had a `lint` check that failed on every
  run, which `init` then adopted as disabled (#9). The check now passes
  `--type-aware`, in a run and under `checkride fix`, only where a
  `package.json` from its directory up to the repo root declares
  `oxlint-tsgolint`, and runs plain oxlint elsewhere, which `--static-only`
  keeps. A new project from `init` declares both. When oxlint still can't
  find tsgolint (declared but not installed, or `options.typeAware` in its
  config), the red check says what to do beneath its status line.
  [Packs](./docs/packs.md#type-aware-linting) shows how to name the arguments
  yourself.

### Fixed

- **`init` says why each failing slot failed, and leaves on one that can't run
  yet.** Existing-mode `init` disabled, or under `--baseline` grandfathered,
  every adopted check that failed its first run, so a tool `package.json`
  declares and nothing installed read as debt: the dry run listed it as
  grandfathered, and the capture then kept "0 previous key(s)" for it (#9). A
  check that can't run until the repo is set up (a refusal, a setup step its
  output names, or a run that reached no verdict) now stays enabled, is never
  grandfathered, and is listed as `left on, can't run until set up`, with what
  it needs. Every other failing slot is disabled or grandfathered as before,
  with its cause beside its name, such as `lint (3 finding(s))`. A `pnpm exec`
  that finds no copy of a declared tool names `pnpm install` beneath the red
  check's status line, and a fallow slot whose report never arrived now names
  what stopped it there too, a timeout included, rather than only that the
  report wasn't JSON.
- **The stanza reaches Claude Code in a repo with its own CLAUDE.md.** Claude
  Code reads AGENTS.md on its own only while a repo has no `CLAUDE.md`,
  `.claude/CLAUDE.md` or `CLAUDE.local.md`. `init` left an existing CLAUDE.md
  alone, so the stanza never loaded (#9). `init` and `agent-setup` now add one
  `@AGENTS.md` line to the end of a CLAUDE.md that doesn't import AGENTS.md,
  keep every other byte, and say so in their summary. The CLAUDE.md they write
  imports AGENTS.md instead of linking to it: a link left opening the file to
  the model, and in a repo with no CLAUDE.md the old pointer switched off
  Claude Code's own read of AGENTS.md. A CLAUDE.md that is exactly the old
  pointer is replaced, and one that is a symlink is never written through.
  `doctor` gains an `agent instructions` row that warns when a CLAUDE file
  keeps the stanza from loading.

### Contract

#### Not additive

- Changed: a 0.13 TypeScript repo that declares `oxlint` but not
  `oxlint-tsgolint` resolves its `lint` check without `--type-aware`, a
  deliberate exception to legacy invariance. The invariance golden is
  re-recorded for the five examples it reaches, and the oxlint adapter's
  `description` reads "Oxlint, type-aware with oxlint-tsgolint".
- Changed: in a repo with Nix files, a tool a Nix dev shell put on `PATH`
  records `pin_source: "nix"` and a `tool_version` where 0.15 recorded
  `path`, runs under `requirePins` where 0.15 refused it, and drops out of
  `doctor`'s unpinned tools.
- Changed: a check whose tool resolves through `mise` records the version mise
  resolved as `tool_version`, where 0.15 promised none, and absence is part of
  the summary's shape. A tool the `--pins` file pins records the release
  `mise where` resolved the file's version to, where 0.15 recorded the file's
  own string.
- Changed: `doctor` reports a tool mise pins as missing, with the run's
  refusal, when mise can't run the pinned copy, where 0.15 reported it present
  whenever `mise` was on `PATH`. Its row's `found` names the spawn, as the
  rows for a language's own pin files do.
- Changed: existing-mode `init` leaves enabled a slot whose check failed for
  want of setup, where earlier releases disabled it, or grandfathered it under
  `--baseline`, and its summary names each failing slot's cause.
- Changed: the ratchet prunes none of a check's keys when the check ran
  another copy of its tool than `captured_with` records. `checkride.baseline.json`
  gains a third top-level field, which a release before this one drops when
  its ratchet rewrites the file. Two branches capture byte-identical files
  only with the same tools as well as the same debt.

#### Additive

- `pin_source`, the summary schema's enum and the exported `PinSourceName`
  type take `nix`. The contract now says outright that `pin_source` gains
  values additively.
- `checkride.baseline.json` and its schema take `captured_with`. A summary
  check, its schema and the exported `SummaryCheck` type take
  `baseline_captured_with`.
- A summary check, its schema and the exported `SummaryCheck` type take
  `toolchain_version`, the release of the toolchain a go check ran on, which a
  `captured_with` record and `baseline_captured_with` carry too. The exported
  `Pack` type takes `toolchain`, which the go pack sets to `go`.
- `checkride baseline` takes `--versions`, which adds no key and writes a
  check's `captured_with` record only as its rule admits.
- The package exports the `ProbeFailure` type, which `InitOptions`'s
  `probeFailures` may return in place of a slot's name, and `InitResult`
  takes `setup`, the slots left on until the repo is set up.
- `init` and `agent-setup` promise what they do to CLAUDE.md: one
  `@AGENTS.md` line added to a file that doesn't load AGENTS.md, every other
  byte kept, nothing written on a second run.
- `doctor` reports an `agent instructions` workspace row.
- The exported `Adapter` type takes `flagDeps`: the arguments that need a
  package the repo installs beside the tool, which resolution drops where no
  `package.json` declares one.

## [0.15.1] - 2026-10-20

### Added

- **The plugin installs from checkride's own marketplace.** The repository now
  carries `.claude-plugin/marketplace.json`, which lists the `checkride`
  plugin and fetches it from the published npm package, so
  `/plugin marketplace add robmclarty/checkride` and then
  `/plugin install checkride@checkride` install it with nothing else
  involved. The README, `docs/plugin.md` and the site name that pair, and a
  test holds the entry to `plugin.json`'s name and the package's.
- **A worked example for a polyglot repo, and a Languages page.**
  `docs/polyglot.md` takes a repo with a TypeScript app, a Go API, OpenTofu
  and shell scripts from install through `init`, pins, the daily loop, debt
  and CI, with the real output at each step. The site gains `languages.html`,
  linked from every page: the seven packs and their tools, targets, pin
  chains and the offline spawn, and the mise route for a repo without Node.
  `docs.html` gains a section on checking a repo you don't own, and the docs
  and site were swept for 0.15's features and stale facts.

### Changed

- **Discovery proposes a workspace root's packages when the root runs no ts
  tool.** A root `package.json`, `pnpm-workspace.yaml` or `tsconfig.json`
  still proposes one ts target at the root when the root runs a ts tool of its
  own: a config entry picks one, or detection finds a default ts check's
  config file or package there. A root that only installs tools now proposes
  each top-most package below it instead, lists its `package.json` in
  `unclaimed.ignore`, and leaves the shell scripts outside those packages to a
  bash target. It used to propose a root target that checked nothing yet
  claimed every package and script, so in a polyglot repo `init` left the
  TypeScript app and the scripts unchecked. `init` writes the new targets, and
  `--discover` and `doctor --discover` check them.
- **A `tsconfig.json` marks a ts project for discovery,** as it already did
  for `unclaimed`. A directory with one and no `package.json`, such as a
  TypeScript app whose tools the root installs, is proposed as a target
  instead of left for `unclaimed` to fail on.
- **`init` adopts a repo whose projects all sit below its root.** A root with
  no marker of its own, its languages in subdirectories and nothing at the
  root but a `README.md` or a `mise.toml`, read as an empty directory, so
  `init` scaffolded a new TypeScript project into it, or refused when a
  scaffold file collided. `init` now reads it as an existing repo when
  discovery finds a project below the root, declares a target for each
  without inventing one at the root, and refuses `--lang` there as it does at
  a marked root.
- **A preset's top-level tool pick lands on the pack that has the tool.**
  Where it can't apply at the top level, because the repo declares targets or
  the pack its root marks has no such adapter, an `extends` preset's
  `"lint": "oxlint"` moves into `packs.ts.checks`, and a
  `"lint": "golangci-lint"` into `packs.go.checks`, reaching that pack's
  checks alone. It used to fail every repo with targets with a config error,
  and to switch a Go or Python root's own linter off. A pick the root's pack
  can run stays at the top level and deep-merges with the repo's entry as
  before, and the repo's own top-level picks keep their rules.

### Fixed

- **`doctor` probes a toolchain where the run finds it.** `go`, `gofmt`,
  `cargo` and the Terraform CLI are now probed through the run's launcher, as
  `go-mod-tool`, `rust-toolchain` and `uv-lock` tools already were. A root
  whose `.opentofu-version` names OpenTofu reports `tofu` at that release
  (`tf-version 1.13.1`), where it reported "Install `terraform`" and exited 1
  on a repo the run passed. Toolchain rows also name their pin source, `mise`
  or `path`, as the summary records it.

### Contract

#### Not additive

- Changed: discovery's ts rule. A root that holds a `package.json`,
  `pnpm-workspace.yaml` or `tsconfig.json` proposes a root ts target only when
  it runs a ts tool of its own; otherwise each top-most `package.json` or
  `tsconfig.json` directory below it proposes one, and a root `package.json`
  is listed in `unclaimed.ignore`. A `tsconfig.json` alone now marks a ts
  project for discovery. A repo whose root `package.json` runs nothing gets
  different targets from `init` and `--discover` than 0.15 proposed.
- Changed: `init` reads a directory with no root marker as an existing repo
  when discovery proposes a project below it, and refuses `--lang` there,
  where 0.15 scaffolded a new project.
- Changed: an `extends` preset's top-level pick for a target-scope slot moves
  into `packs.<pack>.checks` where it can't apply at the top level, so the
  merged config holds it there, and a repo with targets loads where 0.15
  exited 2.

#### Additive

- `doctor` rows for `go`, `gofmt`, `cargo` and `terraform` (or `tofu`)
  carry `pinSource` and, where that source names one, `toolVersion`.

### Internal

- The README's hero photo is replaced by an illustration of the gate, drawn
  in `hero.svg` and shipped as `hero.png` rendered with the site's fonts.

## [0.15.0] - 2026-10-20

### Highlights

- **Five language packs join TypeScript.** Bash, Go, Rust, Python and
  Terraform each bring their own tools, resolved through the repo's own pin
  files (`go.mod`, `rust-toolchain.toml`, `uv.lock`, `.terraform-version`)
  or a `mise.toml`, and run offline. A repo whose root holds a `go.mod`,
  `Cargo.toml`, `pyproject.toml` or Terraform root and no `package.json`
  runs that pack with no config at all.
- **Targets check each part of a repo from its own root.** Declare `targets`
  in the config, or let `checkride target add` and `init` propose them, and
  every target runs its pack's checks as `web:lint`, `api:test` and so on.
  `unclaimed` fails a run when code sits outside every target.
- **No Node required.** The repo pack's Node-free alternates, rumdl and
  typos, and the ast-grep and vale binaries fill its slots from `mise.toml`
  or `PATH`, and the stop gate, the hooks and the skills run
  `mise exec -- checkride` in a repo without a `package.json`.
- **Run checkride over a repo you don't own.** `--discover`, `--defaults`,
  `--pins`, `--static-only`, `--out`, `--config` and `--base` let a review
  agent or a CI job check a checkout with its own toolbelt and write nothing
  into it; `docs/consumers.md` walks through them.
- **Read a run's findings with `checkride/findings`.** One parser per tool
  serves 21 adapters, the same parsers the baseline keys with, so Go, Rust,
  shell, Python, Terraform, markdown and spelling findings join the baseline
  too.
- **Every check says why it runs and which copy ran.** A status line ends
  with its `origin`, the summary records `argv`, `pin_source` and
  `tool_version`, a check refused before it spawns says why, and `doctor`
  reports the same.
- **`--changed` runs less.** It skips the targets a change didn't touch, and
  narrows a Go workspace to the modules a change touched and the ones that
  import them.

### Upgrading from 0.14

A TypeScript repo that sets no new flag or config key runs the same checks,
in the same order, spawning the same commands, and its summary only gains
fields. These are the changes it can notice; each is described in full below.

- **One `checkride.baseline.json` diff.** The first full run prunes the
  oxlint and ast-grep warning keys that can't fail their check. In a repo
  with many open branches, land that prune once on the main branch, so each
  branch doesn't rewrite the file on its own.
- **`--skip` narrows `--only`**, on the command line and in a gate profile
  that sets both keys, so such a profile runs fewer checks.
- **A slot entry that only tunes the slot now tunes it**, so a `timeout` or
  `order` that used to be ignored applies.
- **A few config mistakes that were ignored now exit 2**, a malformed `gate`
  among them: 0.14 ignored a value it couldn't use, such as
  `"changed": "true"` or `"only": "lint"`, and a run now refuses it, while
  the gate blocks the turn naming it. A typo in `gate.only` or `gate.skip`
  stops the gate before it runs, and a top-level key nothing reads, such as
  `check`, prints a warning on stderr.
- **`links` skips more directories**: any named `fixtures`, `vendor`,
  `.venv`, `target` or `.terraform`, beside `node_modules` and the rest.
- **`--changed` without `origin/main` measures from `HEAD`.** Where the
  remote branch doesn't resolve, as in a sandbox clone, the run warns on
  stderr and hands vitest and jest `HEAD` instead of `origin/main`, so their
  argv changes there; 0.14 passed them a ref they couldn't read.
- **Status lines end with a tag** saying why each check runs, and `--only`,
  `--skip` and `--include` call an unknown name a token. Both are on stderr.
- **A root with no `package.json` or `tsconfig.json`** but a `go.mod`,
  `go.work`, `Cargo.toml`, `pyproject.toml`, `setup.cfg`, `setup.py`,
  `.terraform.lock.hcl` or `.tf` file is now checked as a project of that
  pack rather than as a ts one, so it runs that language's checks. See
  `docs/targets.md`.

### Added

- **A custom check can say it couldn't run here.** Give it a `skipExitCode`
  (an integer from 1 to 255) and exit with that code, and the run records it
  as skipped instead of failed: `ok: true`, `skipped: true`, `exit_code: null`,
  `duration_ms: 0`, no artifact, and a `reason` made of its last stderr line
  followed by `(exit N)`. It stays out of `checks_run`, so a run where every
  check skipped itself is a vacuous green, and `--strict` exits 2 on it.
  `checkride fix` reports the check's fix command as skipped the same way.
  Until now a wrapper that couldn't run had to choose between a red that
  wasn't a finding and an exit 0 that verified nothing (#6). See
  `docs/tools.md`.
- **Point a run at another config with `--config <path>`.** Run, `doctor`,
  `fix` and `baseline` read the named file instead of
  `./checkride.config.json`, and `CHECKRIDE_CONFIG` does the same when the
  flag is absent. The file's relative `extends` resolve against the file, so a
  base branch checked out beside the PR keeps its own presets. A named file
  that's missing exits 2. A run whose config sits outside the repo never
  ratchets `checkride.baseline.json`, since it doesn't speak for the repo; a
  config inside the repo, and `checkride baseline`, write as they always have.
  The stop gate strips `CHECKRIDE_CONFIG` from the check it runs (#7).
- **See what a change grandfathers with `checkride baseline diff [<ref>]`.**
  It compares the working-tree `checkride.baseline.json` with the copy
  committed at `<ref>` (default `HEAD`) and prints the keys added and removed
  per check, or one JSON object under `--json`. A file missing on either side
  reads as empty, so a ref from before the baseline lists every key as added.
  It writes nothing and exits 0 whenever it ran; a ref that names no commit, a
  missing git, or a file it can't parse exits 2. `checkride baseline` itself
  now rejects a stray argument instead of ignoring it, so a misplaced `diff`
  can't rewrite the file (#6).
- **Every check says why it runs.** Each status line now ends with a tag:
  `[config]` when `checkride.config.json` (or a preset it extends) names the
  slot, `[detected: <file>]` when detection picked the tool, `[built-in]` for
  a check that needs no tool, like `links`, and `[custom]` for a custom check.
  The summary records the same fact as `origin`, with `detected_by` naming the
  signal: the detect file, `package.json: <dep>` or
  `package.json: scripts.<name>`. `checkride doctor` ends its slot rows with
  the same tag, which replaces the "Detected via" clause in its hints. A
  repo that runs eight checks while its config names three can now see where
  the other five came from (#6).
- **A check refused before it spawns says why.** A tool the project never
  installed, a setup step such as `terraform init` not yet run, or `prose`
  exemplars that are missing fail the check with exit 1 before anything
  spawns, and the reason used to sit only in its `.stderr.txt` under a bare
  red status line. The refusal's first line now prints under the ✘, the
  summary records it as the check's `reason`, and `checkride triage` lists
  it beside the failing check.
- **Choose what `--changed` measures from.** `--base <ref>`, then the
  `CHECKRIDE_BASE` variable, then a `changedBase` key in
  `checkride.config.json` name the base; with none of them it stays
  `origin/main`, the base vitest and jest had hardcoded. A check's
  `changedArgs` say `{base}` where the ref goes, and the vitest and jest
  adapters now do, so a repo that names no base spawns the same argv as
  before. A named base that doesn't name a commit exits 2. When `origin/main`
  itself doesn't resolve, as in a sandbox clone without that remote, the run
  measures from `HEAD` and warns on stderr instead of handing the tools a ref
  they can't read. The stop gate strips `CHECKRIDE_BASE` from the check it
  runs.
- **A summary says what the run covered and which commit it read.** Every
  `summary.json` now carries `run`, which lists the selection and consumer
  flags the run was given (`--only`, `--skip`, `--include`, `--all`,
  `--changed`, `--static-only`, `--discover`, and the files `--config`,
  `--defaults`, `--pins` and `--out` named) and says `partial: true` when the
  run saw less than the whole pipeline: `--only`, `--skip`, `--changed`,
  `--static-only`, or `--bail` stopping at a failure. That's the same test that keeps a run from ratcheting the
  baseline, so the two never disagree. Inside a git work tree it also carries
  `git`: the commit `HEAD` named, whether the tree held uncommitted or
  untracked changes, and under `--changed` the base it measured from. git is
  asked as the run starts, so a run normally waits no longer for it; it gets
  5 seconds before `git` is left out (#6).
- **A summary says exactly what each check ran.** Every check that spawned
  its own tool now records `argv`: the command and arguments as spawned,
  after package-manager translation, so a repo on npm sees
  `npx --no-install oxlint …` where the adapter says `pnpm exec oxlint …`,
  and a `--changed` run sees its base already in place. A tool that failed to
  start or timed out keeps the argv it was given. Built-ins, which checkride
  runs itself, and skipped checks record none (#6).
- **Send a run's artifacts somewhere else with `--out <dir>`.** The summary,
  the raw output and the digest land in `<dir>` instead of `.check/`, and
  `CHECKRIDE_OUT` does the same when the flag is absent. The summary records
  the directory as `run.out`, and every line that points at an artifact (the
  `report:` and `digest:` lines, the digest's raw pointers, and the `triage`
  and `qa` reports) names it: relative when it sits inside the repo, absolute
  when it sits outside. `baseline`, `triage` and `qa` take the flag too, and
  `doctor` probes that directory. `{out}` in a check's args, a custom check's
  included, expands to it. Two runs over one checkout with different `--out`
  values keep their artifacts apart, so a reviewer can run the base branch's
  config and the PR's at once. A directory outside the repo never ratchets
  `checkride.baseline.json`, though `checkride baseline --out` still writes
  it. `snippets` and `smoke` keep their scratch files in the repo's `.check/`,
  where generated files can resolve the repo's own modules, and skip instead
  of failing the run when it can't be written. The stop gate strips
  `CHECKRIDE_OUT` from the check it runs (#6).
- **Check each part of a repo from its own root with `targets`.** Declare
  named targets in `checkride.config.json` (`"web": { "lang": "ts", "root":
  "apps/web" }`) and the run checks each one once, from its root, as
  `web:lint`, `web:test` and so on, while `struct`, `docs`, `links`, `spell`,
  `prose` and top-level custom checks still run once for the whole repo. A
  target's slot takes its tool from the target's own `checks`, then
  `packs.<pack>.checks`, then the top level's, then detection at the target's
  root, and a top-level `timeout`, `order` or `optIn` reaches every target
  that doesn't set its own. A pack's custom checks run in each of its targets.
  Each target's output lands in `.check/<target>/` (or under `--out`), with
  `{out}` pointing there, so two TypeScript targets' vitest reports never
  overwrite each other, and scratch files sit under the target's own
  `.check/`. When the config drops a target, the next run deletes the files
  its checks wrote, and its directory once nothing else is left in it, so a
  folder of yours under `--out` that shares a target's name keeps your own
  files; nothing checkride didn't write is touched. The summary lists
  the run's `targets`, and each check says which `target`, `slot` and `pack`
  it belongs to and the `cwd` it ran from. Baseline keys for a target's checks
  sit under `<target>:<slot>` and name files from the repo root, so they stay
  valid when a later release moves where tools are run from. `checkride fix`
  runs a target's fixers from its root. A target's checks and fixers run
  under the package manager nearest its root, the first lockfile or
  `packageManager` field from there up to the repo root, so a workspace
  package that declares neither runs under the root's. Selection tokens such
  as `--only web` and `--only web:lint` now select these checks.
- **`--changed` skips the targets your change didn't touch.** With
  `targets`, a `--changed` run lists the paths that differ from the merge
  base of its base and `HEAD`, committed, staged, unstaged or untracked, and
  each check of a target with none under its root is skipped with
  `no changes under <root>`. `struct`, `docs`, `links`, `spell`, `prose` and
  top-level custom checks still run, and an affected target's checks get
  their `changedArgs` as before. Measuring from the merge base means work
  that landed on the base after your branch began doesn't count as your
  change. When git can't list the paths, as outside a git repository, every
  target runs and stderr says why. A repo without `targets` is unchanged.
- **Every spawned tool says which copy ran.** A check whose tool resolves
  through a pin source records `pin_source` in the summary: `js-lockfile`
  for a tool or package script the project's package manager runs. When a
  file read finds it, `tool_version` adds the version, for an npm tool the
  `version` in its `node_modules/<package>/package.json`; checkride never
  runs a tool to ask. A finding quoted from a run can now name the copy that
  produced it (#6). A custom check's own command, such as
  `node scripts/x.mjs`, still spawns as written and records only its `argv`.
- **Tools resolve through their pack's pin chain.** The launcher walks a
  pack's pin sources in order, and the first that declares a tool runs it.
  When that source can't, the check fails with exit 1 naming the source,
  rather than fall back to another copy whose version depends on the
  machine. The new `mise` source runs a tool that a `mise.toml` or
  `.mise.toml` in the repo names under `[tools]` as `mise exec -- <tool>`,
  with mise's auto-install switched off. A version mise hasn't installed
  fails naming `mise install`. A `mise.toml` mise hasn't trusted, as one that
  sets a tool option is until `mise trust` runs, fails naming `mise trust`
  with mise's own line on it, never the `mise install` that would trust the
  file as a side effect. The new `path` source runs a tool nothing declares
  from `PATH`, recorded as unpinned. With `requirePins: true` such a tool
  fails instead, with
  `<tool> is not pinned; pin it with: mise use <id>@<version>`. A ts root
  without `targets` still resolves every tool through the project's package
  manager alone, so no existing run changes. See `docs/packs.md`.
- **Check shell scripts with a `bash` target.** Declare one
  (`"scripts": { "lang": "bash", "root": "scripts" }`) and `scripts:lint`
  runs shellcheck over the target's scripts, writing `lint.json`, while the
  opt-in `scripts:format` runs `shfmt -d`, and `checkride fix` runs
  `shfmt -w`. Both tools resolve through `mise`, then `PATH`. A check runs
  over the target's file list: the files git lists under its root, tracked or
  untracked but not ignored (every file there outside git), kept by the
  target's `include` globs or, by default, every `.sh` and `.bash` file plus
  each extensionless file with a `bash`, `sh`, `dash` or `ksh` shebang, and
  dropped by its `exclude` globs. Globs take `**`, `*`, `?` and `{a,b}`. A
  target whose list matches nothing skips its checks with `no files matched`
  rather than failing them, and a list that would take a check's argv past
  200,000 bytes exits 2 before anything runs, naming `include` and
  `exclude`. Since neither tool needs a config file, each is detected by a
  `.shellcheckrc` (shellcheck only) or by a `mise.toml` that pins it, and
  `detected_by` names that pin as `mise.toml: shellcheck`. See
  `docs/packs.md`.
- **Check a repo's markdown, spelling, structure and prose without Node.**
  Once a repo declares `targets`, the repo-scope tools resolve through the
  project's package manager, then a `mise.toml` pin, then `PATH`, so the
  `ast-grep` and `vale` binaries can stand in for their npm packages. Two new
  adapters fill the slots that had only an npm tool: `rumdl` for `docs`
  (detected by `.rumdl.toml` or `rumdl.toml`, run with `--no-cache` so it
  writes nothing into the checkout, its findings in `docs.json`) and `typos`
  for `spell` (detected by `_typos.toml`, `typos.toml` or `.typos.toml`).
  Each comes after the npm default in its slot, so a repo with both configs
  keeps running markdownlint-cli2 and cspell, and `checkride fix` runs
  `rumdl check --fix` and `typos --write-changes`. A repo without `targets`
  whose root marks another pack, a `go.mod` for one, uses the same chain. One
  checked as ts, a `package.json`, a `tsconfig.json` or no marker at its
  root, still resolves every tool through its package manager alone, which
  can't install `rumdl` or `typos`, so neither detection nor a `--defaults`
  file picks them there: a ts repo resolves the same checks with or without
  a `_typos.toml` or `.rumdl.toml` beside it. See `docs/packs.md`.
- **Find the code no target checks with `unclaimed`.** Every run of a repo
  with `targets` now runs the repo-scope `unclaimed` check, which fails when a
  toolchain marker sits outside every target of its language, rooted at its
  directory or above it: `package.json` or `tsconfig.json` for ts, `go.mod`
  or `go.work` for go, `Cargo.toml` for rust, `pyproject.toml`, `setup.cfg`
  or `setup.py` for python, and `.terraform.lock.hcl` or a `.tf` file for
  terraform. It writes `unclaimed.json`, listing each such
  marker with the target that would claim it (`"gen": { "lang": "ts",
  "root": "tools/gen" }`), and prints the same on stderr. It leaves out
  `node_modules/`, `vendor/`, `.check/`, the output directory, `testdata/`,
  `test/fixtures/` and the like, and whatever `unclaimed.ignore` lists. A
  workspace whose root `package.json` sits above its ts targets needs
  `"unclaimed": { "ignore": ["package.json"] }`, since two ts targets can't
  nest. A repo without `targets` doesn't run it, even under `--all`, and
  `--only unclaimed` there records it as skipped with the reason. See
  `docs/contract.md`.
- **`doctor` says how the repo is checked and which copy of each tool
  runs.** It names the mode (`implicit` or `multi-target`) and lists the
  targets, names each check's row `<target>:<slot>` and looks for its tool
  from the target's root, and ends each row with the pin source the tool
  resolves through. A tool nothing pins gets its own row with the
  `mise use` that would pin it, a warning, or a failure under
  `requirePins: true`. A multi-target repo gets a row for the markers
  `unclaimed` would report, and a repo without targets one for another
  language's markers it sees, such as a `go.mod`, as a hint to declare
  targets. A tool a `mise.toml` pins is no longer reported missing from
  `node_modules`, and a root with no `package.json` gets an `n/a` install row
  instead of failing for a lockfile it never needs. A tool that resolves
  through a language's own pin file (`go-mod-tool`, `rust-toolchain` or
  `uv-lock`) is probed through the run's own launcher, as `--static-only`
  does: `ok` where it would spawn, naming what it spawns (`go tool
  deadcode`, `cargo clippy`, `.venv/bin/ruff`), and `missing` where it would
  refuse, with the refusal's cause and remedy as the hint; `unknown` stays
  for a pin source this checkride can't read. See `docs/packs.md`.
- **Gate a repo with no `package.json`.** The stop-hook gate, the hook
  scripts, the AGENTS.md stanza and the plugin skills now run checkride the
  way the repo does: `<pm> run check` wherever there's a `package.json`, as
  before; `mise exec -- checkride` in a repo whose root `mise.toml` pins
  `npm:checkride` or `github:robmclarty/checkride` (no standalone binary
  ships yet, so that second id waits on a later release); and the `checkride` on
  `PATH` otherwise, which `doctor` reports as the harness unpinned. Where
  nothing pins it, `doctor` and the gate name
  `mise use 'npm:checkride[allow_low_downloads=true]@<version>'`, quoted so
  zsh doesn't read the brackets as a glob. Where the root `mise.toml` is one
  mise hasn't trusted, which `mise exec` refuses in paranoid mode, the gate
  stands down naming `mise trust` rather than an install. The stanza lists a
  target's checks as `<target>:<slot>`. See `docs/packs.md`.
- **Installing checkride documents its two channels.** `docs/distribution.md`
  covers npm and the mise route, which pins `npm:checkride` with `node` beside
  it in a repo's `mise.toml` and is the supported way to run checkride in a
  repo without Node. A standalone binary, and the `github:` pin it would
  bring, wait for a later release. An end-to-end test installs a scaffold's
  `mise.toml` through a mise that finds no Node on `PATH` and runs
  `mise exec -- checkride --version`.
- **Declare a target with `checkride target add`.**
  `checkride target add scripts --lang bash --root scripts` adds the target to
  `checkride.config.json`, creating the file if needed, and names each tool
  its root already configures. `--add <a,b>` names the blessed tool for more
  slots, scaffolding a ts target's config under its root. In a repo with no
  targets yet, the implicit target becomes one of its pack named `app` (or
  `--root-name`) at `.`, the top-level entries for target-scope slots move
  into it, and `checkride.baseline.json`'s entries move from `lint` to
  `app:lint`, so the next run masks exactly what the last one did. A root
  that marks no pack becomes that target only when it configures a tool or
  an entry picks one, so `target add web --lang ts --root apps/web` in a
  repo with no root marker declares `web` alone rather than nesting it under
  an invented ts target at `.`. Each change is printed, and `--dry-run`
  writes nothing. A change that would break the config, such as a ts target
  nesting under `app`, exits 2 before anything is written. See
  `docs/contract.md`.
- **`init` in an existing repo proposes targets.** It reads the repo's files
  and proposes a ts target per top-most `package.json` (one at the root when
  the root has a `package.json` or `pnpm-workspace.yaml`) and a bash target
  where shell files outside the others gather. When that's more than the one
  ts project at the root, it prints the `targets` block and writes it the way
  `target add` does, moving entries and baseline keys into the root target,
  unless `--dry-run`. A repo with a root `package.json` and nothing else stays
  as it is, and a config that already declares targets is left alone.
- **The readers follow targets.** The digest, `checkride triage` and
  `checkride qa` read a target's artifacts from `<out>/<target>/` and name its
  checks `<target>:<slot>`. `triage` also finds a `.jsonl` artifact as raw
  output, and the digest points at the file the summary names as
  `output_file`, so a tool that printed a preamble before its JSON no longer
  sends the reader to a text file that was never written. `qa` gives each
  target its own ledger row and section. `docs/plugin.md` now says that `qa`
  reads `mutation.json` only where the repo's stryker `jsonReporter.fileName`
  writes it into the output directory.
- **`examples/polyglot-ts-bash` and `docs/targets.md`.** A TypeScript app and
  its shell scripts checked as two targets, run end to end: tsc from `web/`,
  shellcheck over `scripts/`'s file list, and `unclaimed` failing on a new
  package no target checks. `docs/targets.md` covers declaring targets, what
  each runs, the bash pack and `unclaimed`.
- **A check can write JSON lines.** A check whose `outputFile` ends in
  `.jsonl` keeps stdout in that file when every non-empty line parses as JSON
  on its own, the stream `go test -json` prints, byte for byte after any
  launcher preamble. A stream that mixes JSON lines and text stays whole in
  `<name>.stdout.txt`, and so does anything a check prints when it declares
  no `outputFile`, JSON lines included, as before. An adapter can also fail
  its check when the tool exits 0 but prints to stdout, the way `gofmt -l`
  lists unformatted files and exits 0: the check is red, keeps
  `exit_code: 0`, and says `<adapter> exited 0 but reported findings on
  stdout`. The Go pack's `gofmt` fails that way, and `go build`, clippy and
  `cargo check` capture their JSON lines as `.jsonl`.
- **Go targets, with Go's downloads switched off.** A target can declare
  `"lang": "go"`, with a root that holds a `go.mod` or `go.work`. Every check
  of a go target, the target's own custom checks included, runs with
  `GOTOOLCHAIN=local` and `GOPROXY=off` over the user's own values: a
  `go.mod` that asks for a newer Go fails naming that version instead of
  fetching it, and a module missing from the module cache fails at once,
  offline, with a line under the red check that says to run
  `go mod download` first. `GOFLAGS` is left alone, so a vendored module
  still builds with an empty module cache. A Go tool that `go.mod` declares
  in a `tool` directive runs as `go tool <bin>`, through the `go` a
  `mise.toml` pins or else the one on `PATH`. See `docs/packs.md`.
- **The go pack checks Go code.** A go target runs `go build` (`types`),
  `gofmt -l` (`format`, opt-in), golangci-lint or staticcheck (`lint`),
  deadcode (`dead`), `go test` (`test`) and govulncheck (`security`,
  opt-in), each from the target's root. A workspace root names each module
  its `go.work` uses, so `go build` and golangci-lint read them all. `go` and
  `gofmt` run through the `go` a `mise.toml` pins, and a staticcheck,
  deadcode or govulncheck that `go.mod` declares as a tool runs as
  `go tool <bin>`, recording the version `go.mod` requires. Two golangci-lint
  runs never overlap. `go build` writes no binary into the checkout, and
  govulncheck prints text, since its JSON output exits 0 even when your code
  calls a vulnerable function. Each tool's flags were checked against the
  versions this repo pins; `docs/packs.md` has the table.
- **`--changed` narrows a Go workspace to the modules a change touched.** At
  a go target whose root holds a `go.work`, `go build` and `go test` run only
  the modules a changed path lies in and every module that depends on them,
  read offline from `go.work`, each `go.mod` and the imports of each module's
  `.go` files, since a workspace resolves an import no `require` names, and
  the summary records what they ran as `narrowed`. A change to `go.work`,
  `go.work.sum` or a `go.mod` runs every module, and a change under none of
  them skips both checks with `no Go module changed under <root>`. deadcode
  and govulncheck always read the whole program (#6).
- **Rust targets, offline, on the toolchain the repo pins.** A target can
  declare `"lang": "rust"`, with a root that holds a `Cargo.toml`. Every check
  of a rust target, the target's own custom checks included, runs with
  `CARGO_NET_OFFLINE=true`, `RUSTUP_AUTO_INSTALL=0` and
  `CARGO_TERM_COLOR=never`, and where a `rust-toolchain.toml` or
  `rust-toolchain` pins the toolchain, with `RUSTUP_TOOLCHAIN` cleared, so a
  version a shell exported, as mise does for its own Rust, can't override the
  repo's. A channel that isn't installed fails the check, installs nothing,
  and the line under the red check names the `rustup toolchain install` to
  run; a crate missing from cargo's cache names `cargo fetch`. rustfmt and
  clippy resolve through the toolchain file, then a `mise.toml` pin, then
  `PATH`, and run as `cargo fmt` and `cargo clippy`. See `docs/packs.md`.
- **The rust pack checks Rust code.** A rust target runs `cargo check`
  (`types`), `cargo fmt --check` (`format`, opt-in), clippy with warnings
  failing (`lint`), cargo-machete (`dead`), nextest or `cargo test` (`test`),
  the doctests (`snippets`, opt-in), cargo-deny (`security`, opt-in) and
  cargo-mutants (`mutation`, opt-in), each from the target's root. One
  target's cargo runs never overlap. A component the toolchain file pins
  fails its check when `rustup` isn't on `PATH`, or no directory on it holds
  `rustup` with its `cargo` proxy, rather than run a `cargo` that would ignore
  the pin, and so does a cargo plugin such as nextest, which builds through
  `cargo`. A lone `rustup` earlier on `PATH`, as on GitHub's macOS runners,
  is passed over for the proxy after it. Where another
  `cargo` comes before rustup's on `PATH`, every spawn under a toolchain file
  puts rustup's directory first, so the file governs a plugin's and a custom
  check's `cargo` too. cargo-mutants writes its report into the
  check's own artifact directory and ships uncapped (`timeout: 0`), as
  stryker does, since it builds and tests the crate once per mutant; only a
  per-check `timeout` caps it. Each tool's flags were checked against the
  versions this repo pins; `docs/packs.md` has the table.
- **`init --lang go|rust` scaffolds Go and Rust projects.** `--lang go`
  writes a `module` (`--module` names it) or a `workspace`, and
  `--lang rust` a `crate` or a `workspace`, with no `package.json`. Each
  writes a `mise.toml` that pins checkride as `npm:checkride` with `node`
  beside it, its entry set to `allow_low_downloads = true`, without which
  mise's npm backend refuses a package under 1000 weekly downloads, as
  checkride is; and every binary tool at the version it was tested with; a
  `checkride.config.json` with one target, `app`, at the root, naming every
  slot, with `requirePins: true`; the pack's dialect rules under `rules/`
  (no dot imports, import aliases or `init` outside `package main` in Go, no
  glob imports or re-exports in Rust); and an AGENTS.md whose gate runs
  `mise exec -- checkride`. It prints the setup that needs the network, such
  as `go get -tool`, after `mise trust`, which checkride's tool option makes
  mise require, and each shape is green once that has run. A shape
  another language takes, or `--lang go` where a `package.json` would put
  `init` in existing mode, exits 2. `cargo` in a rust target now records
  `pin_source: "rust-toolchain"` where a toolchain file pins it, and the
  go-mod-tool source finds a tool a workspace module declares from the
  workspace root, as `go tool` does.
- **Go, Rust and mixed-stack examples.** `examples/go-module`,
  `examples/go-workspace`, `examples/rust-workspace` and
  `examples/polyglot-stack` run end to end, each with plants that fail the
  check they name: a Go compile error, an ignored error return, a failing Go
  test and a dot import; a clippy warning, a glob re-export, a failing
  doctest and an unused dependency; a TypeScript type error, an unquoted shell
  variable, a broken link in a skill and a Go module no target checks. An
  example's `expected.json` can now list `setup` commands, such as
  `go mod download`, that run before its checks.
- **Read a run's findings with `checkride/findings`.** The new subpath
  exports `parseFindings`, which parses one adapter's raw output, and
  `findingsFor`, which takes a `summary.json` check entry and the output
  directory and opens that check's own artifact. `isParseable` says which
  adapters it can read: 21 across every pack, listed under Contract.
  Each finding names its adapter and slot, the file from the repo root, a
  1-based line and column, the rule, the message, the tool's own severity,
  and whether it can fail the check under the argv that ran. A reviewer or an
  agent can comment on lines without reimplementing checkride's parsers, and
  the findings come from the same parsers the baseline keys with. It never
  writes under the output directory or decides a verdict (#6, #7). See
  `docs/contract.md`.
- **Go, Rust and shell lint findings join the baseline.** checkride now
  parses golangci-lint, staticcheck, clippy and shellcheck, so
  `checkride baseline` and `init --baseline` grandfather a go, rust or bash
  target's `lint` findings instead of leaving the slot red or disabling it,
  and the digest lists them by key. Each keys only what can fail its check:
  every golangci-lint issue, every staticcheck problem but an ignored one,
  clippy's errors (every warning, under the rust pack's `-D warnings`), and
  shellcheck's comments at or above `--severity`. cargo check's type errors
  are parsed too, for `checkride/findings`, but never grandfathered, as tsc's
  aren't. staticcheck prints absolute paths, which a key names from the repo
  root, so a baseline captured on one machine masks on another.
- **Markdown and typos findings join the baseline.** checkride now parses
  markdownlint-cli2, read from stderr where it prints its findings, rumdl and
  typos, so `checkride baseline` grandfathers `docs` and `typos` findings.
  `init --baseline` on a repo whose markdown fails now grandfathers those
  findings and keeps `docs` on, where it used to write `docs: false`. Each
  keys only what can fail its check: markdownlint-cli2's `error` lines, not a
  rule set to `"warning"`; rumdl's findings at or above `--fail-on`, every one
  by default; and every typos misspelling. tsc and `go build -json` are
  parsed too, for `checkride/findings`, and never grandfathered.
- **A Go or Rust repo runs without declaring a target.** A repo with no
  `targets` is checked as one project of the pack its root marks: a root
  `package.json` or `tsconfig.json` picks `ts` exactly as before, a root
  `go.mod` or `go.work` picks `go`, a root `Cargo.toml` picks `rust`, and
  nothing picks `ts`. A Go or Rust root runs its pack's checks under their
  bare slot names (`types`, `lint`, `test`), with the pack's pin chain, spawn
  environment and `packs.<pack>.checks` block, and each summary entry records
  its `pack`. In any repo without targets, a ts root's included, the top-level
  `checks` are the implicit target's own entries and rank above the root
  pack's block, the order `target add` keeps when it moves them into a target,
  so a preset's `packs` block fills what the repo leaves open; a config
  without `packs` resolves as before. `init` in a directory with no `package.json` but a `go.mod`,
  `go.work` or `Cargo.toml` adopts it as an existing repo, so `--lang go|rust`
  there exits 2 naming that file. There it announces no package manager, and
  an `--add` whose blessed config is the ts pack's (`types`, `lint`, the
  publish bundle and the rest) exits 2 naming the ones that fit: `docs`,
  `spell` and `prose`. `init --baseline` grandfathers a Go root's
  golangci-lint findings, as `examples/go-existing-baseline` shows.
  `checkride target add` and `init`'s discovery convert such a repo's
  implicit target as one of its pack, and
  `checkride doctor` names the implicit pack (`mode: implicit (the repo is one
  go project at its root)`). See `docs/targets.md`.
- **Fill the slots a repo leaves empty with `--defaults <path>`.** Run and
  `doctor` read the named config, or the one `CHECKRIDE_DEFAULTS` names, as a
  layer below detection. A slot that the repo's config leaves open and
  detection finds no tool for takes one from the file's `packs.<pack>.checks`,
  then its `checks`, and records `origin: "defaults"`, tagged `[defaults]` on
  its status line. A tool the repo detects always wins, as does the repo's own
  entry, `false` included. A defaults pick that the check's pack can't run
  fills nothing, so one file serves ts and Go repos alike. A filled slot keeps
  its opt-in status, so an opt-in slot still needs `--include`. The file's
  custom checks join under names the repo doesn't use, and its `timeout` and
  `requirePins` apply where the repo sets neither. It holds only `checks`,
  `packs`, `extends`, `timeout`, `requirePins` and `schemas`. `targets`, any
  other key, a typo in any entry, or an adapter no pack has exits 2 naming
  the file, whether or not that entry fills a slot in this repo. A run with
  it never ratchets the baseline, its summary records the file as
  `run.defaults`, and the stop gate strips `CHECKRIDE_DEFAULTS` from the check
  it runs (#7). A config error from a `--defaults` file names that file, as
  one from a `--config` file does.
- **Check a polyglot repo's parts without declaring them, with
  `--discover`.** Run and `doctor` take the targets the repo's files propose,
  the ones existing-mode `init` would write, and apply them in memory: the
  target at the root takes the top-level slot entries and the baseline's
  entries (`lint` read as `app:lint`), so grandfathered findings stay masked,
  and with no root target those entries are dropped, each named on stderr.
  Nothing is written, the run never ratchets the baseline, and the summary
  marks each target `discovered: true` and records `run.discover`. A config
  that already declares `targets` keeps them, and stderr says once that they
  stand in for discovery, so one recipe serves every repo a review agent
  meets, whether it declares targets or not. Discovery, for `init` too, now
  proposes a go target for each top-most `go.work` (claiming its `use`
  modules) and each `go.mod` outside one, and a rust target for each top-most
  `Cargo.toml` with `[workspace]` and each `[package]` manifest outside it,
  a cargo-fuzz harness aside, since its crate's target claims it. Where a
  `go.mod` sits above a `go.work`, or a `[package]` above a `[workspace]`,
  the inner root wins and the outer one proposes nothing, its markers left
  for `unclaimed` to report with why no target can claim them, rather than
  two nested targets failing the run or `init` with exit 2. A lone root
  target counts as the implicit one only when its pack is the one the root
  marks, so a Go root with nested modules stays implicit (#7).
- **Run your own toolbelt over a repo with `--pins <mise.toml>`.** A run reads
  the named file, or the one `CHECKRIDE_PINS` names, and puts an `override`
  pin source at the head of every chain: a tool it pins runs as
  `mise exec <id>@<version> -- <tool>`, ahead of the repo's own pins, offline
  and with mise's installs off, and records `pin_source: "override"` with
  that version. A toolchain it pins, such as `go`, runs that copy too. A
  version mise hasn't installed fails the check, naming the tool and the
  `mise install` that would fix it, or `mise trust` where a `mise.toml` above
  the repo is one mise hasn't trusted, and nothing downloads. mise reads no
  config file inside the repo for such a tool: the repo root joins
  `MISE_IGNORED_CONFIG_PATHS`, so a fresh clone's `mise.toml` that mise hasn't
  trusted neither fails the check nor gets trusted, and its `[env]` never
  reaches the check. An entry with
  no version string exits 2 naming the file. Detection still reads only the
  repo, so the file changes which copy runs, never which checks run. A run
  with it never ratchets the baseline, its summary records `run.pins`, and
  the stop gate strips the variable. `doctor --pins` probes the same copies:
  each check whose tool or toolchain the file pins reports the `override`
  source and the version `mise where` finds for it, a version mise hasn't
  installed names the `mise install` it needs, and a tool the file pins
  leaves the unpinned rows (#7).
- **Run only the checks that read the repo as data with `--static-only`.** A
  pre-sandbox pass over a checkout nobody has installed keeps a check only
  when its adapter is marked static (prettier, biome, biome-format, oxlint, ast-grep,
  markdownlint-cli2, rumdl, cspell, typos, vale, shellcheck, shfmt, gofmt,
  ruff, ruff-format, terraform-fmt, tflint, trivy-config, `links` and
  `unclaimed`), or a defaults file vouches for it with
  `static: true`. An entry in the repo's config, or a preset it extends, that
  adds an argument to a static tool's own, such as prettier's `--plugin`,
  loses the mark, since the repo's config is as untrusted as its code; one
  that only drops or reorders them, such as oxlint without `--type-aware`,
  keeps it, and a defaults file's entry needs `static: true` to add one. Its
  argv has to carry no flag that needs the install, such as oxlint's
  `--type-aware`, and none that loads code. No code config of its own may sit
  on disk under its directory, in any case of its name, such as
  `.markdownlint-cli2.cjs`, `oxlint.config.ts` or `prettier.config.mts`, nor
  for prettier, which takes the nearest config above a file, in a directory
  above a target's root. Nothing inside a `node_modules` is read, so a vale
  `StylesPath` or a cspell `import` that reaches into one counts, as does a
  `StylesPath` outside the repo. No config
  key that loads code may be set, such as `jsPlugins` or `extends` in
  `.oxlintrc.json`, `outputFormatters` in markdownlint-cli2's config, or a
  script, JavaScript or TypeScript, in cspell's `import` under any config
  name cspell reads, `package.json`'s `prettier`, `cspell` and
  `markdownlint-cli2` properties included. A `.prettierrc` or `prettier`
  property that names a shared config counts, as does a `package.json` that
  won't parse, and a vale style that `extends: script` counts in any
  directory. Keys count however the file's parser would still read them: spelled
  with `\x`, `\u` or `\U` escapes, opening a YAML flow mapping such as
  `{plugins: [./x.mjs]}`, or after a comma. A key's value is read the way the
  parser reads it as well, so a cspell `import` of a script counts with a `#`
  inside its quotes, split by YAML's escaped line break, past a comment at
  column 0 in its list, running on over lines, or behind a tag, and a YAML
  alias counts unread. Its tool has to resolve without an install. Every
  other check is skipped with a `static-only: <cause>` reason, and one whose
  entry took a static tool's mark names what the entry did, the command it
  swapped in or the first argument it added. The run is partial, so it never
  ratchets. It's a best-effort selector, not a sandbox:
  a tool release can add a way to load code that these sniffs don't know,
  and three known ones go unsniffed, a `package.yaml` `prettier` key, a cspell
  `import` of a bare package name that resolves to a script, and trivy's own
  config.
  `doctor --static-only` reports each check such a run would skip, with the
  same reason, asks the run's launcher whether each kept check's tool
  resolves without an install, and warns about a missing install rather than
  fail for it (#7).
- **A guide to running checkride from outside a repo.** `docs/consumers.md`
  walks a reviewer, a CI job or an agent through the consumer flags, a
  defaults file, the pre-sandbox and sandbox passes, comparing the base
  branch's config, `baseline diff`, and reading every finding through
  `checkride/findings`, and says plainly that none of it is a sandbox. An e2e
  case runs both passes over `examples/polyglot-stack` (#7).
- **Every pack's slots and tools, documented and held to the registry.**
  `docs/packs.md` gives each of the seven packs a table of its adapters, in
  the pack's order, with what each runs, what detects it and what it writes,
  the ts and repo packs' included, and its spawn environment table adds the
  `--pins` override's `MISE_OFFLINE` and `MISE_IGNORED_CONFIG_PATHS` and the
  rust pack's emptied `RUSTUP_TOOLCHAIN`. `docs/targets.md` lists every
  marker `unclaimed` reads and says a rust target is rooted at its
  workspace. The README's slot table gains a scope column, and its command
  list gains `baseline diff`, `target add`'s current wording and the run
  flags it lacked. `docs/contract.md` names the rest of this release's
  surfaces: every pack, the `schemas` key that's accepted while no run acts on
  it, `{go-packages}`, `init --lang`, the flags `fix` refuses, and the adapter
  and tool fields the packs carry. `docs-currency.test.ts` holds the pack,
  pin-chain, pin-source and environment tables, the target packs and markers,
  and the README's scopes against `PACKS` and `SLOTS`.
- **Python targets, offline, running the copy `uv.lock` pins.** A target can
  declare `"lang": "python"`, with a root that holds a `pyproject.toml`,
  `setup.cfg` or `setup.py`, and a repo without `targets` whose root holds
  one, and no `package.json`, `tsconfig.json`, `go.mod`, `go.work` or
  `Cargo.toml`, is checked as a python project. Every check of a python
  target, its own custom checks included, runs with `PIP_NO_INDEX=1` and
  `UV_OFFLINE=1`, so neither pip nor uv reaches an index, and
  `PYTHONDONTWRITEBYTECODE=1`, so nothing writes `__pycache__` into the
  checkout. A Python tool resolves through the nearest `uv.lock`, then a
  `mise.toml` pin, then `PATH`. One the lock lists runs straight from the
  project's environment, the `.venv` beside the lock or the one
  `UV_PROJECT_ENVIRONMENT` names, and records the version the lock pins;
  where that environment doesn't exist yet or lacks the tool, the check fails
  naming the `uv sync` to run, and nothing downloads. A red check whose
  `uv run` found a package missing from uv's cache says so under its status,
  ending "run `uv sync` first". See `docs/packs.md`.
- **The python pack checks Python code.** A python target runs ruff
  (`lint`, and `format`, opt-in), mypy, or basedpyright where the config
  names it or only its config sits there (`types`), and pytest (`test`), each
  from the project's environment when `uv.lock` lists it. Each tool is
  detected by its own config file, by its table in `pyproject.toml`
  (`[tool.ruff]`, `[tool.mypy]`, `[tool.pyright]`, `[tool.pytest.ini_options]`
  and so on, a sub-table such as `[tool.ruff.lint]` included), or by a pin,
  and `detected_by` names the header it found. A pytest run that collects no
  tests exits 5 and fails the check, rather than pass with nothing tested.
  ruff runs with `--no-cache`, since it fails outright in a checkout it can't
  write `.ruff_cache` into. Discovery proposes a python target for each
  top-most directory holding a Python manifest, which claims the ones under
  it, so a uv workspace is one target. `checkride target add --lang python
  --add lint,types` names ruff and mypy and scaffolds the blessed `ruff.toml`
  and `mypy.ini` (`pytest.ini` for `test`), and `checkride init --add` does
  the same at a Python root; a tool `pyproject.toml` already configures keeps
  that config, and the command says so rather than write a file that would
  hide it (#7). Checked against ruff 0.17.1, mypy 2.4.0, basedpyright 1.40.2
  and pytest 9.1.1; see `docs/packs.md`.
- **ruff's findings join the baseline, and mypy's and basedpyright's reach
  `checkride/findings`.** ruff's JSON parses to one gating finding per
  violation, keyed `<file>:<rule>:<message>`, so `init --baseline`
  grandfathers a failing python `lint` and the ratchet carries its cleanup.
  mypy's JSON lines and basedpyright's JSON parse for the findings API only,
  as every type checker's do: an error gates, a mypy note and a basedpyright
  `information` don't, and a basedpyright warning gates under `--warnings`
  and otherwise leaves `gates` out, since its config's `failOnWarnings`,
  which its default mode turns on, decides. ruff and basedpyright print
  absolute paths, which `repoRoot` names from the repo root (#7).
- **Terraform targets run the CLI their version file pins.** A target can
  declare `"lang": "terraform"`, with a root that holds a
  `.terraform.lock.hcl` or a `.tf` file, and a repo without `targets` whose
  root holds one, and no marker of an earlier pack, is checked as a
  terraform project. A check that runs `terraform` runs `tofu` instead where
  the nearest `.opentofu-version`, or a `mise.toml` or `--pins` pin of
  `opentofu`, declares OpenTofu. A `.terraform-version` or `.opentofu-version`
  that names an exact release pins the CLI: checkride asks the copy on `PATH`
  for its version first, and a mismatch fails the check, naming both releases
  and the `tfenv install` or `tofuenv install` to run, rather than run another
  copy. Every check of a terraform target, its own custom checks included,
  runs with `CHECKPOINT_DISABLE`, `TF_IN_AUTOMATION`, `TF_INPUT=0`, the
  `TFENV_AUTO_INSTALL` and `TOFUENV_AUTO_INSTALL` switches off and
  `TRIVY_SKIP_CHECK_UPDATE`, so nothing prompts, calls home or downloads a
  CLI. `unclaimed` suggests a terraform target for a `.tf` directory no
  target claims. See `docs/packs.md`.
- **The terraform pack checks Terraform and OpenTofu code.** A terraform
  target runs tflint (`lint`), `terraform validate` (`types`), and, opted in,
  `terraform fmt` (`format`) and trivy's config scan (`security`), each
  `terraform` command as `tofu` where the repo declares OpenTofu. tflint is
  detected by `.tflint.hcl` or a pin, and trivy by a pin. validate checks only
  a root module, which a `.terraform.lock.hcl` marks: in a target without one
  its slot stands down, with the reason
  `no .terraform.lock.hcl marks a root module here`, even where a config or a
  shared preset names it. Where `.terraform/` (or the directory `TF_DATA_DIR`
  names) is missing, validate fails naming `terraform init -backend=false`,
  or `tofu init -backend=false`, and spawns nothing, since checks never run
  init. trivy reads its checks from a scratch cache under the check's own
  artifact directory, which it never writes, so it always runs the checks it
  ships with, rather than a bundle an earlier scan cached on one machine.
  Discovery proposes a terraform target for each directory a lock file marks,
  which claims the `.tf` directories under it, and then one for each
  top-most `.tf` directory left, `.tf` files above a lock file proposing
  nothing, and `unclaimed` suggests one target for all
  the `.tf` files of a directory, printing its remedy once.
  `checkride target add --lang terraform --add lint` names tflint and
  scaffolds the blessed `.tflint.hcl`, and `checkride init --add lint` does
  the same at a Terraform root. `--static-only` keeps fmt, tflint and trivy,
  and skips tflint wherever it would run a plugin binary: a file anywhere
  under a `.tflint.d/` below the target, which tflint runs plugins from, a
  binary named for the bundled terraform ruleset included; a `plugin` block
  other than `terraform`, its label quoted or bare, or a `source`, `version`
  or `plugin_dir`, in a `.tflint.hcl` or `.tflint.json` there; or a
  `--chdir`, `--config` or `--enable-plugin` in its argv. A terraform-only
  `.tflint.hcl` and no `.tflint.d/` keeps it (#7). Checked against OpenTofu
  1.13.1, tflint 0.64.0 and trivy 0.76.0; see `docs/packs.md`.
- **tflint's findings join the baseline, and terraform validate's and
  trivy's reach `checkride/findings`.** tflint's JSON parses to one finding
  per issue, keyed `<file>:<rule>:<message>`, each gating at or above the
  argv's `--minimum-failure-severity`, which by default takes every issue, a
  notice included, and none under `--force`, so `init --baseline`
  grandfathers a failing terraform `lint`. A tflint report with an entry in
  `errors`, as on a plugin `tflint --init` never installed, is untrustworthy,
  so the ratchet keeps its keys. A nested module that tflint names through a
  symlinked working directory, as `../../../private/tmp/...`, names its file
  from the repo root. validate's diagnostics parse for the findings API only,
  each message its summary and detail, an error gating and a warning not, and
  one about the whole configuration naming no file. trivy's failed checks
  parse for the findings API only, keyed on their ID at the line their cause
  starts on, and gate only under a nonzero `--exit-code`, then when
  `--severity` lists their level or is absent (#7).
- **`examples/terraform-roots` shows the terraform pack.** Two root modules,
  `envs/staging` and `envs/production`, each commit the `.terraform.lock.hcl`
  their `tofu init -backend=false` wrote for the `hashicorp/random` provider,
  and a `modules` target holds the child module both call. A root
  `.opentofu-version` pins OpenTofu 1.13.1 for all three, a `packs` block opts
  every target into `terraform fmt`, each target's `.tflint.hcl` detects
  tflint, and `modules:types` stands down for want of a lock file. Its
  `expected.json` runs both inits as setup and plants an unformatted line, an
  unused variable, an undeclared reference and an unclaimed `.tf` directory,
  each failing the check it names (#7).

### Changed

- **`examples/polyglot` is now `examples/python-project`, on the python
  pack.** It drops its `package.json` and custom Python checks: ruff, mypy and
  pytest are detected from `pyproject.toml` and run from the `.venv` that
  `uv sync` installs at the versions its committed `uv.lock` pins, ast-grep
  still enforces its two Python rules, and one custom check, `uv lock
  --check`, shows the route for what no pack ships. Its plants fail `lint`,
  `types`, `test`, `struct` and that custom check. The legacy invariance
  golden keeps checking the 0.14 example from a frozen copy under
  `test/fixtures/invariance/examples/`, so its recorded runs are unchanged.
- **New projects start with a test layout, and the rules that hold it.**
  `init` in an empty directory now writes ten ast-grep rules instead of four.
  Five say where a test lives: unit tests in a `__tests__/` folder under
  `src/`, every other test file in `test/integration/`, `test/e2e/`,
  `test/contract/` or `test/helpers/`, test data in `test/fixtures/`, one
  `.test.ts` suffix, and no import from `test/` in shipped code. The sixth,
  `no-logic-in-barrel`, keeps `index.ts` a pure re-export, which
  `docs/deep-modules.md` already promised and `init` never shipped. The
  starter files now obey them: the value moves to `src/<name>.ts`, `index.ts`
  only re-exports it, and the smoke test moves from `src/index.test.ts` to
  `src/__tests__/<name>.test.ts`, in every package of every shape. The configs
  `init` writes, `--add` included, skip `test/fixtures/`: oxlint,
  markdownlint, cspell, fallow, vitest and every shipped ast-grep rule leave
  it alone, so a deliberately broken fixture no longer fails a scaffolded
  repo's gate. An existing repo's writes are unchanged, and `--add struct`
  still writes the one boundary rule. `docs/deep-modules.md` and
  `docs/getting-started.md` describe the layout and name every rule.
- **New projects name every check they run in `checkride.config.json`.**
  `init` in an empty directory now writes one, under the same version-pinned
  `$schema` pointer an existing repo's config gets, with an entry for each of
  the eight slots the scaffold sets up, naming its tool: `"types": "tsc"`,
  `"lint": "oxlint"`, `"struct": "ast-grep"`, `"dead": "fallow"`,
  `"test": "vitest"`, `"docs": "markdownlint-cli2"`, `"links": "links"` and
  `"spell": "cspell"`. Every slot's check line in a fresh project's run now
  ends in `[config]` instead of a detection tag, so the file says what runs,
  and each entry pins its tool against a tool added later or a change in how
  checkride detects. A check also stays in the run when its tool's config file
  is deleted: without `sgconfig.yml`, `struct` now fails where it used to skip.
  Like every other file it scaffolds, `init` refuses to overwrite an existing
  `checkride.config.json` without `--force`. Existing mode already wrote the
  file and is unchanged, and no existing repo's config is rewritten.
  `docs/getting-started.md` shows the file and what follows from it.
- **New projects type-check the tests outside `src/`.** `init` in an empty
  directory now writes a `tsconfig.test.json` and adds a `typecheck-tests`
  custom check to `checkride.config.json` that runs `tsc` over it. The
  scaffold's `tsconfig.json` covers `src/` alone, and vitest runs a test
  without type-checking it, so until now a type error in a test under `test/`
  passed every check. `tsconfig.test.json` takes in `src/` and `test/` in
  every package and skips `test/fixtures/`, like every other tool `init`
  configures. The check's status line ends in `[custom]`, and the AGENTS.md
  stanza lists it after the slots. Existing mode is unchanged.
  `docs/getting-started.md` shows the entry.
- **`no-deep-sibling-import` leaves imports into `test/` alone.** `test/`
  isn't a sibling module, so the rule no longer flags an import like
  `'../../test/helpers/make.js'`. `src-never-imports-test` judges those
  imports instead: it flags them in shipped code and allows them in
  `__tests__/`, so a unit test can share code from `test/helpers/`. A repo
  that takes the rule alone with `--add struct` gets the exemption without
  `src-never-imports-test`, so copy that rule from
  `node_modules/checkride/templates/ts/shared/rules/` too if `src/` must never
  import `test/`.
- **The `links` check skips every directory named `fixtures`.** Markdown
  there is test data, and a broken link in it is usually deliberate, so
  `fixtures` joins `node_modules`, `dist` and the tool caches in the built-in
  exclude set. `checks.links.exclude` only adds to that set, so a repo can't
  opt a `fixtures/` directory back in; keep docs you want checked elsewhere.
- **A few config mistakes that used to be ignored now exit 2.** A `static`
  key on a check entry, a `skipExitCode` on an entry with no `command`, and a
  `schemas` rule whose `schema` is a URL or an absolute path each fail the run
  with `invalid checkride.config.json: <reason>`. The published JSON Schema
  already rejected the first two. `schemas` stays inert otherwise: no slot
  reads it until a later release ships the `schema` check. Each is one of the rules that arrive with
  the `targets` and `packs` keys (see Contract).
- **A typo in `gate.only` or `gate.skip` stops the gate before it runs.**
  The gate now checks its profile's names before it spawns the check script.
  A name no check answers to is a could-not-run that blocks the turn, naming
  the config key and every valid name. Until now the check script refused it
  as an unknown `--only` slot, and the gate reported the missing summary as a
  red, pointing the agent at `.check/` instead of the config. Under
  `--harness cursor` it exits 0 with a `followup_message`, as every verdict
  there does.
- **An unknown selection name is called a token.** `--only`, `--skip` and
  `--include` say `unknown token 'lints' in --only. Valid tokens: …` in place
  of `unknown slot`, because the same flags name targets and
  `<target>:<slot>` checks too (see Contract). The exit code and the list of
  valid names in a repo without targets are unchanged.
- **`--skip` now narrows `--only`.** `--only api --skip api:test` runs every
  check of target `api` but its tests, and `gate.only` with `gate.skip` does
  the same in a gate profile. Until now `--only` ignored `--skip` whenever both
  were given, so a profile with both keys ran the checks its `without` clause
  said it didn't. A check that both lists name now sits out, recorded as
  `skipped by --skip`.

### Fixed

- **A check that never reached a verdict no longer empties its baseline
  entry.** A refused check, or one missing its setup, exits non-zero with
  nothing on stdout, and a check that timed out or couldn't spawn exits `-1`.
  cspell, typos and staticcheck read empty output as a clean run, and oxlint
  and ast-grep read any output that wasn't their JSON the same way, so the
  next full run pruned every grandfathered key from the entry, and
  `checkride baseline` wrote it empty: a refused cspell wiped `spell`. A
  check now observes its entry only when it reached a verdict on its own
  findings. One that exited `-1`, or failed with no finding its parser could
  read, prunes nothing and is never masked green, so a timeout whose partial
  output holds only grandfathered keys stays red. `checkride baseline` keeps
  such an entry's previous keys and names the check on stderr.
- **An advisory a repo ignores no longer keeps `security` red.** The
  built-in now counts each severity from the audit report's `advisories` map,
  falling back to `metadata.vulnerabilities` only for a report without one. An
  advisory listed in `pnpm-workspace.yaml`'s `auditConfig.ignoreGhsas` used
  to stay in the gate: pnpm 11 drops it from the map and exits 0, but still
  counts it in those totals, which the slot read. A clean slot's reason now
  reads `no advisories at or above --audit-level=<level>`, since pnpm's map
  also leaves out the advisories below the level. See `docs/tools.md`.
- **`links` no longer reads the dependencies a toolchain installs in the
  tree.** It walks the filesystem, not git, so it read the READMEs under a
  Go `vendor/`, the gitignored `.venv/` that `uv sync` fills, Cargo's
  `target/` and the `.terraform/` that `terraform init` fills, and failed on
  their links into docs the packages don't ship. A Python repo failed
  `links` as soon as its environment was synced. `vendor`, `.venv`,
  `target` and `.terraform` join `node_modules` in its built-in excludes, so
  markdown kept under a directory of one of those names is no longer
  checked.
- **A new lint or struct warning no longer keeps a baselined slot red.**
  The baseline now keys only the oxlint and ast-grep findings that can fail
  their check, as it already did for vale: `error` severity, plus warnings
  when the check's argv lets them fail (oxlint's `--deny-warnings` or
  `--max-warnings`, ast-grep's `--error`). Before, a slot red only from
  grandfathered errors stayed red the moment a new warning appeared, though
  the warning couldn't fail the slot itself. When the argv hides the tool's
  flags, for example a package script or `sh -c`, every finding is still
  keyed. Existing baselines keep masking, and the next full run prunes the
  warning keys they hold, so expect one `checkride.baseline.json` diff after
  upgrading.
- **A missing tool's install hint names its package.** Under npm or bun, a
  check whose tool isn't installed fails with the command that declares it,
  and `checkride doctor` prints the same hint. That command named the
  executable, so six tools whose package has another name got the wrong one:
  `npm install -D tsc` instead of `npm install -D typescript`, and likewise
  for `biome`, `ast-grep`, `vale`, `stryker` and `attw`. It now names the
  package that provides the executable, and keeps the executable's name for a
  tool checkride doesn't know.
- **`checkride fix` refuses a tool the project never installed, as the run
  does.** Under npm or bun, `npx --no-install` and `bunx --no-install` still
  run a copy their cache kept from some unrelated earlier run. The run path
  already refused such a tool, but `fix`, which writes files, ran it. Now
  that fixer fails with the same message and install command, and the other
  fixers still run.
- **A slot entry that only tunes the slot now tunes it.** An entry like
  `"lint": { "timeout": 60, "order": 1 }`, which leaves the tool to
  detection, used to have its `timeout` and `order` ignored, though the
  published schema describes them as tuning the slot. Both now apply to the
  tool detection picks, and an `order` that isn't a number or a keyword is a
  config error there as everywhere else. A config without such an entry runs
  as before.
- **`checkride baseline` records nothing for a fallow report it can't read.**
  A fallow slot whose JSON was missing, malformed or from an unsupported
  schema was written to `checkride.baseline.json` with an empty list, as if
  it had been clean. It's now left out, as a vale runtime error already was.
  The run is still red, and no existing key is pruned.
- **`doctor` no longer requires a package manager in a root with no
  `package.json`.** Its package-manager row is now `n/a` and never required
  there, as the install row already was, so a repo without Node doesn't fail
  `doctor` for want of a lockfile.

### Contract

The changes that aren't additive come first; the rest are grouped by the
surface they add to.

#### Not additive

- Changed: `--skip` narrows `--only`, on the command line and in a gate
  profile that sets both. A check both name sits out, recorded as
  `skipped by --skip`, where `--only` used to ignore `--skip` whenever both
  were given.
- Changed: a `gate.only` or `gate.skip` token no check answers to stops
  the gate before it spawns the check, with a "could not run" verdict that
  names the key and every valid token. 0.14 handed the run an `--only` it
  refused and reported the missing summary as a red.
- Changed: `checkride baseline` exits 2 on a stray argument, where it
  ignored one, so a misplaced `diff` can't rewrite the file (#6).
- Changed: config mistakes 0.14 ignored exit 2 with
  `invalid checkride.config.json: <reason>`: a `static` key in the repo's
  config, a `skipExitCode` on an entry with no `command`, and a `schemas`
  rule whose `schema` is a URL or an absolute path. The JSON Schema already
  rejected the first two.
- Changed: a repo without `targets` is checked as one project of the pack
  its root marks. A root that holds a `go.mod`, `go.work`, `Cargo.toml`,
  `pyproject.toml`, `setup.cfg`, `setup.py`, `.terraform.lock.hcl` or `.tf`
  file, and no `package.json` or `tsconfig.json`, now runs that pack's checks,
  each entry recording its `pack`, where 0.14 checked it as ts. A root with a
  ts marker, or no marker at all, resolves as before.
- Changed: in the exported TypeScript types, `Summary` gains a required
  `run`, `DoctorReport` a required `mode`, and `CheckRun` a required `name`,
  so code that builds one by hand must set it; `Shape` gains `module`,
  `workspace` and `crate`, and `DoctorCheck`'s `category` gains `pin`, so an
  exhaustive switch over either needs the new cases.
- Validated: `gate` holds only `only` and `skip`, each a list of check names,
  `changed`, a boolean, `preflight`, a string, and `note`; any other key or
  kind of value exits 2, where 0.14 ignored it. The gate turns that error,
  and any config it can't read, into its "could not run" verdict rather than
  an exit 2, and so exits 0 under Cursor. A `--pins` file that pins no tool
  exits 2. A top-level config key the schema doesn't declare warns on stderr
  under a run, `fix` and `doctor`, naming the file that holds it; the
  exported `loadConfig` takes an optional `warn` hook for it, and
  `DoctorOptions` an optional `stderr`, where it goes.
- `fix` refuses, with exit 2, the run flags new in this release that would
  change which files its fixers rewrite or with which tool: `--static-only`,
  `--discover`, `--base`, `--out`, `--defaults` and `--pins`, each named with
  why, in the contract doc and `flags.contract.test.ts`. The run flags 0.14
  accepted on `fix` (`--changed`, `--bail`, `--json`, `--digest`, `--strict`)
  are still accepted and ignored, and `fix` reads `CHECKRIDE_CONFIG` but never
  `CHECKRIDE_PINS`, `CHECKRIDE_DEFAULTS`, `CHECKRIDE_OUT` or `CHECKRIDE_BASE`.
- Narrowed: oxlint and ast-grep baseline keys cover only the findings that can
  fail the check under its argv, and `docs/contract.md` and
  `baseline.contract.test.ts` say so. Key strings keep their form. A baseline
  written before keeps masking, since the same findings now produce a subset
  of its keys, and the next full run ratchets its warning keys away.
- Narrowed: oxlint output that isn't a record holding a `diagnostics` list,
  and ast-grep output that isn't an array, empty output included, now reads
  as untrustworthy rather than clean, as ruff's and golangci-lint's already
  did. `parseFindings` and `findingsFor` return `null` for it where they
  returned `[]`, and the baseline neither keys nor prunes from it, in the
  contract doc. A clean report (`{"diagnostics":[]}`, `[]`) is still an empty
  array.

#### Commands, flags and variables

- Additive: the run and `doctor` flag `--defaults <path>`, the variable
  `CHECKRIDE_DEFAULTS`, the per-check `origin` value `defaults` (in the JSON
  Schema and the contract doc's field table), and `run.defaults`, which a run
  now writes. The exported `ResolvedCheck` and `SummaryCheck` types' `origin`
  gains `'defaults'`; `RunOptions` gains an optional `defaults` (`{ path, config }`),
  `DoctorOptions` an optional `defaults`, and `resolveChecks`'s input an
  optional `defaults` config.
- Additive: the run and `doctor` flag `--discover`, and the summary's
  `run.discover` and `targets[].discovered`, which a run now writes. Over a
  config that declares `targets`, the flag runs those, with no target marked
  `discovered`, and exits as the run would without it. The exported
  `RunFlags` type gains an optional `discover`.
- Additive: the run flag `--pins <mise.toml>`, the variable `CHECKRIDE_PINS`,
  the `pin_source` value `override` and `run.pins`, which runs now write, and
  `doctor` reads too. The exported `RunOptions` and `DoctorOptions` types gain
  an optional `pins` (`{ path, tools }`), the `CheckRunner` context an
  optional `overrides`, and `DoctorCheck` an optional `toolVersion`.
- Additive: the run flag `--static-only`, the summary's `run.static_only`,
  which a run now writes, and `run.partial`, now also true under it. Adapter
  rows gain optional `static`, `nonStaticArgs`, `codeArgs`, `codeConfigs`,
  `codeKeys` and `configSearchesUp` (the `Adapter` type, and a new exported
  `CodeKey`, whose optional `under` and `shared` read a config held in a JSON
  property and one that names a shared config), set on the
  static adapters in `PACKS` and `ADAPTERS`, and a resolved adapter an optional
  `staticDrop`, which no row sets; the config schema's slot and
  custom check entries gain `static`, which only a defaults file may set. The
  exported `RunFlags` type gains an optional `staticOnly`, and the
  `CheckRunner` context an optional `staticOnly`. `doctor` takes the flag
  too: `DoctorOptions` gains an optional `staticOnly`, and `DoctorCheck` an
  optional `skip`.
- Additive: the run flag `--config <path>` and the variable
  `CHECKRIDE_CONFIG`, accepted by run, `doctor`, `fix` and `baseline`. The
  exported `RunOptions` type gains an optional `configPath`, which only
  decides whether the run may ratchet; the caller still passes `config`.
- Additive: the subcommand `baseline diff [<ref>] [--json]`, whose JSON
  carries `ref`, `sha` (the full sha), `added`, `removed`, `added_count` and
  `removed_count`, held by `baseline.contract.test.ts`.
- Additive: the run flag `--base <ref>`, the variable `CHECKRIDE_BASE`, the
  config key `changedBase` and the `{base}` placeholder in `changedArgs`. The
  vitest and jest rows of `ADAPTERS` carry `{base}` in place of
  `origin/main`. The exported `RunOptions` type gains an optional `base`
  (`{ ref, from }`), and the `CheckRunner` context an optional `base`, present
  under `--changed`.
- Additive: the run flag `--out <dir>` and the variable `CHECKRIDE_OUT`,
  accepted by run, `baseline`, `doctor`, `triage` and `qa`, and the summary's
  `run.out`. `{out}` in any check's `args` or `changedArgs`, a custom check's
  included, expands to the output directory: `.check` by default, so existing
  argv is unchanged, and the absolute directory under `--out`. `snippets` and
  `smoke` record a skipped entry with the reason
  `needs a writable ./.check for scratch files` when that scratch directory
  can't be written. The exported `RunOptions` type gains an optional `out`,
  the `CheckRunner` context an optional `out` (what `{out}` expands to), and
  a `CheckRunner` may resolve an optional `skip` reason, which records the
  check as skipped.
- Additive: `--only`, `--skip`, `--include`, `gate.only` and `gate.skip`
  take selection tokens: a slot or custom-check name, a target name (every
  check of that target a full run would run), or `<target>:<slot>` (one
  check). A bare slot selects it in every target whose pack fills it.
  `docs/contract.md` has the table. Naming a slot still opts it in, and a
  target token opts in nothing. In a repo without targets every token is a
  slot or custom-check name, as before.
- Additive: the command `target add <name> --lang <pack> --root <dir>
  [--add <a,b>] [--root-name <n>] [--dry-run]`, which exits 0 once the target
  is declared and 2 on a usage error or a config the change would break. The
  config rules reserve the target name `doc-snippets`, which the config schema's reserved
  names now list.
- Additive: the exported `Shape` type takes `module`, `workspace` and
  `crate`, and `InitOptions` gains optional `lang` (`ts`, `go` or `rust`)
  and `module`; `init` takes `--lang` and `--module`.

#### `summary.json`

- Additive: per-check summary fields `origin` (`config`, `detected`,
  `built-in` or `custom`, present exactly when `adapter` isn't `null`) and
  `detected_by` (present when `origin` is `detected`), in the JSON Schema and
  the contract doc's field table. The exported `ResolvedCheck` type gains
  optional `origin` and `detectedBy`, `SummaryCheck` gains `origin` and
  `detected_by`, and `DoctorCheck` gains `origin` and `detectedBy`.
  `ResolvedCheck.detectedVia` keeps its values.
- Additive: top-level summary fields `run`, always present with `partial`,
  and `git` (`head`, `dirty`, and `base` as `{ ref, sha }` under `--changed`),
  in the JSON Schema, the contract doc's field tables and
  `summary.contract.test.ts`. The schema and the doc also define
  `run.static_only`, `run.discover`, `run.defaults` and `run.pins`, which
  the flags of those names write. The exported
  `Summary` type gains a required `run` and an optional `git`. A run whose
  checks finish before git answers waits for it, and `total_duration_ms`
  counts the wait, so `timestamp - total_duration_ms` stays the run's start.
- Additive: per-check summary field `argv` (an array of strings, the command
  first), present when the check spawned its own tool, in the JSON Schema, the
  contract doc's field table and `summary.contract.test.ts`. The exported
  `SummaryCheck` type gains an optional `argv`, and a `CheckRunner` may
  resolve an optional `argv` with its outcome, which the summary records.
- Additive: with `targets` declared, a target-scope check is named
  `<target>:<slot>`, runs from its target's root and writes into
  `<out>/<target>/`, so its `output_file` is `<target>/<file>` and `{out}` in
  its args is that absolute directory; a repo-scope check's `{out}` is the
  absolute output directory. The summary gains top-level `targets` (each
  `{ name, pack, root }`, with `discovered` defined ahead of `--discover`)
  and per-check `target`, `slot`, `pack` and `cwd`, in the JSON Schema, the
  contract doc's field tables and `summary.contract.test.ts`. `checks` keeps
  target order within a slot, and the top-level custom checks before each
  target's. For each target the output directory's previous summary listed
  and the config dropped, a run first deletes the files that summary's checks
  of the target name (`<slot>.stdout.txt`, `<slot>.stderr.txt`, `<slot>.json`
  and each `output_file`), then the `<target>/` directory once it's empty, and
  nothing else. Baseline entries for a target's checks are keyed `<target>:<slot>`,
  with paths joined onto the target's root. The exported `ResolvedCheck`
  type gains optional `target`, `root` and `pack`, `SummaryCheck` gains
  `target`, `slot`, `pack` and `cwd`, `Summary` gains `targets`, the
  `CheckRun` entries of `RunResult.runs` gain `name` and `root`, and
  `resolveChecks` resolves each target's slots against its pack's rows in
  `PACKS`. Without `targets`, names, argv, output files and summaries are
  unchanged, and `test/contract/targets.contract.test.ts` holds the rest.
- Additive: per-check summary fields `pin_source` and `tool_version`, in the
  JSON Schema, the contract doc's field table and `summary.contract.test.ts`.
  `pin_source` is one of `override`, `js-lockfile`, `go-mod-tool`,
  `rust-toolchain`, `uv-lock`, `tf-version`, `mise` or `path`. `tool_version` is a string,
  present with `pin_source` when a file read found the version. The exported
  `SummaryCheck` type gains both, a `CheckRunner` may resolve both with its
  outcome, and the `CheckRunner` context gains optional `repo`, `pins` and
  `requirePins`. The exported `Tool` type gains an optional `mise` (the
  `[tools]` keys that declare the tool), and `Pack`'s `pins` takes any of the
  eight source names. `requirePins` now acts on a run and on `fix`.
- Additive: `output_file` may name a `.jsonl` file, written when a check
  declares one and every non-empty line of its stdout parses as JSON, and an
  executed check that failed may carry `reason`, the
  `<adapter> exited 0 but reported findings on stdout` of an adapter that
  declares `failOnOutput` or the first line of a refusal that stopped its
  tool spawning, in the JSON Schema's descriptions, the contract
  doc and `summary.contract.test.ts`. The exported `Adapter` type gains an
  optional `failOnOutput`. A check that declares no `outputFile` writes
  `<name>.stdout.txt` whatever it prints, as before.
- Additive: per-check summary field `narrowed` (`{ units, total }`: the
  package patterns a Go check ran and the workspace's module count), present
  when `--changed` narrowed it, in the JSON Schema, the contract doc's field
  table and `summary.contract.test.ts`. The exported `SummaryCheck` and
  `ResolvedCheck` types gain an optional `narrowed`, and `Adapter` an
  optional `narrowsUnderChanged`. A skipped Go check under `--changed` may
  carry the new reason `no Go module changed under <root>`.
- Additive: the per-check summary field `pack` is now also present in a run
  without `targets` whose root marks a pack other than `ts` (a `go.mod`,
  `go.work` or `Cargo.toml`), in the JSON Schema's description, the contract
  doc and `summary.contract.test.ts`; a ts root's entries still carry none.
  The exported `ResolvedCheck` and `SummaryCheck` types document the same,
  and `DoctorReport` gains an optional `pack`, present in implicit mode.

#### `checkride.config.json`

- Additive: the config schema's custom check entry gains `skipExitCode`
  (integer, 1 to 255; a `{ use }` entry rejects it), and the exported
  `CustomCheck` and `ResolvedCheck` types gain an optional `skipExitCode`. A
  self-skip writes the existing skipped entry, with a new kind of `reason`.
- Additive: the config keys `targets`, `packs`, `requirePins`, `unclaimed`
  and `schemas`, in the JSON Schema and the exported `CheckrideConfig` type,
  with the rules `docs/contract.md` lists. A config that breaks one exits 2
  before anything runs, `schema` and `unclaimed` are reserved as target
  names, and a target can't share a name with any custom check, a target's
  or a pack's included. A `schemas` rule (`files`, `schema`, and optional
  `format` and `note`) is checked and otherwise inert: no run acts on it
  until the `schema` slot ships in a later release. The schema's slot entry
  also takes an object that only tunes a detected slot (`optIn`, `timeout`,
  `order`, `note`), which the loader always accepted. A config without
  `targets` resolves as before.

#### `checkride.baseline.json` and `checkride/findings`

- Additive: the `checkride/findings` subpath in `package.json`'s `exports`,
  exporting `parseFindings`, `findingsFor` and `isParseable` and the types
  `Finding`, `ParseOptions` and `FindingsCheck`, in the contract doc and
  `exports.contract.test.ts`. The package root's exports are unchanged.
- Additive: `isParseable` answers `true` for `golangci-lint`, `staticcheck`,
  `clippy`, `cargo-check` and `shellcheck`, and `checkride.baseline.json`
  takes keys for all but `cargo-check`, whose build errors, like a type
  checker's, aren't grandfathered, in the `<file>:<rule>:<message>` form, with
  an empty file for a failing finding that names none, in the contract doc,
  `baseline.contract.test.ts` and `exports.contract.test.ts`. A key's
  absolute path inside the repo is now named from the repo root; the
  0.14 tools print relative paths, so no existing key changes.
- Additive: `isParseable` answers `true` for `markdownlint-cli2`, `rumdl`,
  `typos`, `tsc` and `go-build`, and `checkride.baseline.json` takes keys for
  the first three, in the contract doc and both contract tests. The
  `exports.contract.test.ts` case for an adapter with no parser now names
  `vitest`, since `tsc` has one.
- Additive: `checkride/findings` parses `tflint`, `terraform-validate` and
  `trivy-config`, so `isParseable` is true for each, and
  `checkride.baseline.json` takes tflint's keys, in the contract doc and both
  contract tests.
- Additive: `checkride/findings` parses `ruff`, `mypy` and `basedpyright`, so
  `isParseable` is true for each, and `checkride.baseline.json` takes ruff's
  keys, in the contract doc and both contract tests.

#### Packs, adapters and the exported types

- Additive: the package root exports `PACKS` and `TOOLS`, with the types
  `Pack` and `Tool`. `PACKS` maps each pack's name to its adapter rows, root
  markers, pin sources and environment: `ts` holds the toolchain-bound
  adapters, and `repo` the eight that check the repo as a whole (`ast-grep`,
  `markdownlint-cli2`, `rumdl`, `links`, `cspell`, `typos`, `vale` and
  `unclaimed`). `TOOLS` has one row for
  each external tool those rows run, with the npm package that provides it.
  `ADAPTERS` keeps every row and its order, now drawn from the two packs.
  Each `SLOTS` entry gains `scope` (`target` or `repo`), and the exported
  `Slot` type an optional `scope`. All four exports are plain data that
  survive a JSON round trip, held by `exports.contract.test.ts`.
- Additive: the exported `Adapter` type gains an optional `lock`. Two checks
  whose keys are equal never run at once, even in one wave, with `{root}` in
  a key expanded to the check's target root; the check that waits isn't
  started, so its timeout and `duration_ms` don't count the wait.
  `docs/contract.md` describes it under check ordering. No `ts` or `repo` row
  declares one, so every existing run schedules as before.
- Additive: `PACKS` gains `bash` (`shellcheck` for `lint`, `shfmt` for the
  opt-in `format`, pinned through `mise` then `path`), `TOOLS` gains
  `shellcheck` and `shfmt`, and a target's `lang` and the config schema's
  pack names take `bash`, the one pack whose targets take `include` and
  `exclude`. `ADAPTERS` is unchanged. An argument that is exactly `{files}`
  expands to a bash target's file list, and a target whose list is empty
  records its checks as skipped with the reason `no files matched`. The
  exported `Adapter` type gains an optional `detectPin`, and `detected_by`
  takes a fourth form, `<file>: <key>` for the pin that declared the tool, in
  the JSON Schema's description, the contract doc and
  `summary.contract.test.ts`. The exported `Pack` type's `name` takes
  `bash`.
- Additive: the `repo` pack's rows gain `rumdl` (`docs`) and `typos`
  (`spell`), so `ADAPTERS` gains both, each after its slot's blessed default.
  `PACKS.repo.pins` is `js-lockfile`, `mise`, `path`, the chain a repo-scope
  check uses once `targets` are declared, or in a repo without them whose
  root marks another pack, while a ts repo without them still resolves
  through `js-lockfile` alone and never detects either row. `TOOLS` gains
  `rumdl` and `typos`, and its `ast-grep` and `vale` rows gain their `mise`
  ids.
- Additive: `SLOTS` gains `unclaimed` (scope `repo`) after `snippets`, and the
  exported `Slot` type an optional `activeWith`, the config key a slot needs
  before it runs (`targets` for `unclaimed`). `ADAPTERS` and `PACKS.repo`
  gain the `unclaimed` built-in, writing `unclaimed.json`, whose format
  `docs/contract.md` gives. A slot without its key resolves inactive: the
  exported `ResolvedCheck` type gains an optional `inactive`, `selectChecks`
  leaves such a check out unless an `--only` or `--include` token names it,
  and a named one records a skipped entry with a new kind of `reason`. Every
  multi-target summary gains the `unclaimed` entry, and
  `targets.contract.test.ts` lists it in the summary's check order. `AdapterOptions`
  gains `unclaimed` (`targets` and `ignore`), and the config schema's
  catalogue and reserved target names name `unclaimed` as a slot. A repo
  without `targets` resolves, selects and reports exactly as before.
- Additive: the exported `DoctorReport` type gains `mode` (`implicit` or
  `multi-target`), `targets` and `unclaimed`, and `DoctorCheck` gains
  `target`, `pinSource` and a `pin` category for a tool nothing pins, a
  `required` row under `requirePins`. A tool row's `slot` is
  `<target>:<slot>` in a target. In a repo with no `package.json`, a
  `harness` row names the entry command: `ok` for mise's pinned copy,
  `outdated` for the one on `PATH`.
- Additive: the exported `InitOptions` type gains an optional
  `discoverTargets`, the discovery existing mode runs, injectable for tests.
- Additive: `PACKS` gains `go` (markers `go.mod` and `go.work`, the pin
  chain `go-mod-tool`, `mise`, `path`, the environment `GOTOOLCHAIN=local`
  and `GOPROXY=off`), the exported `Pack` type's
  `name` takes `go`, and the config schema's pack names take `go`. The
  exported `Tool` type gains an optional `goTool` (the package a `go.mod`
  `tool` directive names), and `Adapter` an optional `network`, which drops
  the variables that block downloads from its check's environment. The
  `CheckRunner` context gains an optional `packEnv`, the variables the
  check's pack sets, which every check of that pack spawns with.
- Additive: `PACKS.go` gains its adapter rows (`go-build`, `gofmt`,
  `golangci-lint`, `staticcheck`, `deadcode`, `go-test` and `govulncheck`),
  and `TOOLS` gains `golangci-lint`, `staticcheck`, `deadcode` and
  `govulncheck`, the last three with their `goTool` package. `ADAPTERS` is
  unchanged. An argument that is exactly `{go-packages}` expands to a Go
  check's package patterns. A run now writes `pin_source: "go-mod-tool"`,
  with `tool_version` from `go.mod`, and a `go` or `gofmt` a go target's check
  spawns records `mise` or `path`, in the JSON Schema's descriptions and the
  contract doc.
- Additive: `PACKS` gains `rust` (marker `Cargo.toml`, the pin chain
  `rust-toolchain`, `mise`, `path`, the environment `CARGO_NET_OFFLINE`,
  `RUSTUP_AUTO_INSTALL` and `CARGO_TERM_COLOR`), the
  exported `Pack` type's `name` takes `rust`, and the config schema's pack
  names take `rust`. The exported `Tool` type gains optional `run` (the argv
  a tool runs as, such as `cargo clippy`) and `component` (the rustup
  component that provides it).
- Additive: `PACKS.rust` gains its adapter rows (`cargo-check`, `rustfmt`,
  `clippy`, `cargo-machete`, `nextest`, `cargo-test`, `cargo-doctest`,
  `cargo-deny` and `cargo-mutants`), each with `lock: "cargo:{root}"`, and
  `TOOLS` gains `cargo-fmt` and `cargo-clippy` as rustup components and
  `cargo-machete`, `cargo-nextest`, `cargo-deny` and `cargo-mutants` as cargo
  plugins. `ADAPTERS` is unchanged. A run now writes
  `pin_source: "rust-toolchain"`, with the channel as `tool_version`, for a
  component a toolchain file pins, and for `cargo` itself where one does;
  a `cargo` no toolchain file pins records `mise` or `path`, in the JSON
  Schema's descriptions and the contract doc.
- Additive: `PACKS` gains `python` (markers `pyproject.toml`, `setup.cfg` and
  `setup.py`, the pin chain `uv-lock`, `mise`, `path`, the environment
  `PYTHONDONTWRITEBYTECODE`, `PIP_NO_INDEX` and `UV_OFFLINE`), the exported `Pack` type's `name` takes `python`, and the config
  schema's pack names take `python`. The exported `Tool` type gains an
  optional `pypi` (the PyPI package that provides the tool). A
  repo without `targets` whose root holds only a Python marker now records
  `pack: "python"` on its checks.
- Additive: `PACKS.python` gains its rows (`ruff`, `ruff-format`, `mypy`,
  `basedpyright` and `pytest`), and `TOOLS` gains `ruff`, `mypy`,
  `basedpyright` and `pytest`, each with its PyPI package, so a run now writes
  `pin_source: "uv-lock"`, with the version the lock pins as `tool_version`,
  in the JSON Schema's description and the contract doc. The exported
  `Adapter` type gains an optional `detectTable` (TOML tables, each a `file`
  and a dotted `table`, whose header, or a sub-table's, detects the adapter),
  and `detected_by` gains the form `<file>: [<table>]`, such as
  `pyproject.toml: [tool.ruff]`, in the schema's description and the contract
  doc.
- Additive: `PACKS` gains `terraform` (markers `.terraform.lock.hcl` and
  `*.tf`, a glob, the pin chain `tf-version`, `mise`, `path`, and six
  variables: `CHECKPOINT_DISABLE`, `TF_IN_AUTOMATION`, `TF_INPUT`,
  `TFENV_AUTO_INSTALL`, `TOFUENV_AUTO_INSTALL` and `TRIVY_SKIP_CHECK_UPDATE`), the exported `Pack` type's `name`
  takes `terraform`, and the config schema's pack names take `terraform`. A run
  now writes `pin_source: "tf-version"`, with the version file's release as
  `tool_version`, in the JSON Schema's description and the contract doc. A
  repo without `targets` whose root holds only a Terraform marker now records
  `pack: "terraform"` on its checks.
- Additive: `PACKS.terraform` gains its rows (`terraform-fmt`, `tflint`,
  `terraform-validate` and `trivy-config`), and `TOOLS` gains `tflint` and
  `trivy`. The exported `Adapter` type gains two optional fields: `onlyWith`
  (a file the adapter applies only beside, and the skip reason its slot
  stands down with where it's missing) and `setup` (a directory a setup step
  writes, the step's arguments to the check's command, and a variable that
  moves the directory, so the check fails naming the step where it's
  missing).

### Internal

- The dev tree's braces 3.0.3, which markdownlint-cli2 globs through, now
  carries micromatch/braces#88 as a pnpm patch, copied from fascicle, so a
  brace pattern nested past 128 throws a `SyntaxError` instead of overflowing
  the stack (GHSA-vfj7-8cjw-p6xm, high, which no braces release fixes).
  `pnpm-workspace.yaml` ignores that advisory in `auditConfig.ignoreGhsas`,
  since `pnpm audit` matches by version and can't see a patch, and its comment
  says how to retire both. katex's low GHSA-238p-pmpm-9mq7 stays: it sits
  below the slot's `--audit-level=high`, and its fix is outside
  micromark-extension-math's range. `pnpm check --include security` is green.
  AGENTS.md now counts three patched dependencies. Nothing here ships, since
  checkride has no runtime dependencies.
- The publish workflow installs every pack's e2e toolchain with
  `jdx/mise-action` and sets `CHECKRIDE_REQUIRE_TOOLCHAINS=1`, as CI does, so
  a release can't publish with a pack's e2e cases skipped.
- Baseline keys now come from one parser per tool format under the new
  `src/findings/parsers/`, which `checkride/findings` serves too. Each parser
  declares the stream it reads, and the baseline hands it that stream rather
  than always stdout. A golden test holds every key each fixture yields to
  what 0.14 wrote, apart from the warnings the baseline stopped keying above,
  and holds a target's keys to the repo-root paths this release adds. A new
  structural rule, `findings-never-imports-orchestrator`, keeps the parse API
  free of the orchestrator.
- `src/pm/`, which had only re-exported `src/launch/` since the launcher
  took its code, is gone: every importer reads `launch/`, and `pm.test.ts`
  moved under `src/launch/__tests__/`.
- This repo now keeps the test layout `init` scaffolds. Its `rules/` carries
  the five test-layout rules, copied unchanged from `templates/ts/shared/rules/`,
  so its own `struct` check runs them on every `pnpm check`. The six test
  files that sat loose in `test/` moved to `test/integration/`. Five keep the
  repo's docs, config, plugin manifest and site from drifting, and one
  resolves checks against a fixture repo. None locks a surface consumers rely
  on, which is what `test/contract/` holds.
- The adapter rows moved out of `src/adapters.ts` into the language packs
  under `src/packs/`, which `ADAPTERS` now draws from. No check resolves,
  orders or spawns differently. This repo's own `no-logic-in-barrel` rule is
  now the shipped copy, which also flags a value defined in an `index.ts`.
- Every argv a check or a fix spawns now comes from a launcher in
  `src/launch/`, through the `js-lockfile` pin source, which took over
  `src/pm/`'s package-manager detection, translation and tool lookup,
  leaving `src/pm/` as re-exports until it went (above). No check resolves, orders or spawns
  differently. A new structural rule, `no-pack-name-literal`, stops the
  orchestrator and the launcher from spelling a pack's name, so a later pack
  adds rows instead of branches.
- The scaffold templates now sit under one folder per pack:
  `templates/ts/` holds the three shapes and the TypeScript configs and
  rules, and `templates/repo/shared/` the cspell, markdownlint, vale and
  ast-grep files every repo shares. `init` writes the same files as before.
  `src/resources.ts` is now the only module that reads the package's
  `templates/`, `schema/` and `skills/`, and a new structural rule,
  `read-bundled-through-resources`, keeps it that way, so the standalone
  binary can later serve them from embedded assets.
- The config loader checks `targets`, `packs` and their companion keys
  through a new `src/targets/` module, which reads the slot catalogue and the
  pack registry as data. `configuredSlots`, the bundled readers' view of what
  a repo configures, moved from `src/artifacts/` into `src/config.ts`, so the
  output-directory module no longer imports the config loader, which now
  imports the packs.
- `src/launch/` gains the pin chain walk in `resolve.ts`, the `mise` source
  in `mise.ts`, the `path` source in `path.ts` and the upward search they
  share, bounded at the repo root, in `walk.ts`. `launchFix` is gone: a fix
  launches through `launchCheck`, as a check does.
- `TOOLCHAINS`, beside `TOOLS` in `src/packs/tools.ts`, lists the
  executables a toolchain ships that an adapter runs directly: `go`, `cargo`,
  `terraform`, `tofu` and `gofmt`, each resolving through its toolchain's own
  pin. It's exported from `src/packs/` but not from the package root.
- Legacy invariance is pinned in two halves. `test/contract/invariance.contract.test.ts`
  drives the real CLI in-process with every spawn faked and holds the
  resolved checks, argv and summaries the examples produced before this
  release to the goldens under `test/fixtures/invariance/`;
  `test/e2e/invariance.e2e.test.ts` runs the same examples for real. A
  release that moves a check, an argv or a summary field fails one of them.
- `test/contract/flags.contract.test.ts` locks each run flag and consumer
  variable: `--config`, `--out`, `--defaults`, `--pins`, `--static-only`,
  `--discover` and `--base`, the variables behind them, and the flags `fix`
  refuses.
- `docs/contract.md` tables every `summary.json` field, top-level and per
  check, with its type and when it's present, taken from the code's writers,
  and `summary.contract.test.ts` fails when a table's names or its "always"
  rows drift from the JSON Schema.
- The repo's root `mise.toml` pins every e2e toolchain at the version its
  rows were checked against, and `test/helpers/toolchains.ts` gates each
  pack's e2e cases on them; CI installs them with `jdx/mise-action` and sets
  `CHECKRIDE_REQUIRE_TOOLCHAINS=1`, as the publish workflow does.
- The e2e toolchains go on `PATH` without mise's shims, in CI and the
  publish workflow: a shim picks its tool from the working directory's
  `mise.toml`, which the temp copies the cases run in lack, so `cargo
  nextest` found only its own shim. The trust cases drop the variables mise
  reads as CI, where it trusts every config file; a setup step that may
  download gets one retry; and a toolchain probe that fails quotes its own
  error.
- A full stryker run starts from its sandbox: it runs the tests through
  `vitest.stryker.config.ts`, which leaves out the one integration test whose
  `git ls-files` reads nothing in the gitignored `.stryker-tmp` and failed
  every unscoped dry run. `pnpm check` still runs that test.
- `docs/diagrams/polyglot-run.svg` draws a run once a repo has targets:
  toolchain markers becoming targets, the six stages a run goes through with
  the flags that steer each, and what a run writes and who reads it.
- The README, every page under `docs/` and the site's pages describe this
  release's packs, targets, commands and flags.

## [0.14.0] - 2026-10-09

### Changed

- **`init` now pins newer tools.** New scaffolds get oxlint 1.87.0 (with
  oxlint-tsgolint 7.0.2003), fallow 3.31.0, markdownlint-cli2 0.23.3, cspell
  10.3.6, vale 3.24.0 and publint 0.3.25, the versions checkride itself now
  runs. An existing repo keeps whatever it installed; re-run `checkride init` or
  bump it yourself.
- **oxlint 1.87 checks function scoping inside tests.** It now applies
  `unicorn/consistent-function-scoping` inside test callbacks, so a project
  moving to the new pin can see it fire on helpers defined in a test. The
  template doesn't exempt tests from it; checkride moved its own 11 flagged
  helpers to the outermost scope their captures allow instead.
- **New projects start on TypeScript 7, vitest 5 and stryker 10.** `init` now
  pins typescript 7.0.2 with @types/node 22.20.5, vitest and
  @vitest/coverage-v8 5.0.3, and @stryker-mutator/core and vitest-runner
  10.0.0, and checkride builds and tests itself on them. checkride runs each
  project's own TypeScript, so an existing project on 5 or 6 is unaffected, and
  the published package doesn't change: its JavaScript is byte-identical to a
  TypeScript 6 build. Two upstream gaps need a workaround, both covered in
  `docs/tools.md`: TypeScript 7 drops the JavaScript compiler API that
  stryker's tsconfig rewrite calls (a one-line `stryker.config.mjs` fix), and
  stryker's vitest runner selects no tests under vitest 5, so every mutant
  survives with no error (stryker-js #6210; checkride carries the unreleased
  fix as a pnpm patch). typescript-eslint and ts-jest still keep a project on
  TypeScript 6.
- **Tested on Node 26.** CI now runs on Node 26 beside 22.18.0 and 24, on macOS
  and Linux, ahead of 26 becoming LTS on 2026-10-28, and the README's tested
  envelope and the install tables name it. Nothing requires it: the floor stays
  at 22.18.0.

### Fixed

- **The gate's verdict no longer shows as bare `Stop says:` lines outside the
  terminal.** Claude Code's SDK, which Zed and the other ACP clients, the
  desktop app and the IDE extensions run it through, writes `<hook> says: ` in
  front of every line of a hook's `systemMessage`. The two blank lines that set
  the verdict apart in the terminal rendered there as empty `Stop says:` lines.
  `gate --harness claude` now pads the verdict only when
  `CLAUDE_CODE_ENTRYPOINT` is `cli` or unset, which is how Claude Code names the
  terminal. Every other host gets the bare verdict, and already shows it apart
  from the transcript.

### Internal

- `@vvago/vale` 3.24.0 carries a pnpm patch that downloads vale from the
  release's github.com links instead of GitHub's REST API, which allows
  anonymous callers 60 requests an hour per IP. CI's macOS / Node 26 job failed
  its install three times with a 403 on that download; patched, it installs
  cleanly, and every download is still checked against the pinned sha256.
  `docs/tools.md` shows prose-slot users how to carry the same patch.
- A mutation canary (`test/e2e/mutation-canary.e2e.test.ts`) runs the repo's
  real `stryker.config.mjs` against a three-test project in seconds and fails
  when no mutant is killed. stryker broke twice this cycle without saying so
  (stryker-js #6210 under vitest 5, a tsconfig-rewrite crash under TypeScript
  7), and both times only a 25-minute mutation run showed it. AGENTS.md gains a
  "Patched dependencies" section: when to run the canary and how to retire a
  patch.
- The dependency audit (`security`) is opt-in in this repo's own config, so
  `pnpm check`, CI, the plumbbob build gate and `/version` skip it; run it with
  `pnpm check --include security`. `pnpm audit` answers to the day's advisory
  feed rather than the change under test, and braces 3.0.3 has a high advisory
  with no patched release yet. brace-expansion, fast-uri and source-map-js
  cleared with a plain re-resolve, the `smol-toml` override is re-scoped to
  `<1.8.1`, and the `qs` override is still load-bearing. None of it reaches the
  published package, which has no runtime dependencies.
- fallow 3.31.0 moves the dupes report to schema 10. Every field the baseline
  parsers read is unchanged, checked on a probe project carrying a real finding
  of each kind.
- `docs/spec-polyglot.md` plans the next build in 14 phases: polyglot targets
  and language packs, the `schema` slot, a standalone binary, and what the
  PR-review agent behind #6 and #7 needs from `.check/`. It supersedes the
  polyglot and slot-provenance drafts, and builds the test-layout spec, which
  lands with it, as Phase 4. Its mutation floor now cites
  `stryker.config.mjs`'s break threshold (68) instead of a carried-over 55.

## [0.13.0] - 2026-09-17

### Contract

- **`Adapter` no longer carries slot-scoped fields at its top level.** The
  four optional fields `exclude`, `allowlist`, `exemplars`, and `gate` are gone
  from the `Adapter` type. The three the config file carries now travel under
  one typed bag, `options`, keyed by the slot that reads it: `options.links`
  (`{ exclude?, allowlist? }`, read by the built-in links check) and
  `options.prose` (`{ exemplars }`, read by the prose pre-flight). `gate:
  'fallow'` — which meant "derive pass/fail from the parsed report instead of
  the exit code", and is unrelated to the Stop-hook `checkride gate` command —
  has no replacement field: that verdict is now keyed on the adapter *name* in
  the baseline module, beside the fingerprint extractors, so the three `fallow`
  registry entries declare nothing and gate exactly as before. The config-file
  surface is unchanged: `exclude`, `allowlist`, `exemplars`, and `profile` on a
  `{ use }` entry keep their keys, validation, and error messages, and the JSON
  schema is untouched. Affected: a TypeScript consumer that reads
  `adapter.exclude`/`.allowlist`/`.exemplars`/`.gate` off `ADAPTERS` or a
  `ResolvedCheck` — read `adapter.options?.links`/`.prose` instead — or that
  builds an `Adapter` literal with those keys. Every value export is unchanged.
- **`checkride.baseline.json` is a promised surface** (docs/contract.md
  §`checkride.baseline.json`). Its shape is versioned by its own
  `schema_version` (`1`) and published as `schema/checkride.baseline.schema.json`,
  shipped in the package; under version 1 the field set is `schema_version` +
  `slots` and grows only additively, in lockstep with the schema. Promised:
  keys carry no line or column for the oxlint/ast-grep/cspell/vale extractors
  (fallow keys on category and symbol, with a position only for a finding
  that has no symbol); every writer emits the canonical form (sorted slots,
  sorted unique keys, two-space indent, trailing newline) atomically; the
  reader ignores unknown fields, drops malformed entries, defaults a missing
  version to 1, and rejects a newer version whole. Not promised: the message
  text inside a key, which is the tool's — a tool or extractor change that
  re-keys findings is named in these notes and needs a recapture, as 0.6.0
  and 0.9.4 did. Locked by `test/contract/baseline.contract.test.ts`.
  Additive: no file any 0.x release wrote changes shape.

### Changed

- **`exclude` and `allowlist` on a non-`links` entry are no longer carried onto
  the adapter.** They were always documented as links-only and ignored by every
  other slot, but resolution copied them onto whatever adapter the entry named.
  They are now validated wherever they appear (a bad regex is still a friendly
  config error) and attached only when the slot is `links` — the rule
  `exemplars` already followed for `prose`. No run's verdict changes.
- **`init` and `agent-setup` say which package manager they wrote for.** Both
  print `  package manager: <pm> (detected)` as the first line under their
  headline — `doctor`'s wording — so a run in an npm, yarn, or bun repo shows
  up front which manager the `check` alias, the AGENTS.md stanza, and the
  hooks were spelled for. New-project `init` prints it too (pnpm, which the
  scaffold assumes), ahead of its `next:` line.

### Fixed

- **`no-deep-sibling-import` no longer flags a nested file climbing to its
  parent level.** The rule's regex read the second `..` of `'../../config.js'`
  as a sibling module's name, so a test inside a folder module
  (`src/<module>/__tests__/`) could not import anything outside its own folder.
  `'../../config.js'` and `'../../baseline/index.js'` are the parent level's
  interface and now pass, at any depth; a genuine reach past a sibling's index
  (`'../orchestrator/spawn.js'`, `'../../baseline/store.js'`) is still an
  error. Consumer projects pick up the fix by re-copying the rule from
  `templates/shared/rules/`.
- Overrode `smol-toml` to 1.8.0 for GHSA-7w5x-hrqm-74c2 (high severity;
  dev-only, via `markdownlint-cli2`). An override entry rather than a
  re-resolve: markdownlint-cli2 0.23.2 — its latest — pins `smol-toml` at
  exactly 1.7.0, so no range of its own reaches the patched line. cspell
  already carried 1.8.0, and the lockfile now holds that one copy.
- `writeBaseline` deduplicates keys within a slot, so a merge that doubled a
  line is written back as the set it always was.
- The README's list of baseline-capable slots omitted `prose` (vale), present
  since 0.12.1, and its illustrative oxlint key lacked the `eslint(…)` rule
  prefix that oxlint's `code` field carries.
- **The README install section no longer reads as pnpm-only.** The
  existing-repository path lists the npm, yarn, and bun forms (exact-pinned
  under each), the new-project path says what it always was — a pnpm
  scaffold — and points other managers at the existing-repository path, and
  the Package managers subsection now matches the code: `packageManager`
  beats the lockfile, the lockfile precedence is `pnpm-lock.yaml` →
  `bun.lock` → `bun.lockb` → `yarn.lock` → `package-lock.json`, and `pack`
  joins `security` as a manager-specific slot (pnpm or npm). `docs/tools.md`
  holds the one canonical table; the README links it instead of restating it.

### Internal

- `src/orchestrator.ts` is now the folder module `src/orchestrator/` behind a
  barrel: the contract types, selection, spawning and the fatal-signal
  registry, option resolution, terminal output, the per-check pipeline and
  wave scheduler, `runChecks`, and `checkride fix` each in a named file. No
  change to runtime behavior or the public API; the test moved with it to
  `src/orchestrator/__tests__/`.

## [0.12.5] - 2026-09-04

### Changed

- **The `spell` slot reports common typos, not unknown words.** The cspell
  config `checkride init` scaffolds — and this repo's own — now sets
  `"unknownWords": "report-common-typos"`, so a red `spell` means a word from
  cspell's common-misspellings list (`recieve`, `seperate`, `occured`), never a
  tool name or a domain term the dictionary has not met. The scaffolded `words`
  allowlist starts empty, and this repo's 87-entry list — one that 37 of its
  247 commits had to touch — is gone. The trade is recall on a novel
  misspelling of a real word, which is the recall the noise was already
  costing. `language` widens to `en,en-GB`, so Canadian and British spellings
  (`colour`, `behaviour`) pass without a second dictionary. Existing adopters
  opt in by adding the two settings to their `cspell.json`; `cspell --report
  typos --words-only --unique .` previews what a repo would still flag.

### Fixed

- **A `security` run against an unreachable advisory endpoint no longer sits
  for four minutes and then says nothing.** The adapter passes
  `--fetch-retries=1 --fetch-timeout=15000`, so pnpm gives up in about 40s
  instead of its default ~250s. The failure is reported as `exit_code: -1` —
  could not verify, the code the plugin's readers already name a harness
  problem rather than a finding — with pnpm's own message printed under the
  slot's status line. Any `exit_code: -1` slot now prints its reason there: a
  built-in's `check-<slot>:` line, or the `timed out after Ns` note.
- A slot's stderr is persisted as `.check/<slot>.stderr.txt` even when its
  stdout won as a JSON artifact. The security evaluator's explanation used to
  be dropped on that path, leaving `.check/security.json` as the only trace.
- Re-resolved `fast-uri` to 3.1.7 (four high advisories: GHSA-5jgf-p345-68v8,
  GHSA-f65p-4m7j-42xc, GHSA-fph4-wmhf-6fwf, GHSA-jqff-g426-hqxp) and `qs` to
  6.16.0 (GHSA-4mjr-xmp4-gh2g, GHSA-x5fp-wj9c-mxmx). Both dev-only and
  transitive. `fast-uri` needed no override entry — ajv's own `^3.0.1` reaches
  the patched line — while the `qs` entry was re-scoped from `>=6.11.1
  <6.15.2` to `>=2.2.5 <6.16.0`, since the newer advisories left 6.15.3 exposed
  inside the old range's blind spot. Removing that entry drops `qs` to 6.15.1
  and three moderates return, so it stays.

### Internal

- Dev-dependency patch bumps, mirrored into the adapter `devDeps` that
  `checkride init` scaffolds and `doctor` recommends: `@vvago/vale` 3.17.1,
  `@ast-grep/cli` 0.45.3, `publint` 0.3.24, and the `vitest` /
  `@vitest/coverage-v8` pair 4.1.11 (their peer range pins them to the same
  version). The vale repin closes the one left open when `minimumReleaseAge`
  blocked 3.17.1 during the prose-slot build.
- `fallow` 3.9.1 -> 3.22.0. Its report schema moved (11 for health, 9 for
  dead-code and dupes, from 7), which the parser accepts by design — the floor
  is a minimum, not an exact match. Re-verified that every field the fallow
  parsers read survives the jump, including against a health report carrying a
  real finding, since a silent shape drift would read as zero findings and
  pass. No new findings on this repo; thresholds are unchanged.
- `oxlint` 1.81.0 with `oxlint-tsgolint` 7.0.2001 — one bump, not two: oxlint
  1.81 declares the tsgolint peer as `>=7.0.2001`, and tsgolint renumbered from
  0.25.0 to track TypeScript 7. It brought two new rules. `no-irregular-
  whitespace` caught a zero-width space in a `src/pack.ts` doc comment, wedged
  there to stop a glob's `*/` closing the comment — reworded so no invisible
  character is load-bearing. `no-await-in-loop` is off for `**/*.test.ts`:
  those suites mutate one shared directory and awaiting in the loop is the
  correctness constraint, not an oversight.
- `cspell` 10.2.0. Its word splitter changed (camelCase, symbols, numbers,
  soft hyphens, opt-in Intl segmentation), so the `report-common-typos` mode
  adopted a version earlier was re-verified rather than assumed: same five
  typos flagged, jargon and Canadian spellings still clean, `cspell:ignore`
  still honoured, and the mode still filters (10 words under `report-all`
  against 5 under `report-common-typos`). 10.2.1 exists but sits inside the
  48-hour `minimumReleaseAge` cooldown.
- The `/version` release gate widened from `--only docs,links,spell,test` to
  the full `pnpm check`. Repo-local skill, not shipped.

## [0.12.4] - 2026-09-02

### Added

- **A narrowed run's summary now states its own narrowing.** Slots deselected
  by `--only`/`--skip` ride `.check/summary.json` as skipped rows naming the
  flag (`not in --only`, `skipped by --skip`), so a consumer reading the
  artifact after a gate profile or an iteration loop can tell the subset from
  the whole. Opt-in slots that simply sat out are not narrowing and stay
  absent, as before. The human summary reports the same narrowed set.

### Changed

- **The gate verdict reads as one sentence.** The glyph now trails the clause
  it confirms and every detail rides a single parenthetical — `checkride green
  in 4.1s ✔ (10 checks, without test, slowest: spell in 1.8s)` — in place of
  the old leading-glyph, dash-chained form. A gate profile names its narrowing
  directly (`only types, lint`, `without test`, `affected-only`) rather than
  the `gate profile: … — NOT the full check` boilerplate, so a narrowed green
  still cannot read as a full green. This moves a frozen surface: anything
  matching the old verdict string verbatim needs updating, and
  `docs/contract.md` and its contract test move with it. The `AGENTS.md`
  stanza that `checkride init` writes describes the new wording.

### Fixed

- The gate's user-visible verdict no longer lands glued to the turn's last
  sentence. The harness prints a hook's `systemMessage` immediately after the
  previous text, so the verdict now carries its own two-newline lead. Only the
  user-facing channel is padded; the agent-facing `reason` and the stderr line
  are untouched.
- Re-resolved `browserslist` to 4.28.8 for GHSA-c83g-rgw3-j3cx and
  GHSA-73wf-gq98-2v4g (high severity; dev-only, via `@stryker-mutator/core` →
  `@babel/core` → `@babel/helper-compilation-targets`). No override entry —
  `helper-compilation-targets` already declares `^4.24.0`, so a plain
  re-resolve takes the patched line.

### Internal

- `gateDetail` splits back into `greenDetail` and `redDetail` behind a thin
  dispatcher, clearing fallow's health threshold after the earlier
  consolidation pushed it to cyclomatic 10. Pure extraction — the verdict
  strings are byte-identical.

## [0.12.2] - 2026-08-12

### Added

- **A `prose-voice` example** under `examples/`: the `prose` slot end to end —
  a legacy doc grandfathered at eight findings, violations that trip
  `Repo.Drift` in fresh markdown and `Repo.ThereIs`/`Repo.Latin` inside a
  TypeScript doc comment, a ratchet scenario pruning the baseline, and the
  `docs/voice` exemplars the AGENTS.md stanza points writing sessions at. The
  e2e harness grows a `proseRules` violation field so an example asserts
  *which* vale rule fired, not merely that `prose` went red.

### Fixed

- The `prose` exemplars pre-flight now says `is a file, not a directory` when
  a file sits at the configured path, instead of the false `does not exist`.
- Re-resolved `nanoid` to 3.3.18 for GHSA-2v37-7h3g-55p8 (high severity;
  dev-only, via vitest → vite → postcss). No override entry — postcss's own
  range already permits the patched line.

### Internal

- New tests pin the default runner's exemplars pre-flight wiring, and the rule
  that a run whose vale output is unreadable masks nothing and prunes nothing
  while the slots the run did observe still ratchet.

## [0.12.1] - 2026-08-07

### Added

- **A `prose` slot for writing-style linting**, powered by `vale`. Opt-in like
  `format`, it checks markdown and TypeScript doc comments (via a JS format
  mapping, so code and string literals stay untouched) for doubled words,
  Latin abbreviations (`e.g.`/`i.e.`/`etc.`), hyphenated `-ly` adverbs,
  sentence-initial "There is", weasel words (off by default — the one
  subjective rule), and the lexical fingerprints of AI-generated prose:
  overused vocabulary like `delve`/`tapestry`/`meticulous`, stock frames like
  "it's not just X — it's Y", and the minted corporate dialect (`the ask`,
  `learnings`, `leverage`/`utilize` as verbs). `init --add prose` scaffolds a
  hermetic, repo-owned vale config and six house-style rule files under
  `.vale/styles/Repo/` — no upstream package, no `vale sync` needed on the
  default path. Findings ratchet through the shared baseline the same way
  `lint`/`struct`/`spell` already do. `spell` keeps sole ownership of
  spelling; the scaffold disables vale's own dictionary and vocabulary
  checks to avoid a second, conflicting wordlist.
- **An `exemplars` config key on the `prose` slot**, for anchoring voice
  rather than just policing vocabulary. Point it at a directory of
  hand-written prose and the generated AGENTS.md stanza tells writing
  sessions to read and imitate it before touching markdown or doc comments —
  and never to edit or add to it, since a generated "improvement" would
  replace the human original with a copy of the model's own register. The
  check itself fails if the named directory is missing or empty, so a stale
  config can't stay green; checkride never scores prose against the
  exemplars, since judging voice deliberately stays a human call.

### Fixed

- The README's slot table, its opt-in-slots sentence, the cheat sheet's
  pipeline table, and the config schema's `checks` description had all
  drifted out of sync with the slot registry over several releases (missing
  the publish-ready bundle, missing `dupes`/`health`, undercounting opt-in
  slots). Brought current and pinned by a new test that fails whenever a
  slot is added without updating all four surfaces.

### Internal

- checkride now dogfoods its own `prose` slot: 112 initial findings fixed by
  hand (11 subject-first rewrites, 28 Latin substitutions, 21 `-ly`-hyphen
  drops), landing at zero findings with no baseline grandfathering needed.

## [0.12.0] - 2026-08-07

### Added

- **`checkride recover` — restore a clobbered baseline from git history.** The
  motivating incident: checkride landed in a large monorepo, other open PRs
  merged the trunk back, and `checkride.baseline.json` came out of the merges
  with many entries silently deleted (an agent resolving a conflict by removing
  the "problem" lines, most likely). Missing entries fail closed, so the team
  hit a wall of red with no tooling to diagnose or undo it — the remedy was
  manual git archaeology, and the tempting wrong move, re-running
  `checkride baseline`, would have grandfathered every genuinely-new finding
  introduced since the damage.

  `checkride recover` does the dig instead: it walks the baseline file's recent
  commits (`--depth`, default 25), dedupes them into at most five distinct
  snapshots plus one synthesized union, and lists them with `+restored/−absent`
  deltas against the current file. `--pick <n|sha|union>` applies one by writing
  the file directly — never `git checkout` — so the restore is an ordinary
  working-tree edit to review and commit. The default write is the union of the
  candidate and the current file: nothing is removed, and a stale resurrected
  key is pruned by the ratchet on the next full green run. `--exact` writes the
  snapshot verbatim (refused while the file has uncommitted changes), `--dry-run`
  previews the per-slot delta, `--json` emits the machine shape. Shallow clones
  list with a truncation note; a repo with no committed baseline history says so
  at exit 0.

- **A mangled or plundered baseline now explains itself.** A committed
  `checkride.baseline.json` that no longer parses (a botched merge, usually)
  used to be indistinguishable from having no baseline: every grandfathered
  finding reported red with no hint why. A run now prints one stderr line under
  the summary naming the file as present-but-unparseable and pointing at
  `checkride recover`; `checkride doctor` grows an advisory workspace row with
  the same diagnosis (and the key count when the file is healthy). And when the
  file parses but a merge silently dropped entries, a red run probes git history
  (best-effort, bounded at 750 ms, silent on any failure) and prints one hint —
  `N of M new finding(s) were grandfathered until <sha>` — naming
  `checkride recover` as the remedy, so a wall of red arrives with its diagnosis
  attached.

### Changed

- **The baseline file is canonical on disk.** `writeBaseline` now sorts the
  top-level slots (keys within a slot were already sorted), so two branches that
  grandfather the same debt produce byte-identical files instead of
  insertion-order diff churn — the README's "the file is canonical" claim is now
  true on disk, not just in comparisons.

- **`DoctorEnv` gained a required `readText` probe** (it feeds doctor's new
  baseline row). The type sits outside the promised programmatic surface, but a
  TypeScript consumer injecting a custom `env` into `runDoctor` adds one field
  on upgrade.

### Contract

- New command `checkride recover` with `--pick <n|sha|union>`, `--exact`,
  `--dry-run`, `--depth <n>`, and `--json` (docs/contract.md §CLI). List mode is
  a reader: Markdown on stdout, exit 0. Apply mode writes
  `checkride.baseline.json` atomically and never mutates git state. Exit codes
  are 0 and 2 only — never 1. Additive; every existing command and flag is
  unchanged.

### Internal

- The website caught up with the product and can no longer drift: a new
  `agents.html` covers the bundled plugin, the Claude Code / Cursor
  asymmetries, and the "could not run" verdict; the command reference gained
  `recover`, `hooks`, `gate`, `triage`, and `qa`; and `test/site.test.ts` +
  cspell now hold `site/` under `pnpm check` (inline scripts must parse, the
  command and slot tables must track `CLI_COMMANDS` and `SLOTS`, internal links
  must resolve). Every baseline-adjacent doc (README, getting-started, CI,
  cheatsheet, plugin skill) now routes a clobbered baseline to `recover`.

## [0.11.2] - 2026-08-04

### Changed

- **A Cursor stand-down now reaches the user, exactly once.** The promise since
  0.11.0 was that a stand-down is never silent: Claude Code gets a
  `systemMessage`, Cursor gets stderr. Those were never equivalent, and the
  Cursor half does not hold — Cursor documents no channel that shows hook stderr
  to a user, mentioning only a Hooks output panel under **Customize** that
  someone has to go and open. So on the one verdict whose entire purpose is to
  name a fix only a human can apply (`pnpm install`, an `engines` pin), the human
  saw nothing.

  `followup_message` is the field that reaches the chat, and the reason it was
  avoided is real: it *submits a new turn*, so a stand-down spending it every
  turn rebuilds the unbounded loop 0.11.0 removed. It is therefore rationed to
  one. The generated hook script already reads `loop_count` to bound `block`, and
  that same guard now bounds `stand_down` — one nudge naming the fix, silence
  after. The guard errs toward quiet: Cursor's `loop_count` counts every
  auto-follow-up in a conversation rather than the consecutive ones, so an
  over-count costs a silent stand-down and never a loop.

- **`CHECKRIDE_GATE_RETRY`, a new environment variable the generated gate script
  sets.** checkride's own stand-down — a refusal it detects from inside, such as
  an `engines` pin the hook's Node fails — needs the same one-shot bound and
  cannot compute it, because the stop payload reaches the hook script and never
  the child process. The script now exports `0` when the one message is unspent
  and `1` when it is not, and `checkride gate --harness cursor` emits a followup
  only on an explicit `0`.

  **Absence is not `0`.** A hook script generated before this release exports
  neither value and keeps the older stderr-only behavior. That asymmetry is the
  point: it is what stops a refreshed checkride from looping under an
  unrefreshed script, given the `loop_limit: null` the gate's own hook entry
  asks for. Run `checkride agent-setup` to pick up the new script.

  The variable is an internal contract between the two halves checkride
  generates, not a knob — setting it by hand only suppresses or unlocks one
  message.

## [0.11.1] - 2026-08-04

### Fixed

- **The Cursor stop gate no longer writes package-manager noise to the channel
  Cursor parses as protocol.** The two generated gate scripts were asymmetric,
  and accidentally so: the Claude Code script captured the run, so a failed
  launch wrote into a variable it could then decline to print, while the Cursor
  script ran the launcher uncaptured in order to let checkride's own JSON pass
  straight through. A *failed* launch writes to that same stdout, and nothing
  filtered it — so in a repo whose dependencies were never installed, two lines
  of pnpm resolution error landed on stdout while the correct stand-down
  explanation went to stderr.

  The turn still ended as intended, because Cursor does not parse that text as a
  hook body. The reason to fix it anyway is what happens if it ever does: a
  bare-text followup would submit a new turn on every stand-down, rebuilding the
  unbounded loop 0.11.0 removed, and doing it on the one cause an agent can do
  nothing about. It also muddies the gate's own diagnostic — a maintainer
  reading a Cursor transcript sees a dependency-resolution error on the protocol
  channel and a different, correct explanation beside it on stderr.

  Both scripts now capture, and each re-prints that body only on the two exit
  statuses checkride answers with by design. Anything else is the launcher's
  error rather than a verdict, and `block`/`stand_down` own stdout there alone.

### Internal

- The marketing site under `site/` picks up Fathom analytics and Open Graph plus
  Twitter Card metadata across all three pages. The published package is
  unchanged.

## [0.11.0] - 2026-08-04

### Added

- **`gate.preflight` — a supported seam for wrapping the stop gate.** checkride
  owns the generated hook scripts and overwrites them on every refresh, so a repo
  with something to say before the gate had nowhere to say it: editing the script
  lost the edit, and re-pointing the harness config lost it to the next
  `hooks add`. A `"preflight"` under `gate` in checkride.config.json names a
  repo-relative script the generated gate runs, from the repo root, before
  checkride is started — which is what lets it answer for a repo where checkride
  *cannot* start.

  Its exit code is read in the gate's own vocabulary rather than a second
  convention: `0` runs the gate, `2` blocks the turn, anything else stands the
  gate down. Both non-zero branches use the script's output as the message and
  never start checkride. A configured path that does not exist **blocks**, so a
  typo cannot quietly disarm the gate.

  It is a config key rather than a `hooks add --preflight` flag for one reason:
  the path is re-read on every write, so a teammate running the bare command
  restores the wiring instead of silently dropping it. A preflight narrows
  nothing, so it never adds the "NOT the full check" clause to a verdict.

### Contract

- **A could-not-run gate now blocks only when blocking could lead to a fix.**
  Previously every could-not-run verdict blocked, in both harnesses, on the
  reasoning that a gate which stops gating is a vacuous green. That reasoning
  holds only while the block can *cause* the fix, and for a whole class of causes
  it cannot: the harness re-prompts the same agent, which has no lever to pull.
  The observed end of that road is an unbounded retry against an impossible
  remedy, and then a contributor removing the gate.

  Launch refusals are now classified by who can clear them. A **repo** refusal —
  no `check` script, no package.json — blocks exactly as before, because an agent
  holding the edit tools can fix it. (A missing `check` script stays blocking for
  a second reason: it is the one refusal an agent could otherwise *create* to
  escape the gate.) An **environment** refusal — an `engines` pin the hook's Node
  fails, a corepack that will not verify the package manager, a package manager
  absent from `PATH` — stands down: exit 0, no `decision`, `green: false`.

  Two properties are promised about the stand-down and neither may be weakened:
  it is never silent (Claude Code gets a `systemMessage`, Cursor gets stderr,
  both stating that nothing was verified), and it is never reported as green.
  `docs/contract.md` and `test/contract/gate-verdict.contract.test.ts` are
  updated deliberately; a hook script that reads only the exit status will now
  let a turn end on an environment refusal, which is the intended change.

### Changed

- **`init` now pins markdownlint-cli2 0.23.2 for the `docs` slot**, up from
  0.23.1 — the version that resolves a vulnerable `js-yaml`
  (GHSA-pm4m-ph32-ghv5) transitively into every repo it sets up. An existing
  repo keeps whatever it installed; re-run `checkride init` or bump it yourself.

### Fixed

- **An uninstalled repo no longer traps the agent in an unbreakable loop.** A
  developer who pulled a branch that newly added checkride — or cloned fresh —
  and started a session before `<pm> install` got a gate that blocked every turn
  with `checkride gate is not resolvable in this repo. Install checkride (or
  re-run checkride agent-setup)`. Every part of that was a dead end: the
  suggested remedy needs the missing binary, and in a repo with a customized
  AGENTS.md stanza `agent-setup` would refuse and exit 2 even if it could run.
  The actual fix, `<pm> install`, was never named. Nothing bounded the retry.

  The generated gate now distinguishes the two ways checkride can fail to answer.
  Dependencies never installed → it names `<pm> install`, says checkride is a
  devDependency, and stands down. Installed but not answering → it blocks, as
  before, since there is no remedy to name. Yarn PnP is recognized, so a healthy
  PnP repo is not misread as uninstalled.

- **Both generated gates bound every could-not-run cause.** The scripts now read
  the Stop payload from stdin and consult Claude Code's `stop_hook_active` and
  Cursor's `loop_count`. On the second consecutive could-not-run, whatever the
  cause, the gate stands down instead of blocking again — the previous script
  read no stdin at all, so `stop_hook_active` was discarded and
  `"loop_limit": null` left the Cursor gate unbounded by design. A **red**
  pipeline is deliberately still unbounded: that loop is the gate working.

- **The claude gate no longer forwards the launcher's error as a hook body.** On
  a missing install pnpm writes `ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL` to *stdout*
  — ahead of a stray `undefined` on pnpm 11 — which the script captured into
  `$body` and printed where Claude Code expects JSON. The status is now checked
  before the body is forwarded, so a body travels only when checkride wrote it.

- **A refusal the repo can fix is no longer explained by the hook's Node.** The
  `nodeClause` paragraph rode on every refusal, so "this repo has no `check`
  script" was followed by an account of non-login shells and interpreter
  alignment. It is now attached to environment refusals only.

- **A red run could be reported as "could not run" on Linux.** `isFresh` judged
  the summary this run wrote by comparing its mtime against a `Date.now()`
  reading taken just before the check spawned — and those are not the same
  clock. Linux mtimes come from the kernel's coarse timer-tick clock, so a
  summary written *after* `startedAt` routinely landed a few milliseconds behind
  it: 934 of 2000 writes in a container, and 0 of 2000 on APFS. When it misfired
  the gate read its own summary as a previous run's, believed an `engines`-pin
  marker the check had merely printed, and blamed the environment for broken
  code. `MTIME_TOLERANCE_MS` already guarded the same comparison in `triage/`;
  the gate's own copy had dropped it. This is what turned the Linux CI legs red
  on v0.10.2 and v0.10.3 while both macOS legs stayed green.

- **A green run that skipped most of its slots says so.** `✔ all checks passed`
  is a true sentence about the checks that ran and a misleading one about the
  repo, and the gap was invisible exactly where it matters: a repo configuring
  almost nothing reported the same confident green as one configuring
  everything. The line now reads `✔ all checks passed in 13ms — only 1 of 8
  checks ran, 7 skipped` whenever any slot sat out. `--strict` is unchanged; its
  floor is *zero* checks, which an always-available slot like `links` keeps a
  repo off by itself.

### Internal

- CI dumps a failing slot's captured streams into collapsible log groups and
  keeps `.check/` as an artifact. A red run logged `✘ test` and nothing else,
  and on a hosted runner the directory holding the reason died with the
  workspace — so the Linux-only gate failure above had to be reproduced in a
  container before it could be read at all.

- Dependency audit cleared and mostly retired. Two high advisories were open
  (`fast-uri` GHSA-7p8r-x3mc-p8w7, `brace-expansion` GHSA-rgw5-rvv9-x895), both
  already carrying an override whose range the advisory had since outgrown.
  Re-resolving showed four of the five overrides were dead weight — the parents'
  own ranges reach patched versions — so they were removed rather than widened,
  leaving one. No runtime `dependencies` are declared, so none of this ever
  reached the tarball.

## [0.10.3] - 2026-08-01

### Added

- **Both Cursor guards now cover the shell.** `protect` and `dirty` each take a
  second `.cursor/hooks.json` entry — on `beforeShellExecution` and
  `afterShellExecution` — whose matchers run against the command string rather
  than a tool name. This closes the older of the two documented Cursor gaps:
  `echo … > checkride.baseline.json` is a shell call, not a `Write`, so no
  file-tool matcher could ever see it, and a turn that wrote only through the
  shell used to skip the gate entirely.

  The standing objection was that matching the shell means parsing arbitrary
  command lines, and a guard that fires on a wrong parse is worse than one with
  a known hole. That objection is answered rather than dropped. `protect`'s
  matcher admits only commands already naming an accounting path — reads
  included — and the script then denies solely on demonstrated write intent: a
  `>`/`>>` redirect target, or a positional argument of `rm`, `mv`, `tee`,
  `sed -i`, `dd of=` and kin. Anything it cannot read that way is allowed, so
  `cat`, `jq`, `grep` and `cp .check/summary.json /tmp/x` keep working, as
  triage requires. `dirty` decides from its matcher alone and biases the other
  way, toward marking a turn dirty, because there the recoverable error is one
  extra pipeline run.

  Both entries share their sibling's name and script: one guard, one
  `--remove-hook protect`, one `.cjs` branching on `hook_event_name`. The gate
  takes no shell entry — it is not per-call. Claude Code's half of the gap stays
  open; `permissions.deny` is a file-path list, and a `Bash` matcher there would
  mean shipping a generated script that harness does not currently need.

### Changed

- **The AGENTS.md stanza no longer promises the gate ran everything.** It said
  the stop-gate hook "runs the full `pnpm check`" and told the agent to "let the
  hook run the authoritative pipeline once at the end" — written before gate
  profiles existed, and false in any repo that declares one. The cost of that is
  specific: the stanza is what an agent reads *first*, so it pre-authorized
  reading a profiled `✔ green` as done, and the `NOT the full check` clause
  arrived after the agent had already been told the hook was the last word. The
  disclosure and the contract disagreed, and the contract was the one being read
  in advance.

  The paragraph now sends the reader to the gate's own verdict — "read the
  gate's verdict rather than assuming it covered everything" — and says plainly
  that a narrowed green is not the "done" defined above. It names no profile
  deliberately: a repo can add `gate` to `checkride.config.json` without
  re-running `agent-setup`, so any stanza that spelled out a specific profile
  would drift back into over-promising, while the verdict is generated per run
  and cannot.

## [0.10.2] - 2026-07-31

### Added

- **A gate profile, for repos where the full pipeline is too slow to run every
  turn.** `checkride.config.json` gains a `gate` key — `only`, `skip`, `changed`
  — that applies to the stop-gate run and nothing else:

  ```json
  { "gate": { "only": ["types", "lint", "struct"], "changed": true } }
  ```

  The flags are appended after the check script's own, so the profile wins over
  anything the script already carried. The intended shape is a fast gate per
  turn with the full check still binding at commit or in CI; the gate is not the
  only place "done" can be enforced, and in a large repo it should not be the
  expensive one.

  **Every verdict a profiled gate emits says it was a profile**, in those words:
  `checkride ✔ green in 4.1s — gate profile: only types, lint — NOT the full
  check`. That is the price of the feature and it is deliberately not
  configurable. A gate that runs three of eighteen slots and reports a bare
  green has told the reader the work is done, which is the one thing it does not
  know — the vacuous pass this tool exists to prevent, reached from the
  comfortable direction rather than the alarming one. A narrowed red points past
  itself for the same reason. A profile that narrows nothing is treated as no
  profile, so the warning never appears on a run that was in fact complete.

- **checkride aligns the gate to the repo's Node pin.** Before running the check
  script, if the repo names an exact interpreter (`.nvmrc` or `.node-version`)
  and the running Node does not satisfy it, checkride puts a matching installed
  Node in front of the child's `PATH` — so a hook that arrived on the wrong Node
  runs the pipeline on the right one instead of failing to run it at all.

  Four rules bound it, because choosing the interpreter a repo's whole pipeline
  runs on is not a small thing to do silently: only on an explicit pin file
  (`engines.node` is a *range* — a compatibility declaration, not an instruction
  to switch interpreters — and is read for diagnosis only); only when the running
  Node does not already satisfy it; only an interpreter already installed under a
  known layout (nvm, fnm, nodenv, asdf, volta, n — nothing is downloaded and no
  version manager is invoked, since under a non-login shell `nvm` is a shell
  function and not a binary); and never without a line on stderr saying what it
  aligned to and why.

  `CHECKRIDE_NODE_BIN` is the escape hatch in both directions: a directory to use
  verbatim — the documented wrapping point for a layout checkride does not know —
  or `off` to disable alignment entirely. When alignment cannot help, nothing
  changes and the refusal above names the pin, the Node that ran, and the lever.

- **`doctor` reports the Node a hook would get, not just this shell's.** Every
  other row describes the terminal `doctor` was typed into, which is how it said
  `environment ok` about a repo whose gate could not start — the bug was
  invisible to every read-only command checkride had. The new `node pin` row asks
  the question that *is* answerable from any shell: given the repo's pin, could
  checkride put the right Node back if a hook arrived with the wrong one? It is
  never required, so it flags a risk without failing a repo that works.

- **`checkride hooks add <a,b>` / `checkride hooks remove <a,b>` — hook
  management that never touches AGENTS.md.** `agent-setup` writes four things at
  once (the `check` alias, the stanza, the hooks, the Cursor skills) with the
  stanza guard in front of all of them, so managing a hook inherited the stanza's
  problems: a repo whose AGENTS.md had been edited could not remove a hook *at
  all* — the run refused and, by contract, wrote nothing — and a repo mid-upgrade
  had its stanza rewritten by a command it had asked to touch hooks.

  The new command writes only the harness config entries and the generated
  scripts. It never reads or writes AGENTS.md, so no state of that file can block
  it and no run of it can change that file. `--harness <a,b>` and `--dry-run`
  both apply, and both directions are idempotent. `add` defaults to every hook;
  `remove` requires an explicit list, because a bare command that tore out the
  gate would be the silent un-gating checkride exists to prevent.

  `agent-setup` is unchanged, flags and refusal included.

### Changed

- **checkride generates one file for Claude Code, not four.** `protect` is now a
  pair of `permissions.deny` rules and `dirty` is an inline command, so
  `.claude/hooks/checkride-protect.cjs` and `.claude/hooks/checkride-dirty.sh`
  are gone. Both are deleted automatically on the next `agent-setup`, `init`, or
  `hooks add`.

  `protect` gains more than tidiness from the move. Claude Code evaluates a deny
  rule **regardless of what a `PreToolUse` hook returns**, so the same paths are
  now guarded a layer below the hook that used to guard them — and at no cost
  per tool call, where the script spawned Node on every single edit while
  allowing essentially all of them. The rules are also a list checkride
  *appends* to and removes only its own entries from, so a repo can add its own
  suppression files beside them (a `fallow.baseline`, a lint baseline) and keep
  them across every refresh. The generated script could never offer that: it was
  checkride-owned and overwritten wholesale on every run.

  ```json
  "permissions": {
    "deny": ["Edit(**/checkride.baseline.json)", "Edit(**/.check/**)"]
  }
  ```

  `Edit(...)` is the only correct spelling, and getting it wrong fails silently:
  Claude Code checks file paths against `Edit` and `Read` rules only, and a
  `Write(...)` or `NotebookEdit(...)` path rule is accepted, never consulted, and
  warns at startup. An `Edit` rule covers every file-editing tool. `Read` deny
  rules stay deliberately absent — triage reads `.check/` artifacts.

  Nothing moves in the user-facing surface: `--hook protect`,
  `--remove-hook protect`, and `checkride hooks add|remove protect` all mean what
  they meant. **Cursor is unchanged** and still gets all three scripts; its
  config is hooks and nothing else, with no documented file-path deny list to
  move `protect` into.

- **`checkride hooks` counts files changed, not files deleted.** Removing a hook
  a harness expresses as configuration rewrites the config and deletes nothing,
  and the old wording reported that as `removed 0 file(s)` — a run that did
  exactly what was asked, reading as a no-op. The line now names the hooks and
  counts every file it touched.

- **The AGENTS.md stanza no longer prescribes an architecture.** It carried
  checkride's own house style as if it were law — "Named exports only; no
  classes; `.js` extensions on relative imports", plus the barrel-`index.ts`
  rules — into every repo that ran `init` or `agent-setup`. For a repo that uses
  classes, default exports, or bundler-style extensionless imports, that is a
  contract file instructing the agent to write the wrong code. The stanza is
  also the one region a repo cannot correct: editing it is what makes the next
  refresh refuse.

  The `### Module boundaries` section now names where the rules live instead of
  what they say — the `struct` check runs whatever ast-grep rules `sgconfig.yml`
  points at, and those files are the convention. It is emitted only when
  `struct` is an active check; a repo without it gets no section at all. Delete
  `rules/no-class.yml` and the stanza stays true, which is the property it was
  missing.

  `init` still *scaffolds* those rules as its opinionated default — that part is
  a starter you own and can edit, and is unchanged.

- **`--add struct` scaffolds the boundary rule and stops.** It used to write
  four ast-grep rules, three of which are style, not structure: `no-class`,
  `no-default-export`, and `require-js-extension`. A repo that uses classes,
  default exports, or bundler resolution went red the moment it adopted the
  slot — for code it had always written, over a convention it never chose, which
  reads as checkride being broken rather than as a finding. `--add struct` now
  writes `sgconfig.yml` and `rules/no-deep-sibling-import.yml`: the rule that
  makes `struct` the slot it is, and one whose failures mean what they say.

  New-mode `init` still writes all four. That is a different bargain — it is
  creating the package, so there is no prior decision to override — and the
  other rules are listed in `docs/deep-modules.md` for any repo that wants them.

### Fixed

- **A package manager that refuses to start the check script is no longer
  reported as a red pipeline.** In any repo pinning `engines.node`, pnpm answers
  a Node it does not accept with `ERR_PNPM_UNSUPPORTED_ENGINE` and **exit 1** —
  the same exit code a failing test uses. The gate read that as a verdict on the
  code and said so: `checkride ✘ red in 265ms`, exit 2, turn blocked, every turn,
  regardless of what was written. It then sent the reader to
  `.check/summary.json`, which no run had written, because no check had run.

  That is the vacuous gate inverted — not a silent green but a permanent red no
  code change can clear, whose rational response is to switch the gate off. And
  it is not one repo's problem: agent harnesses run hooks in a **non-login
  shell**, which never sources the rc file a version manager puts its shims in,
  so the hook gets the machine's default Node rather than the contributor's. On
  nvm that is the norm, not the exception.

  `gate` now answers a third verdict — **could not run** — for a launch that
  never happened, naming the cause and saying plainly that nothing ran and no
  artifact describes this turn. It still blocks, in both harnesses: an unrunnable
  gate has never been a pass. `triage` gained the matching `could-not-start`
  verdict, since it runs the same script and had folded the same exit into `red`,
  confirming the gate's wrong answer to whoever came asking why.

  The classification is guarded on both sides. Only pnpm's and npm's own error
  codes are matched — npm's `EBADENGINE` *warning* deliberately is not, because
  npm runs the script anyway unless `engine-strict` is set — and a summary
  written by the current run vetoes the whole thing, so a check that merely
  *printed* one of these strings can never be reclassified into an environment
  problem.

- **Upgrading no longer looks like an edit.** 0.10.1 started stamping the stanza
  so a refresh could tell its own output from a customization — but a stanza
  written *before* the stamp carries no evidence either way, so every upgrading
  repo read as `unstamped`, refused, and by contract wrote **nothing**: not the
  stanza, not the config, not the hooks. That is how 0.10.1's own gate-timeout
  fix failed to reach the repos it was written for. The guard protecting AGENTS.md
  prose was withholding a fix for a gate that had silently stopped gating.

  checkride now recognizes the wordings it actually shipped — four distinct texts
  across v0.1.1–v0.10.0, matched on everything but the generated
  `Active checks in this repo:` line, so a repo's own slot list is irrelevant. A
  pre-stamp stanza that matches one is checkride's own output, refreshes without
  `--force`, and comes back stamped; one that matches nothing has been edited and
  is still refused, with a message that now says so plainly instead of hedging
  about indistinguishable wordings.

  The list is closed and needs no maintenance: every release from 0.10.1 stamps
  what it writes, so no future version can add an unstamped wording.

- **The AGENTS.md stanza is package-manager-agnostic.** It hardcoded `pnpm
  check` and `pnpm exec checkride triage` regardless of the repo's package
  manager, while checkride detects that manager everywhere else and README
  promises the tool is agnostic. The stanza is a list of commands an agent is
  told to run, so in an npm repo it was an instruction that cannot succeed: the
  agent either invents a substitute or reports the pipeline as broken. It now
  renders `npm run check` / `npx --no-install checkride triage`, `yarn run
  check`, or `bun run check` from the detected manager, and `pnpm check` is
  unchanged for pnpm repos.

  The Claude Code gate's `statusMessage` had the same bug from the same source
  and is fixed with it — the spinner said `npm check`, which is not a command,
  and `yarn check` names Yarn 1's integrity checker rather than the repo's
  script.

- **The `spell` check no longer trips over checkride's own stanza hash.** The
  `hash=v1…` marker is 16 hex digits, so sooner or later it spells something
  cspell does not recognize (`…fedf…`) and fails a slot for a string checkride
  itself generated. The shipped `cspell.json` now ignores the marker.

### Contract

- **A gate that could not run answers "could not run", not "red"**
  (docs/contract.md §CLI). The exit codes are unchanged and remain the promise —
  2 while blocked under `--harness claude`, always 0 under `--harness cursor` —
  because an unrunnable gate has always blocked. What is new is that the verdict
  distinguishes a red pipeline from a launch that never happened, so anything
  reading the `systemMessage` / `followup_message` body sees a cause instead of a
  pointer to an artifact this run did not write. Additive: a hook script that
  gates on the exit code alone is unaffected.

- **`checkride.config.json` promises a `gate` key** (docs/contract.md §CLI), and
  with it the disclosure: while a profile is active, every gate verdict names the
  profile and states that it was not the full check.

- **`CHECKRIDE_NODE_BIN`** is promised as the hook author's wrapping point: a
  directory prepended to the check run's `PATH`, or `off` to disable checkride's
  own Node-pin alignment.

- **What a hook *is* belongs to the harness** (docs/contract.md §CLI). The three
  hook names stay promised; whether one lands as a config entry, a permission
  rule, or a generated script is checkride's to choose per harness and may change
  again. What is promised about the Claude Code deny rules is the part a consumer
  builds on: checkride appends its own and removes only those. Anyone scripting
  against the *path* `.claude/hooks/checkride-protect.cjs` should read
  `permissions.deny` instead.

## [0.10.1] - 2026-07-31

### Added

- **`init` and `agent-setup` refuse to overwrite an AGENTS.md stanza that has
  been edited.** Repos routinely need a line or two of their own in the contract
  — a directory the `spell` check is allowed to skip, what a custom check means
  here — and the refresh rewrote the marked region blind, taking those additions
  with it. Idempotent, as promised, and lossy: the second run reported
  `changed: false` precisely because the first one had already discarded the
  edit.

  The begin marker now carries a hash of the body checkride generated
  (`<!-- checkride:begin hash=v1… -->`), so a later run can tell its own output
  from a block someone has since changed. A changed one stops the run: exit 2, a
  message naming the file and the two ways forward, and **nothing written at
  all** — not the config, not the hooks — so a refused run leaves the repo
  exactly as it found it, the rule new-mode `init` already followed for scaffold
  collisions. `--force` accepts the loss and refreshes, and now carries that
  meaning on `agent-setup` too, where the flag previously reached nothing.

  Two things are deliberately *not* edits. Reformatting: line endings and
  trailing whitespace are normalized away before hashing, so a Prettier run over
  AGENTS.md does not read as a customization. And anything outside the markers,
  which stays the right home for repo-specific additions — checkride has never
  rewritten a line out there and still does not.

  One-time cost on upgrade: a stanza written by 0.10.0 or earlier carries no
  hash, and an older version's wording is indistinguishable from an edit, so the
  first run after upgrading refuses with its own wording of the message.
  `--force` once stamps it; detection is automatic from then on.

- **`--remove-hook <a,b>` tears an installed hook back out** — the config entry
  and the generated script both. `--hook` only ever chose what to *write*, so
  there was no supported way to drop the gate after the fact. It pairs with
  `--no-hook` to remove without refreshing anything else, and removing `dirty`
  rewrites a surviving gate unguarded, so the gate cannot silently disarm itself
  on the way out.

- **A `note` field on any check entry, and at the config root**, for commentary
  aimed at whoever reads `checkride.config.json` next. It is validated as a
  string and then dropped — no code path carries it onto an Adapter, so it
  cannot reach the status line or `summary.json`. `description` keeps its
  user-facing role; this repo's own config dogfoods the split.

- **The gate states its verdict in words**, not just an exit code: the wall
  clock and the failing slots, read back from `.check/summary.json` —
  `checkride red in 41.7s, 2 of 15 failed: lint, test`. Under Claude Code it
  rides in the hook body as `systemMessage`, which moves the block onto
  `decision: "block"`, since hook JSON is parsed only on exit 0. `checkride
  gate`'s own exit codes are unchanged: the generated script does the
  translation and falls back to exit-2 blocking when no body comes back, so an
  unrefreshed repo or an older checkride keeps gating either way. Cursor gets
  the same line atop its `followup_message` on red; a green Cursor gate stays
  silent, because its only stop-hook output field submits a new turn, and the
  gap is recorded in docs/cursor.md rather than papered over.

- **The Claude Code Stop entry carries `statusMessage` and `timeout: 900`.** The
  spinner now names the command rather than leaving a multi-minute pipeline
  indistinguishable from a hung model, and the timeout closes a live hole: the
  platform default is 600s, and a hook cancelled by it exits non-zero, which
  Claude Code reads as a broken hook and lets the turn end. Any repo whose
  pipeline crossed ten minutes had a gate that had quietly stopped gating.

### Fixed

- **`triage` no longer reports an unparseable summary as a run with no
  failures.** A repo whose gate is a homegrown script writing a checkride-shaped
  `.check/` — same file names, no `schema_version` — made the reader announce
  "checkride never ran, a compound script short-circuited" about a gate that had
  run all eight of its checks and failed three. An empty slot table now reads as
  "nothing was read", not "nothing failed": the short-circuit verdict is
  reserved for a genuinely absent summary, `covered:` renders `unknown` rather
  than a count nobody measured, a missing `schema_version` becomes its own
  `foreign` state, and a new `.check/ contents` section lists the directory when
  the summary is not an index.

- **The gate ignores a summary older than its own start time.** A check script
  shaped `tsc --build && checkride` leaves `summary.json` untouched when the
  build fails, and trusting it would report the previous run's failing slots as
  this run's.

### Contract

- **checkride owns the AGENTS.md stanza and only the stanza**, and the boundary
  is now enforced rather than documented (docs/contract.md §CLI, locked by
  `test/contract/flags.contract.test.ts`). The promise a consumer can build on:
  a stanza carrying local edits is never overwritten without `--force`, and the
  run that refuses writes nothing. Behavioural break for anyone scripting
  `agent-setup` over a repo with a hand-edited or pre-0.10.1 stanza — that
  invocation exited 0 and now exits 2 until it is re-run with `--force`.

## [0.10.0] - 2026-07-31

### Added

- **Cursor support — hooks and skills.** `init` and `agent-setup` now write the
  same three hooks (`gate`, `dirty`, `protect`) into `.cursor/hooks.json` as
  they do into `.claude/settings.json`, and write the bundled `check` and `qa`
  skills into `.cursor/skills/` as `checkride-check` and `checkride-qa` —
  Cursor has no plugin system to install them from. Which harnesses get wired
  is detected (Claude Code always, Cursor when `.cursor/` exists) and
  overridable with `--harness <a,b>`.

  The gate had to learn a second protocol to get there. Claude Code blocks a
  turn on **exit 2** and reads stderr; Cursor treats any non-zero stop hook as a
  *broken* hook and lets the turn end, so its verdict rides in a
  `{"followup_message": …}` body on stdout instead. Same decision, two wire
  formats.

  Cursor's defaults would have made that gate advisory, so the entry overrides
  three of them: `timeout` (a pipeline is minutes), `loop_limit: null` (the
  default of 5 stops the gate replying after five turns, where Claude Code
  re-blocks indefinitely) and `failClosed: true` (Cursor is fail-open, so a
  crashed or timed-out gate would end the turn silently). The `dirty` and
  `protect` guards keep the fail-open default, deliberately.

- **[Cursor](docs/cursor.md).** A page for the parts that are not symmetric with
  Claude Code — the reply-don't-block stop protocol, the three overridden
  defaults, the third-party-configs setting, and an explicit list of the
  assumptions Cursor's own docs leave open (chiefly: the `tool_input` path key
  `protect` matches on is a guess, and a wrong guess fails open silently).

- **`checkride gate`, `checkride triage`, `checkride qa`.** The gate's body —
  the edit-marker check, the `check` run, the digest-or-summary choice — moved
  out of the generated shell script into a real command, so it is testable and
  every harness's hook script is now a thin adapter over it. `triage` and `qa`
  promote the two bundled plugin readers to first-class commands, so a skill no
  longer needs `${CLAUDE_PLUGIN_ROOT}` (or a hardcoded `node_modules/` path) to
  find them.

### Fixed

- **The gate no longer fails open when checkride cannot run.** An uninstalled
  or unresolvable checkride made the hook exit 1, which Claude Code reads as
  "hook failed, carry on" — leaving a repo whose gate had silently stopped
  gating. Any exit outside the gate's own 0/2 now blocks, naming the cause.
  (`protect` still fails open, deliberately: a broken protect hook must not
  become a repo where nothing can be written.)
- **A repo wired for both harnesses no longer runs two gates per turn.** Cursor
  loads `.claude/settings.json` hooks when third-party configs are enabled, maps
  `Stop` onto `stop`, and runs *every* matching source — so the default wiring
  (Claude Code is always selected) fired two full pipelines concurrently into one
  `.check/`, racing on the artifacts the orchestrator clears per slot and on the
  edit marker. `checkride gate --harness claude` now stands down when Cursor is
  running it and a native Cursor gate is registered. Narrow on purpose: a stale
  `CURSOR_PROJECT_DIR` costs a duplicate run, never the gate.
- **A gate that cannot enter the repo now reports it.** The `cd` guard was a bare
  `exit 2`, which said nothing under Claude Code and — because Cursor reads any
  non-zero stop hook as a broken one — ended the turn silently under Cursor. It
  now emits the same "could not run" verdict as every other way the gate can fail
  to start, in each harness's protocol.
- **`protect` no longer misses paths under a symlinked repo root.** It compared
  the harness's spelling of a path against the environment's, which on macOS
  routinely differ (`/var/…` vs `/private/var/…`), making every in-repo path
  look external — so an edit to `checkride.baseline.json` was allowed through.
  Both sides are now resolved before comparison.

### Contract

- The command set gains `gate`, `triage` and `qa`; `init`/`agent-setup` gain
  `--harness <a,b>`. All additive. `gate` is documented as the one command
  outside the 0/1/2 exit split, because it answers a harness's hook protocol
  rather than checkride's own — see `docs/contract.md` §CLI. Its one documented
  no-op is promised there too: `--harness claude` stands down for a registered
  native Cursor gate.

## [0.9.6] - 2026-07-30

### Fixed

- **A slot refused for a missing tool was reported as a harness problem.** The
  refusal carried `exit_code: -1`, which is reserved for a spawn failure or
  timeout — so `triage` matched it and printed "it failed to spawn or timed out.
  That is a harness problem, not a finding," telling the reader to discount the
  one failure the pre-flight exists to make them act on, remediation and all. It
  now exits **1**, a finding like any other. `-1` keeps meaning the harness
  broke, and a triage test now pins the two apart.
- **A tool installed above the repo root satisfied the pre-flight.** The upward
  search for `node_modules/.bin/<tool>` stopped only at the filesystem root, so
  a stray install in a home or projects directory counted — the same
  machine-state dependence the local resolution was added to remove, reached by
  a different route: the slot passed for whoever had that directory above their
  clone and failed on the clean checkout. The search now stops at the repo root,
  marked by a `.git` or a lockfile, and searches that root before stopping.
- **A timed-out `yarn bin` probe reported the tool as missing.** Under Yarn PnP
  `doctor` folded every probe failure into "not a dependency", so a slow package
  manager produced a confident `missing` and told you to install a tool that was
  already there. A timeout is now `unknown`, with a hint naming it — the
  treatment the `--version` probe alongside it already had.
- **`doctor` reported a healthy Yarn PnP project as broken.** Both of its
  install questions were path tests against a `node_modules/` tree, which a PnP
  project does not have: `install` asserted the directory and so reported
  `lockfile only`, and each slot's tool was looked for at
  `node_modules/.bin/<tool>` and so reported missing — on a repo where every
  tool was installed and every check ran green. The two commands therefore
  contradicted each other, `doctor` calling the environment broken while the
  gate passed. `install` is now satisfied by `.pnp.cjs` plus the lockfile, and a
  tool is resolved with `yarn bin <tool>`, whose exit code carries the answer.
  A tool that genuinely does not resolve still reports missing — the looser
  question must not become a softer one, or this would trade a false red for a
  false green, which is the worse of the two. Detection is gated on yarn so a
  `.pnp.cjs` left by a migration off Yarn cannot reroute an npm or pnpm repo.

## [0.9.5] - 2026-07-30

### Contract

- **A slot's tool is now resolved in the local tree before the check spawns,
  under `npx` and `bunx`.** 0.9.3 stopped those launchers *fetching* a missing
  tool, but `--no-install` bounds the download and not the per-user cache, so
  both still run a copy left behind by some earlier unrelated invocation. The
  gate's verdict therefore depended on machine state nobody declared: a repo
  whose `docs` slot was detected from `.markdownlint-cli2.jsonc` but never
  installed `markdownlint-cli2` passed for every developer holding a cached copy
  and failed on the clean checkout — which is the CI runner, the most expensive
  place to find out. The tool is now looked up at `node_modules/.bin/<tool>`,
  searched from the check's directory upward so a workspace tool hoisted to the
  repo root still counts, and a slot whose tool is absent fails there with a
  message naming the slot, the path searched, and the PM's own install command
  instead of the launcher's `npx canceled due to missing packages`. **Behavior
  change:** a slot passing only because of a cached tool now fails until that
  tool is a declared dependency — the same trade 0.9.3 made, applied to the
  fallback it left open, and it fails on the developer's machine rather than
  only in CI. Scoped to the two launchers that keep such a cache: `pnpm exec`
  and `yarn` resolve from the project tree already and are not pre-flighted,
  which also leaves Yarn PnP — where no `node_modules/.bin` exists to find —
  working as before. See `docs/contract.md` §Vacuous green and `docs/tools.md`
  §Package managers.

### Fixed

- **`doctor` told npm, yarn and bun repos to run `pnpm install`.** The
  remediation hint on a missing-tool row was a hardcoded string, so the one
  actionable line on a red row named a package manager the repo does not use —
  while `checkInstall` two functions above it had been PM-aware all along. It
  now names the detected manager and the exact dev-dependency install.
- **`doctor` reported a hoisted workspace tool as missing.** The probe tested
  `<cwd>/node_modules/.bin/<tool>` and nothing above it, but pnpm and npm both
  hoist a shared tool's bin to the workspace root — so a correctly installed
  monorepo showed a false `missing` for every tool from any package
  subdirectory, on exactly the repos the workspace presets generate. It now
  walks upward like the package managers do, sharing one resolver with the run
  path so the two cannot disagree about where a tool lives.

## [0.9.4] - 2026-07-30

### Fixed

- **Member-scoped fallow findings now key on `<container>.<leaf>` instead of a
  line and column.** fallow reports an unused class/enum/store member as
  `parent_name` + `member_name`, a component binding as `component_name` +
  `prop_name`/`input_name`/`output_name`/`emit_name`/`event_name`, and a catalog
  entry as `catalog_name` + `entry_name` — none of which the extractor
  recognized, so every such finding fell through to the `<path>:<line>:<col>`
  fallback. That key moves whenever code above it does, so editing anything
  earlier in a file re-keyed its grandfathered members and re-surfaced them as
  new findings. They are now line-free
  (`dead-code:unused_class_members:src/a.ts:Svc.unusedOne`) and survive the edit,
  as every other category already did. The same pass gave the report's remaining
  `*_name` categories a stable identity too, so they key on a symbol rather than
  a position as well. **This changes the `dead` slot's fingerprints — re-run
  `checkride baseline` to re-capture, or those findings will report as new
  once.**
- **Report arrays that fallow does not count are no longer fingerprinted.**
  `workspace_diagnostics` carries a `path`, and the opt-in `thin_wrappers` and
  `duplicate_prop_shapes` rules a `file`, so all three produced keys while
  fallow's issue registry marks them `counts_in_total: false`. The extra keys
  pushed the key count past the issue count, where the un-keyable-findings guard
  clamped the difference to zero — so a spurious key could offset a finding that
  genuinely had no stable identity, and the baseline masked a slot green that it
  had never grandfathered. The guard now counts un-keyable findings directly
  rather than inferring them from the totals, which closes that offset even if a
  future fallow adds an uncounted array this version does not know to skip.

## [0.9.3] - 2026-07-29

### Contract

- **An empty slot selection is now a usage error.** `--only`, `--skip` or
  `--include` given a value that names nothing after trimming (`--only ,`,
  `--only ''`, `--only '  '`) exits **2**, naming the flag. It previously
  parsed to an empty list, which is truthy, so `--only ,` filtered every check
  out and exited **0** having verified nothing — the same vacuous green that
  `--only lints` was fixed for in 0.5.0, reached by a different route. The two
  empty spellings also disagreed: `--only ''` ran the whole pipeline. The rule
  now holds for a programmatic caller too — `runChecks({ only: [] })` throws
  rather than selecting nothing. See `docs/contract.md` §CLI and §Exit codes.
- **`summary.json`'s published schema described `total_duration_ms` as a sum.**
  It is, and has been since concurrency landed, the **wall-clock** span of the
  run; the two diverge whenever checks overlap. No behavior changed — the
  description in `schema/checkride.summary.schema.json` was simply wrong, and a
  consumer implementing against it would derive the wrong run-start
  (`timestamp - total_duration_ms`) and read stale artifacts as fresh. The
  semantics are now pinned by a test, not just prose. See `docs/contract.md`
  §`.check/summary.json`.

### Fixed

- **Tools are no longer installed from the registry mid-run under npm or bun.**
  The exec translation emitted a bare `npx <tool>` / `bunx <tool>`, and both
  launchers fetch a missing package and run it rather than failing — checks are
  spawned without a TTY, which is precisely the non-interactive case where
  neither stops to prompt. A repo missing a tool could therefore have its gate
  silently execute an unpinned `latest`. Both now carry `--no-install`, which
  bounds the download but not the launcher's global cache — the guarantee is
  "nothing new is fetched mid-run". **Behavior change:** a tool that would have
  to be downloaded now fails its slot. `pnpm exec` and `yarn` have no such cache
  path and are unchanged.
- **The triage reader's gate timeout could not reap what it started.** It
  spawned without `detached` and sent a bare `SIGTERM` with no escalation, so
  the signal reached the package-manager wrapper and left the checks themselves
  running — which also meant `close` could wait on their inherited pipes
  forever, hanging the reader the timeout existed to protect. It now leads its
  own process group and escalates to `SIGKILL`, the same discipline the
  orchestrator already applied; both share the new `killGroup` helper.
- **`.check/` artifacts are now flushed before the rename that publishes them.**
  The atomic write promised each file was "either the previous complete version
  or the new complete version", but without an `fsync` a crash could leave the
  renamed inode holding nothing — the torn read it exists to prevent, relocated.
- **A committed baseline whose `slots` is an array is rejected instead of being
  keyed by index.** Two of the four copies of the `isRecord` guard accepted
  arrays (`typeof [] === 'object'`); the baseline read was one of them, so such
  a file loaded cleanly and masked nothing. All four now share one definition.
- **A baseline from a newer schema version is dropped rather than half-read.**
  `schema_version` was recorded and never checked. Dropping it fails closed: the
  run reports the diagnostics that are really there, where guessing risks
  masking findings the author never grandfathered.
- **AGENTS.md described a tree the repo does not have.** It named four folder
  modules where there are seven (`artifacts/`, `qa/` and `triage/` were
  missing), and stated a test-placement rule — colocate beside the source file —
  that no test in the repo has ever followed. Both are corrected, and both are
  now checked against the tree.
- **Report columns no longer break on long check names.** Fixed widths were
  sized for catalogue slots, so a config custom check (`typecheck-tests`, or
  `custom:typecheck-tests` in the adapter column) shunted every later column
  right on its own row. `doctor` and the run status lines now size each column
  to the rows it holds.

### Internal

- **This repo's own gate now runs the `security` slot.** `pnpm audit` takes well
  under a second and reports zero advisories at every level, and a package that
  publishes to npm with provenance should be auditing its own dependency tree as
  part of "done" rather than out of band. Note the trade-off: the gate now needs
  the registry to be reachable, and a failure to *verify* is a failure, not a
  pass — so a network outage turns the run red rather than quietly skipping the
  check.
- **The stryker break threshold moves 55 → 68.** The measured score is 73.2%
  (up from 71.7%), so the old gate sat 18 points below reality and could not
  have failed on anything short of deleting a suite. It now sits ~5 points
  under — enough headroom that a mutant timing out on a loaded machine does not
  turn the run red, which is the only reason not to set it tighter. The two
  bundled-plugin bins are excluded from the mutate set: they are three lines
  each, do their work at module top level, and are unreachable from the unit
  runner stryker drives, so they reported a permanent 0% no test could move.
  They are covered as processes by `test/e2e/plugin-readers.e2e.test.ts`.
- Tests for the last uncovered code in the package. The two bundled-plugin
  entry points (`dist/triage/cli.js`, `dist/qa/cli.js`) are exercised as
  processes, which is the only way to reach a bin that works at module top
  level; `checkride fix` gained CLI-dispatch coverage it never had; and the
  three `qa/` extractors gained tests for their truncation caps and
  malformed-input fallbacks — the bounded-reader behavior those modules exist
  for. Branch coverage 84.3% → 85.5%.
- New guards for the claims that drifted: `test/conventions.test.ts` checks
  AGENTS.md's folder-module list and test placement against the tree, and the
  summary contract suite now pins `total_duration_ms` behaviorally — wall-clock
  under concurrency, equal to the summed durations when sequential. Both fail
  when reverted, which is the point.
- `test/e2e/defaults.e2e.test.ts` resolves a fixture repo that has the tool
  configs but **no `checkride.config.json`**, so the shipped catalogue and the
  detection path are exercised. This repo's own config names all twenty slots,
  which is deliberate but meant daily runs never walked a consumer's path.
- First tests for `src/triage/env.ts`, previously the only module in the package
  with no coverage at all.
- Two new single-file modules: `src/proc.ts` (process-group kill and escalation,
  shared by both spawners) and `src/json.ts` (the one `isRecord`).
- Long-form rationale moved out of source comments and into the docs that own
  it: the pnpm stdout-narration investigation to `docs/tools.md` §Launcher
  quirks, and the freshness-window derivation to `docs/plugin.md`. The comments
  keep the "why" and point at the rest.

## [0.9.2] - 2026-07-28

### Changed

- **`checkride init` now writes a newer toolchain into generated projects.**
  The pinned versions a new project receives move to oxlint 1.74.0 (with
  oxlint-tsgolint 0.25.0), fallow 3.9.1, ast-grep 0.45.0, vitest 4.1.10,
  markdownlint-cli2 0.23.1, cspell 10.0.1, prettier 3.9.6, biome 2.5.6, jest
  30.4.2, publint 0.3.22, attw 0.18.5, and `@types/node` 22.20.1. A freshly
  generated project still installs and passes green out of the box. TypeScript
  stays at 6.0.3, and the eslint and knip pins stay on their current majors —
  all three are deliberate holds, now marked as such in the adapter registry.
- **The documented fallow pin is 3.9.1.** The supported floor is unchanged:
  fallow ≥ 3.5, JSON `schema_version` 7. Every release from 3.5.0 through 3.9.1
  emits schema 7 with identical report layouts, so an existing baseline keeps
  masking and no consumer has to move.

### Fixed

- **The bundled `check` skill quoted a markdownlint summary line that no longer
  exists.** Its guidance on reading a failing `docs` slot cited
  `Summary: 1 error(s)`; markdownlint-cli2 0.23 emits `Summary: 1 issue in 1
  file`. The surrounding advice was still right — that tool puts the count on
  stdout and the `file:line:rule` you actually need on stderr — but the quoted
  string sent agents looking for text no run produces.

### Internal

- Development dependencies upgraded across the board, in separate verified
  steps: fallow's report schema and layouts confirmed unchanged, ast-grep's
  rules confirmed to still fire (repo *and* shipped template copies), and
  oxlint's diagnostic text confirmed byte-identical for the baseline fixtures
  it fingerprints.
- Nine new oxlint errors from the 1.61 → 1.74 jump were fixed at the root
  rather than suppressed: two genuinely unnecessary type assertions, and seven
  test helpers hoisted out of the scopes they never captured.
- `pnpm audit` is clean again. The `brace-expansion` override had gone stale as
  its advisory widened, `fast-uri`, `postcss`, and a js-yaml 5.x entry were
  added, and the `markdown-it` and js-yaml 4.x overrides were retired as
  redundant — each verified by removal and re-audit, not by inspection.
- Every GitHub Actions ref is now SHA-pinned with a version comment. `ci.yml`
  alone had floated on mutable major tags, which made the workflow gating every
  merge the one an upstream tag move could reach. CI's pnpm moves to 11.17.0,
  verified to accept the committed lockfile unmodified.

## [0.9.1] - 2026-07-28

### Fixed

- **The `links` check no longer flags example links inside code blocks.** A
  `[text](target)` shown inside a fenced block or inline backticks was resolved
  against disk like any real link, so documentation that demonstrates Markdown
  syntax could only pass by enumerating every example target in
  `checks.links.allowlist`. Fence state is now tracked across the file —
  honoring CommonMark on marker length, tilde fences, and info strings — and
  inline code spans are masked before parsing. Two limits are deliberate and
  tested: 4-space indented blocks are still checked, since indentation is
  ambiguous with list continuation, and code spans straddling a newline stay
  unmatched. The check only became less strict, so a repo passing on 0.9.0
  still passes.

## [0.9.0] - 2026-07-28

### Added

- **A PreToolUse deny hook guards checkride's accounting files.** "Never add
  to the baseline to make a check pass" was README advice that an agent
  editing the file has every local incentive to ignore; it is now
  enforcement. Edits (Edit/Write/NotebookEdit) to `checkride.baseline.json`
  and `.check/**` are blocked with a message explaining the ratchet; reads
  are never denied — the stanza's own triage procedure and both plugin
  skills read `.check/` artifacts. Both paths are unambiguous, so the deny
  is exact; module-boundary rules deliberately stay in ast-grep, where they
  are enforced over parsed code rather than approximated by paths.
- **The gate now skips turns that edited nothing.** A new PostToolUse hook
  (`dirty`) touches `.check/.dirty` on every Edit/Write/NotebookEdit; the gate
  script exits 0 immediately when the marker is absent and clears it after a
  green run. Stop fires at the end of *every* turn, including
  pure-conversation ones — on a real repo that was a multi-second pipeline
  tax (plus formatter writes) for a turn that changed nothing, the single
  best reason to disable the gate. File writes made through Bash don't set
  the marker (a known, accepted gap — matching Bash would fire on every
  command); the next tool-edited turn re-covers it. A `--hook gate`
  selection without `dirty` writes an unconditional script, so the guard can
  never disarm a gate that has no marker source.
- **The generated gate runs `--strict --digest`.** The Stop hook is a gate,
  and the contract says anything that gates should pass `--strict` — now
  checkride's own generated hook does. `--digest` writes the token-bounded
  `.check/digest.md` on red, and the guidance message points there when it
  exists (summary.json otherwise) and names `/checkride:check` for full
  triage. npm repos get the `--` passthrough form; pnpm/yarn/bun forward
  flags directly.

### Changed

- **The Stop-hook gate moved into a checkride-owned script,
  `.claude/hooks/checkride-gate.sh`.** The settings.json entry is now a stable
  one-liner invoking it (`sh "${CLAUDE_PROJECT_DIR:-.}/…"`), so refreshing is
  genuinely lossless: checkride overwrites its script freely, and consumer
  customization has a natural home (a sibling script, or the environment)
  instead of an inline command the next `agent-setup` would clobber. Repos
  carrying the old inline form are migrated in place on the next
  `agent-setup`/`init` — detected by the existing sentinel and replaced, never
  duplicated. `init`/`agent-setup` grow `--hook <a,b>` to select which hooks
  to write (default: all); `--no-hook` remains the write-none escape.

### Fixed

- **The `security` slot now gates at `--audit-level`, not at any advisory.**
  pnpm's JSON mode exits 1 on *any* advisory regardless of `--audit-level`
  (only table mode lets the level gate the exit code — reproduced with a
  single-moderate lockfile: `--json` exits 1, table exits 0), so the slot
  judged by exit code effectively gated at zero advisories of any severity
  rather than the declared `high`. `security` is now a built-in evaluator: it
  runs the audit with `--json`, parses `metadata.vulnerabilities`, and fails
  only on advisories at or above the threshold parsed from the adapter's own
  `--audit-level` arg — so a consumer override keeps meaning what it says,
  and "audit could not run" (registry unreachable, malformed output) stays a
  failure rather than a silent pass. Consumers who dropped `--json` to work
  around this can return to the default args and get the
  `.check/security.json` artifact back (`--json` is appended if an override
  omits it).
- **`pack` no longer fails hard under pnpm older than 10.26.** pnpm only
  learned `pack --dry-run` in 10.26.0; every earlier pnpm — including 10.18.x
  lines consumers actually pin — rejects the flag with
  `Unknown option: 'dry-run'`, and the slot failed on a manager checkride
  has promised since 0.5.0 (reported by a real consumer on 10.18.1). On that
  rejection checkride now falls back to a real pack into a temp destination
  outside the repo (`pnpm pack --json --pack-destination <tmp>` — same
  npm-shaped `files[].path` JSON, verified back to 10.18.1), with lifecycle
  scripts suppressed the same way, and deletes the tarball afterward whether
  the check passes or not. Capability fallback, not version sniffing, so it
  keeps working wherever the flag is missing.
- **The default concurrency no longer collapses to 1 on a 2-core CI runner.**
  `defaultConcurrency` reserved a core to keep the machine responsive — sound
  on a laptop, inapplicable on a hosted runner with no human at it. A
  standard GitHub-hosted runner reports 2 CPUs, so the pool was 1 and a
  wave-scheduled config executed fully sequentially (measured on a real
  consumer: 27.4s wall against 27.4s of summed check time — 1.00x), on
  exactly the machine class the docs say to gate on. With `CI` set (every
  provider sets it) no core is reserved, so that runner now gets a pool of 2.
  The cap of 4, the `--concurrency` override, and `--bail`'s sequential
  behavior are unchanged. How much a 2-wide pool on 2 cores buys depends on
  the mix: checks dominated by process startup and file discovery overlap
  well; two CPU-bound tools may be closer to a wash. It is never slower than
  the serialized pool it replaces, and `order` waves now schedule as
  documented. docs/ci.md explains the runner-size effect and how to read
  `total_duration_ms` against the per-check sum.
- **The AGENTS.md stanza reports the configured gate, not the detected one.**
  `init` and `agent-setup` derived the stanza's "Active checks in this repo"
  line from the adoption inventory, which has detection semantics and never
  reads `checkride.config.json` — so opt-in slots a config entry opts in
  (`format`, `build`, …) and non-catalogue custom checks were silently missing
  from the agent-facing contract while the gate ran them. The stanza now
  derives from the same selection a default run makes (the pattern `doctor`
  already used), so what it names and what `pnpm check` runs agree.

### Internal

- The design record for this release is
  [docs/spec-agent-setup-upgrade.md](./docs/spec-agent-setup-upgrade.md): two
  consumers' reports validated against source, with the measured pnpm version
  boundaries. docs/getting-started.md's hard-gate section was rewritten for
  the three-hook suite.

## [0.8.1] - 2026-07-28

### Fixed

- **A package-manager banner on stdout no longer fails the JSON-reading slots.**
  pnpm verifies dependencies before `exec`/`run` and narrates it on **stdout**
  (`Already up to date`, `Done in Xms using pnpm vN`) whenever no outer pnpm
  process has already done so. That preamble landed ahead of the tool's own
  JSON, so `checkride` invoked directly — `node dist/cli.js`, which is what the
  bundled triage reader and any non-pnpm-wrapped call does — failed `dead`,
  `dupes` and `health` with "fallow did not emit valid JSON" while the tools
  themselves exited 0, and silently cost `lint`, `struct` and `attw` their JSON
  artifacts. The same gate under `pnpm run check` passed, which is what made it
  hard to see. Fixed at both ends: checkride now passes
  `--config.verify-deps-before-run=false` ahead of `exec`/`run` under pnpm (the
  only form that works — `--silent` does not suppress it, and after `exec` pnpm
  reads it as the tool's argument), and every stdout-JSON parse tolerates up to
  ten leading non-JSON lines, because a consumer's launcher is not checkride's
  to pin. The `<slot>.json` artifact is written from the first JSON character
  on, so it parses on its own; nothing inside the tool's output is altered.
- **`summary.json`'s `output_file` no longer names files that were never
  written.** It was copied from the adapter's declaration, so any run where a
  JSON-declaring tool emitted something else — a warning first, a crash, or the
  banner above — left the summary pointing at a `<slot>.json` that did not
  exist while the real bytes sat in `<slot>.stdout.txt` beside it. It is now
  what the run actually wrote, and `null` when that is nothing (including for a
  skipped check, which writes nothing at all). This is the field's documented
  meaning; see [docs/contract.md](./docs/contract.md).

## [0.8.0] - 2026-07-28

### Added

- **A bundled Claude Code plugin, shipped from the package root.** The published
  package now carries `.claude-plugin/plugin.json` and a `skills/` directory, so
  `checkride` installs as a plugin from the same npm tarball you already depend
  on (`/plugin marketplace add robmclarty/agent-tools`, then
  `/plugin install checkride@robmclarty`). It is bundled rather than published
  separately so the readers version in lockstep with the `.check/` contract they
  parse; a test asserts the manifest's version equals `package.json`'s. Nothing
  about the CLI, the exit codes or the `.check/` contract changes, installed or
  not. See [docs/plugin.md](./docs/plugin.md).
- **`/checkride:check` — triage a red gate.** Runs the repo's own `check` script
  (the definition of done, which may carry deliberate `--only`/`--skip`), branches
  on the promised 0/1/2 exit split, and names one root cause plus what it is
  deliberately not reading. It covers the contract corners a hand-read of
  `summary.json` gets wrong — exit 2 versus exit 1, vacuous green, a narrow run's
  green, `baselined` counts, `skipped` slots, `exit_code: -1`, an unexpected
  `schema_version`, stale artifacts, and a red gate whose compound `check` script
  died before checkride ran — then opens exactly one raw file. Artifacts are
  measured, never opened: a green 17-slot run renders in about 2 kB.
- **`/checkride:qa` — read the quality signal.** Folds `mutation.json`,
  `dead.json`, `dupes.json` and `health.json` into a report under 8 kB (2.2 MB of
  mutation data becomes a ranked page), runs nothing at all, and opens with a
  present / stale / not-opted-in ledger naming the command or config entry that
  would produce each missing artifact — three of the four come from opt-in slots,
  so partial data is the normal case.
- **Two dependency-free readers behind those skills**, shipped prebuilt in
  `dist/` so a plugin install needs no build step, and runnable without Claude
  Code: `node node_modules/checkride/dist/triage/cli.js` and
  `node node_modules/checkride/dist/qa/cli.js`, each taking an optional repo
  path. Both use `node:` builtins only. Every artifact read is bounded, dated
  against the run that claims it (an artifact older than the run's start is
  labelled stale with its age, never silently dropped), and resolved by the
  documented `output_file` → `<slot>.json` → `<slot>.stdout.txt`/`.stderr.txt`
  convention, which matters because `output_file` is null for 8 of this repo's
  17 slots — `test` among them.
- **`examples/` — eight runnable projects, each demonstrating one thing.** They
  are standalone packages rather than workspace members, so you `cd` in, install,
  and run one without the rest of the repo: `agent-loop` (what an agent reads
  when the gate is red), `existing-repo-baseline` (adopting checkride on a repo
  that already has findings), `custom-checks` (the escape hatch — a bespoke
  formatter ahead of the built-ins, `detect`-gated checks that stand down),
  `shared-preset` (org-wide policy as one versioned package), `polyglot` (a
  Python repo where the TypeScript built-ins stand down and ast-grep enforces
  boundaries in Python), and `module-boundaries` / `dal-boundaries` /
  `dal-boundaries-declarative` for boundary enforcement — the last expressing a
  data-access policy with fallow zones and ast-grep rules alone, no custom script.
  Each declares the exit code it expects and `test/e2e/examples.e2e.test.ts`
  asserts it on every push, so an example that stops behaving as its README
  claims fails CI.

### Changed

- **The AGENTS.md stanza written by `checkride init` and `checkride agent-setup`
  names `/checkride:check`.** Exactly one added line; the prose procedure is
  unchanged and still works standalone in a repo that never installs the plugin.

### Internal

- `/version` now folds an existing `## [Unreleased]` changelog section into the
  new release heading instead of inserting above it.

## [0.7.0] - 2026-07-22

### Changed

- **checkride is now licensed [Apache-2.0](./LICENSE), previously MIT.** No code
  or API changed; the terms you receive it under did. Apache-2.0 adds an express
  patent grant and, via section 5, makes contributions inbound under the same
  license without a CLA — the reason for the switch, ahead of accepting outside
  contributions. Consumers redistributing checkride should note the section 4
  conditions (include the license, mark modified files); there is deliberately
  no `NOTICE` file, so nothing to propagate. `checkride init --license` still
  defaults to `MIT` for scaffolded projects — that remains the user's choice and
  is unaffected.

### Internal

- `CONTRIBUTING.md` gains a licensing section: how section 5 works, why an
  employer may own contributions written on their time, and DCO sign-off via
  `git commit -s`.

## [0.6.0] - 2026-07-21

### Added

- **`optIn` override to configure a slot without opting it into the default
  run.** A slot entry (both the `{ use }` and custom `{ command }` forms) now
  takes `optIn?: boolean`: `true` configures the slot but keeps it reachable
  only via `--all`/`--include` (so giving `attw` a profile no longer drags
  `attw`/`build`/`pack`/`smoke` into a plain `checkride` run), and `false`
  forces a slot into the default run. Resolution-side only, so selection, the
  vacuous-green warning, and `doctor` all adjust automatically.
- **Config-driven `exclude` and `allowlist` for the built-in `links` check.**
  `exclude` adds directory names to skip on top of the built-in set, and
  `allowlist` takes regex sources whose matching link targets count as valid
  (for generated or illustrative markdown that never resolves on disk).
  Patterns are compiled and validated at config load, so a bad one is a
  friendly exit-2 error rather than a mid-run crash. Both are declared in the
  JSON schema.
- **`profile` shortcut for the `attw` slot.** A `profile` string on the config
  entry appends `--profile <name>` to attw's invocation instead of re-typing
  the full args array (a no-op on other slots; a non-string is a friendly
  config error).

### Changed

- **`publint` and `attw` stand down when their tool isn't installed.** Both
  were always-available and hard-failed an `--all` run with "Command not found"
  on a repo that never installed them; they now gate on their package
  (`publint`, `@arethetypeswrong/cli`) and skip cleanly when absent, matching
  checkride's skip-not-fail principle for opt-in slots. Naming one explicitly
  in config still forces it to run.

### Fixed

- **A single duplicate fingerprint no longer disables baselining for a whole
  fallow slot.** The baseline gate guarded against un-fingerprintable findings by
  comparing the deduplicated key count to the raw issue count, but that
  comparison could not tell a finding that produced *no* key apart from two
  findings that produced the *same* key. One key collision (two `<arrow>`
  functions in a file, or two symbol-less `unused_class_members`) made the slot
  look untracked, so `checkride baseline` followed by `checkride` stayed red
  forever. The gate now tracks an explicit un-keyed count instead, so a collision
  merely coarsens the baseline (grandfathering one finding grandfathers its twin)
  rather than disabling it, while a genuinely un-keyable finding still holds the
  slot red.
- **Colliding fallow fingerprints are now disambiguated.** Anonymous health
  functions (`<arrow>`, `<anonymous>`) and symbol-less dead-code findings
  (`unused_class_members`) append their line and column, so a real sibling
  finding can no longer be masked by a baseline captured for a different one.
  Named functions and symbol-bearing findings keep their line-free keys.

  This changes the fingerprint strings for the `dead` and `health` slots, which
  **invalidates existing `checkride.baseline.json` entries for those slots**.
  Re-run `checkride baseline` to recapture them.

### Internal

- **Cleared all `pnpm audit` advisories** via `pnpm-workspace.yaml` overrides:
  `brace-expansion` (GHSA-3jxr-9vmj-r5cp) and `js-yaml` (GHSA-52cp-r559-cp3m)
  were high, `qs` (GHSA-q8mj-m7cp-5q26) and `markdown-it` (GHSA-6v5v-wf23-fmfq)
  moderate. Each is a transitive **dev** dependency (of stryker and
  markdownlint-cli2), so none reached the published package; each override is
  scoped to its advisory's vulnerable range and capped to the compatible major.
- Docs: added a deep-modules guide and a fleet-presets guide for org-wide
  rollout, reframed swappable module boundaries as the default, dropped the
  "TypeScript-only" framing from the README, homepage, and npm package
  description, clarified the README for first-time readers, and pointed
  `package.json` `homepage` at the GitHub Pages site.

## [0.5.3] - 2026-07-19

### Internal

- **Docs: `docs/ordering-in-practice.md`** — a worked guide to `order`
  scheduling waves, now with a second example where waves encode a *dependency*
  (`build` produces `dist/`; the publish bundle — `publint`, `attw`, `pack`,
  `smoke`, `snippets-dist` — consumes it) rather than just a duration tier.
- Adopt explicit ordering waves in checkride's own `checkride.config.json`, so
  the gate config states its execution plan instead of leaning on adapter
  defaults and pool arithmetic.
- CI: bump `upload-pages-artifact` to v5 and drop the Node 20 pages runtime.
- Expand the `cspell` dictionary with words the docs introduced.

## [0.5.2] - 2026-07-19

### Internal

- Split the release workflow into a gated `publish.yaml` (npm publish with
  provenance, now paused behind a required-reviewer approval on the
  `npm-publish` GitHub Environment) and a separate `release.yaml` (GitHub
  Release from the CHANGELOG), matching the fascicle/plumbbob pattern so the
  npm publish credential and the release-authoring permission never share a
  job.

## [0.5.1] - 2026-07-19

### Added

- **A GitHub Pages marketing site** under `site/` — a homepage pitching the
  elevator case for checkride, a docs hub aggregating the existing
  `docs/*.md` guides into a concise sidebar reference, and a full
  CLI/config/programmatic API reference — plus the GitHub Actions workflow
  that deploys it.
- `docs/why.md` — the case for adopting checkride: what it's selling, the ROI
  against ad-hoc scripts and task runners, and straight answers to the
  objections that come up in an adoption conversation.

## [0.5.0] - 2026-07-19

### Contract

- **The `order` field is now a first-class, promised scheduling surface.** A
  config entry's `order` accepts a **number** — a wave, where distinct wave
  numbers run in ascending order with a barrier between them, checks sharing a
  number run concurrently, and decimals sequence steps within a wave (`1` before
  `1.1`) — or one of `first`, `last`, `middle`, `single`, `any`. It is honored
  on every object-form entry: a slot's `{ use, order }` and a custom check
  alike. `first`/`last` keep their exact historical meaning, pinned by a
  backward-compat contract test. See `docs/contract.md` §"Check ordering and
  concurrency".
- **Two deliberate default-placement changes**, both noted in `docs/contract.md`:
  a config-only custom check with **no** `order` now defaults to `any` (the main
  group) instead of the old implicit `last` — set `"order": "last"` to restore
  the previous placement — and a catalogue-filling custom entry's `order`, which
  earlier releases documented as ignored, is now **honored**. A sequential
  default run is unaffected in verdicts and summary order; the difference is
  visible only under concurrency or beside a numbered wave.
- **New `--concurrency <n>` flag.** Sets the size of the pool that runs a wave's
  checks concurrently (`1` = sequential; the default is a conservative cap
  derived from the CPU count). `--bail` overrides it: the run goes fully
  sequential and a one-line stderr note reports that `--concurrency` was ignored
  (the combination is safe, just slower — not a usage error). Additive to the
  flag contract and contract-tested.
- **`total_duration_ms` is now the run's wall-clock duration.** Under
  concurrency the summary's total is measured wall-to-wall rather than summed
  across checks; the two are identical for any sequential run (including
  `--bail`). The `checks` array stays in deterministic group order — the run's
  scheduling sequence, never completion order. `schema_version` is unchanged.

### Added

- **A publish-ready bundle of four opt-in slots** that take the definition of
  done past static publishing lint (`publint`, `attw`) and out to the shipped
  artifact. Each is a built-in or runs the consumer's own `build`/`tsc`, so
  enabling them adds **zero devDependencies**:
  - **`build`** (wave 10) runs the consumer's `build` script, so the artifact
    checks below inspect fresh output rather than a stale `dist/`. An opted-in
    `build` on a repo with no build script stands down as a skip, never a red
    check.
  - **`pack`** (wave 20) packs the tarball with a dry-run and fails if a required
    file (a resolved `exports`/`main`/`types`/`bin` target, or `README`) is
    missing or a forbidden one (`src/`, tests, `.ts` sources — the
    `dist/**/*.d.ts` declarations excepted) is shipped. npm/pnpm only; yarn/bun
    report **unavailable** until a per-manager adapter lands, like `security`.
  - **`smoke`** (wave 20) imports every `exports` entry of the built package
    through its own resolution map and asserts each declared value export is live
    at runtime — a liveness check, not a type check.
  - **`snippets`** (wave 20 / `any`) type-checks the fenced code blocks tagged
    `<!-- snippet: check -->` in `README.md` and `docs/*.md`. The default
    `snippets` adapter checks against source; a second `snippets-dist` adapter
    checks against the built `.d.ts`. A slot opted in with zero tagged fences is
    a hard error.

  All four are opt-in (`--all`, `--include`, or config), so a default run is
  byte-for-byte unchanged. They **order themselves**: `build` at wave 10 precedes
  `pack`/`smoke`/`snippets`/`publint`/`attw` at wave 20, so `checkride --all`
  builds before it inspects the artifact with no ordering config. `checkride
  init` on a library can scaffold the bundle.

### Changed

- **A dependency can now activate a slot, not just its config file.** Adapters
  whose tool runs correctly with zero config — `oxlint` (lint), `knip` (dead),
  `vitest` (test), `cspell` (spell), and `prettier` (the opt-in format slot) —
  now also activate when the package appears in `dependencies`/`devDependencies`,
  as a backup to the detect-file signal. A repo that installed one of these but
  never wrote its config file gains that check on upgrade; `doctor` names which
  signal matched. This widens the default run for those slots and is a
  deliberate, noted behavior change.
- **Checks now run concurrently within a wave by default.** The orchestrator
  schedules the wave sequence — `first`s, the numeric line ascending (equal
  values through a bounded pool, a barrier between distinct values), `single`s
  exclusively, then `last`s — instead of strictly one-at-a-time cheapest-first.
  `--bail` keeps the sequential fail-fast path. The catalogue ships ordered so
  existing default runs produce the same verdicts and the same summary order as
  before, only faster; `mutation` runs as a `single` (exclusive) because Stryker
  saturates every core and races the real test run's cache.
- **`mutation` now ships uncapped (`timeout: 0`) by default.** A real Stryker run
  legitimately outlives the 600s per-check cap; because `mutation` is opt-in and
  never part of the definition-of-done gate the cap protects, its adapter runs to
  completion instead of tripping a timeout under `checkride --all`. Every other
  slot keeps the safe-by-default cap; override per check or globally with
  `timeout`.

## [0.4.3] - 2026-07-18

### Internal

- Refactored for maintainability: decomposed high-complexity functions across
  the orchestrator, `init`, `doctor`, `config`, and the baseline code into small
  single-purpose helpers, extracted shared option/stanza helpers, and broke
  internal import cycles. No change to runtime behavior or the public API.
- Zeroed the project's grandfathered debt: cleared the `lint`, `dead`, `dupes`,
  and `health` baselines and removed checkride's own `checkride.baseline.json`,
  so the repo passes a full `pnpm check` with no suppressions.
- The repo's own default `pnpm check` now also runs the `dupes` and `health`
  slots. Mutation stays opt-in (`pnpm mutation`): a cold full pass has no warm
  incremental cache in CI and would time out the gate.

## [0.4.2] - 2026-07-18

### Fixed

- **The `dead` (fallow) slot now actually gates.** checkride ran fallow in JSON
  mode, which exits `0` even with findings, so the slot reported ✔ while fallow
  had real issues. checkride now reads fallow's JSON report and derives the
  verdict from the issue count instead of the (unreliable) exit code — so the
  slot fails `pnpm check` on new findings and passes only when clean or fully
  baselined. An **unrecognized fallow report fails loudly** (explicit
  "unsupported schema_version" / "unrecognized kind") rather than passing
  silently.
- **fallow ≥ 3.5 support.** The dead-code parser reads fallow's current
  `schema_version` 7 JSON (2.x emitted schema 4 with an incompatible layout).
  The pinned devDependency moves from `fallow@2.48.0` to `fallow@3.5.0`.

### Added

- **`checkride baseline` now grandfathers fallow findings.** A fingerprint
  extractor keys each fallow finding by kind + file + symbol, so fallow slots
  participate in `checkride.baseline.json` like `lint`/`struct`/`spell` (and
  ratchet the same way). Repos that prefer fallow's native `--save-baseline`
  suppression can still use it — see `docs/tools.md`.
- **New opt-in `dupes` and `health` slots.** fallow's duplication and
  complexity analyses are now first-class checks (`--include dupes,health` or
  `"dupes": "fallow"` in config), each with gating and baselines. They stay
  opt-in so adopting checkride never fails a repo on duplication/complexity it
  never signed up for.

## [0.4.1] - 2026-07-11

### Internal

- Docs refresh: updated the reported mutation score to 69% and bumped the README `$schema` example to v0.4.0.

## [0.4.0] - 2026-07-11

### Contract

- **An unknown slot name is now a usage error.** An unrecognized slot in
  `--only`, `--skip`, or `--include` (e.g. `checkride --only lints`) exits **2**,
  naming the bad slot and the valid set (catalogue slots plus config
  custom-check names). It previously matched nothing and exited **0** — a typo
  could silently disable the gate, the worst vacuous green in a definition-of-done
  check. See `docs/contract.md` §CLI.

### Added

- New-project `checkride init` refuses to overwrite existing files, listing
  every collision, and writes nothing; `--force` overrides. Existing-project
  mode (additive-only) is unchanged.
- Per-command `--help` (`checkride init --help`, etc.); new-project `init` ends
  by printing the next command to run; `checkride baseline` now rejects stray
  flags instead of ignoring them.

### Changed

- `checkride init` scaffolds an exact checkride version (no caret), and the
  README install uses `pnpm add -D -E checkride`, matching the pre-1.0
  exact-pin policy consumers are told to follow.
- Malformed consumer JSON (`.claude/settings.json`, a project `package.json`)
  now produces an error naming the offending file instead of a bare stack trace.

### Fixed

- **Interrupts no longer orphan checks.** Ctrl-C (SIGINT) or SIGTERM on a
  running `checkride` is forwarded to every in-flight check and group-kills its
  whole process tree before exit, then re-raises so the shell still sees the
  conventional signal exit (130/143). Since checks run in detached process
  groups (for the timeout kill), a plain interrupt previously left them running.
- `doctor` distinguishes a version probe that **timed out** from one that
  **could not be parsed** (30s probe), so a slow `pnpm --version` is no longer
  misdiagnosed.
- `checkride init --baseline --dry-run` no longer writes a real
  `checkride.baseline.json` — a dry run now truly writes nothing.
- A timed-out check's whole process group is killed (wrapper-spawned
  grandchildren included), and output is captured with a UTF-8 decoder so a
  multibyte character split across read chunks survives intact.
- `checkride fix` runs under the detected package manager (e.g. `npx` under
  npm), matching the run path instead of assuming pnpm.
- A slot's stale `.check/` artifacts are cleared before it re-runs, so a leaner
  or empty run can't leave the previous run's output behind as authoritative.

### Internal

- Docs pass: README restructure linking all six `docs/` files and splitting the
  existing-repo vs new-project install paths, getting-started/tools sync,
  reconciliation of the "locked by `test/contract/`" claim with real tests, and
  a batch of drift corrections.
- Release automation: tag↔version guard on release, CI concurrency group,
  security-only Dependabot; `publint` and `attw` added as dev checks and
  dogfooded; explicit test timeouts for slow-spawn machines; npm publishing
  switched to Trusted Publishing (OIDC).

## [0.3.0] - 2026-07-10

### Contract

- Three additions to the promised surfaces, each recorded in `docs/contract.md`
  and locked by `test/contract/`: the `summary.json` `checks_run` field, the
  `--strict` flag, and the `DEFAULT_TIMEOUT_SECONDS` export. (Heading added
  retroactively — the full entries are under **Added** below.)

### Added

- **Vacuous-green signal.** `summary.json` gains a top-level `checks_run` count
  of the checks that actually executed, so "green because everything passed" and
  "green because nothing ran" are distinguishable by every consumer: `ok: true`
  with `checks_run: 0` means nothing was verified. A zero-check run now prints a
  loud warning naming why each slot sat out and how to enable it, and the new
  `--strict` flag turns that case into exit 2 (for CI and commit-hook gates; the
  default stays a warned exit 0 so exploring a fresh repo isn't punished).
  `checks_run` is additive — `schema_version` is unchanged.
- **A frozen, tested contract.** `docs/contract.md` declares the surfaces
  consumers may rely on — the exit-code taxonomy, the `summary.json`
  additive-only discipline, the CLI flags, the programmatic exports, and the
  pre-1.0 exact-pin policy — each locked by a new `test/contract/` suite that
  fails the build on drift. The summary shape ships as a published JSON Schema
  (`schema/checkride.summary.schema.json`).
- `DEFAULT_TIMEOUT_SECONDS` is now part of the public programmatic surface.
- New docs: a copy-paste CI guide (`docs/ci.md`), a reliability article
  (`docs/reliability.md`), and `CONTRIBUTING.md` with the release ritual and
  succession path.

### Changed

- **Per-check timeouts are on by default** (600s; override per check or globally,
  `0` to disable). A check that exceeds it is killed (SIGTERM → grace → SIGKILL)
  and recorded as failed with a "timed out" note — a hung tool can no longer
  hang the definition of done. Give long-running slots (`test`, `mutation`, …) a
  higher cap or `0` on large repos.
- Run artifacts (`summary.json`, the raw slot files, the digest, the baseline)
  are written atomically (temp file then rename), so a run interrupted mid-write
  never leaves a consumer a half-written file to parse.

### Fixed

- The supported Node floor is now stated consistently as `>=22.18` across the
  docs; `docs/tools.md` and `docs/getting-started.md` previously claimed `>=24`,
  contradicting `package.json` engines.

### Internal

- CI runs the full suite across macOS and Linux at the Node floor (22.18.0) and
  current (24), and the e2e suite exercises all four package managers
  (pnpm/npm/yarn/bun) plus an interrupted-run case. Releases now publish with npm
  provenance, and the README wears the Stryker mutation score.

## [0.2.1] - 2026-07-08

### Fixed

- Every `checkride init` scaffold shipped a `spell` check that failed out of the
  box: the generated AGENTS.md contract stanza uses the word "baselined", but the
  scaffolded `cspell.json` dictionary didn't include it, so a freshly generated
  project's first `checkride` run exited non-zero.

### Internal

- Added a fast local guard (`generated-spell.test.ts`) that runs cspell against an
  in-process `init` scaffold for each shape, catching this class of drift in
  `pnpm check` instead of only in the slower end-to-end suite.

## [0.2.0] - 2026-07-08

### Added

- **Baseline** — adopt checkride on an existing repo without turning it into a
  cleanup project. `checkride baseline` records current diagnostics into a
  committed `checkride.baseline.json`; a normal run then passes a slot as long as
  only baselined findings remain, fails listing only genuinely new ones, and
  *ratchets* the file smaller as findings are fixed — never larger, and never
  pruned on a partial `--only`/`--skip`/`--changed` run. `checkride init
  --baseline` grandfathers today's debt instead of disabling failing slots.
  Grandfathered counts surface in `.check/summary.json` as an additive
  `baselined` field.
- **Package-manager-agnostic runs** — checkride detects pnpm, npm, yarn, or bun
  (from the lockfile or the `packageManager` field) and translates each tool
  invocation accordingly; the default pnpm behavior is byte-identical to before.
  `doctor` reports the detected manager. The `security` audit stays pnpm-only
  until per-manager adapters land.
- **`checkride agent-setup`** plus an `init` Stop hook — both write an idempotent
  Claude Code Stop hook to `.claude/settings.json` that runs the gate on the
  *detected* package manager and blocks a stop while checks are red. `agent-setup`
  also (re)writes the AGENTS.md contract stanza for a repo set up without a full
  `init`. Both are opt-out with `--no-hook`.
- **`format` slot** (opt-in) — a blessed `prettier` adapter (with `biome` as an
  alternate) that runs before `lint` and is wired into `checkride fix`. Excluded
  from the default run so upgrading never turns a repo red; `init` can enable it
  for greenfield projects. The `order: "first"` custom-check hatch still works for
  bespoke formatters.
- **`publint` and `attw` slots** (opt-in) — library-publishing checks that make
  "the published package is correct" part of the definition of done: `publint`
  lints the `package.json` publishing surface, `attw` verifies types resolve
  across module systems. Detect-gated so apps that never publish don't run them.
- **Config presets via `extends`** — `checkride.config.json` accepts `"extends":
  "<package-or-path>"` (string or array) to inherit a shared base; local keys win,
  and a missing or circular extend fails with a friendly message.
- **`--digest`** — writes a token-bounded Markdown excerpt of the failing slots to
  `.check/digest.md`, each section pointing at the authoritative raw output, so
  agents spend less context triaging failures on large repos. Absent on a green
  run.
- **Custom-check `detect` field** — a custom check can declare `detect:
  ["<file>"]` so a shared preset skips it when the file is absent and activates it
  when present, keeping one config safe across heterogeneous repos.
- **Published JSON Schema** — `schema/checkride.config.schema.json` describes the
  full config surface and ships in the package; `init` writes a version-pinned
  `$schema` pointer into generated configs for editor validation.

## [0.1.6] - 2026-06-30

### Added

- Custom checks (config entries keyed by a name outside the built-in slot
  catalogue) accept an `order` field: `"order": "first"` runs the check ahead
  of every built-in, `"last"` (the default) keeps it after them. Lets a
  formatter such as `biome format --write` normalize the tree before the
  linters and tests run. Within each group, config key order is preserved.

## [0.1.5] - 2026-06-30

### Added

- `checkride --help` / `-h` and `checkride --version` / `-V`.
- Optional per-check timeout, off by default: set a global `timeout` (seconds)
  in `checkride.config.json` or override it per check; `0` exempts a slot. A hung
  check is killed and reported as failed with its elapsed duration.

### Changed

- Supported Node floor lowered to 22.18 (the minimum required by the cspell and
  oxlint toolchain). `init` and `doctor` reflect it, and CI now runs a Node
  22 + 24 matrix.
- Unknown commands and bad flags print a concise message plus a `checkride
  --help` pointer; a malformed `checkride.config.json` now reports `invalid
  checkride.config.json: <reason>` instead of a raw parser error.
- `prepublishOnly` runs the test suite before publishing, not just the build.

### Internal

- `package.json` gains `repository`, `homepage`, and `bugs` for the npm page.
- README and cheat sheet document the stderr/stdout stream split; README gains a
  header image.

## [0.1.4] - 2026-06-26

### Added

- Onboarding and reference documentation under `docs/`: a getting-started guide,
  a command and flag cheat sheet, and a tool-installation reference (system
  prerequisites plus how to install a missing slot tool such as fallow or
  ast-grep). Includes a "Working with agents" section covering how Claude Code
  and other agents adopt the `pnpm check` contract via the AGENTS.md stanza, and
  how to enforce it with a Stop hook without double-running the pipeline.

### Internal

- Removed the v1 build plan now that it is fully implemented.

## [0.1.3] - 2026-06-17

### Changed

- `checkride doctor` now reports every catalogue slot with its enablement —
  `default`, `opt-in`, `disabled`, or `unavailable` — instead of listing only
  the slots the default run executes. Opt-in slots (mutation, security),
  config-disabled slots, and slots with no detected tool are no longer silently
  omitted; each shows how to enable it. Exit-code behavior is unchanged: only
  default slots are required, so the newly surfaced slots never fail the report.

## [0.1.2] - 2026-06-12

### Fixed

- The CLI now runs when invoked through its installed bin — `pnpm exec
  checkride`, `npx checkride`, and the generated `pnpm check` alias. The 0.1.1
  entrypoint guard compared unresolved paths, so launching via the
  `node_modules/.bin/checkride` symlink (how every consumer runs it) silently
  exited 0 without running any checks.

### Internal

- Added an end-to-end regression test that invokes the CLI through a bin
  symlink and asserts it behaves identically to a direct invocation.
- Bumped the CI GitHub Actions to their node24-runtime majors
  (`actions/checkout`, `actions/setup-node`, `pnpm/action-setup`), clearing the
  Node 20 deprecation warning.

## [0.1.1] - 2026-06-12

### Added

- `checkride init` for existing projects gained `--add <slots>`: it scaffolds
  blessed-default configs for the named empty slots (lint, spell, struct, test,
  docs, types, dead) and adopts them in the same run, never clobbering an
  existing config.
- `checkride init` for existing projects now writes the `check: checkride` alias
  to `package.json` when it is missing — additive, and never overwriting an
  existing `check` script.

### Internal

- Flattened checkride's own source to named single-file modules with a
  logic-free barrel `index.ts`, relocated unit tests to `src/__tests__/`, and
  added a `no-logic-in-barrel` structural rule. The deep-modules folder pattern
  still ships to consumers unchanged.
- Added Stryker mutation testing, strengthened weak tests, and gitignored the
  regenerated `stryker.incremental.json` cache.
- Added a GitHub Actions workflow running `pnpm check` plus the e2e suite.
- Added a `/version` release skill for cutting tagged releases.
- Reconciled the module-boundary documentation with the flat source layout.

## [0.1.0] - 2026-06-11

The first real release. (`0.0.0` was a name-claim placeholder.)

### Added

- `checkride` run command: the verification pipeline across ten slots (types,
  lint, struct, dead, test, docs, links, spell, plus opt-in mutation and
  security), writing raw per-tool output and an aggregate `.check/summary.json`
  (`schema_version: 1`).
- Adapter registry with blessed defaults (`tsc`, `oxlint`, `ast-grep`,
  `fallow`, `vitest`, `markdownlint-cli2`, built-in links, `cspell`, `stryker`,
  `pnpm audit`) and wired alternates (`biome`, `eslint`, `knip`, `jest`).
- Zero-config detection plus `checkride.config.json` for overrides, disabled
  slots, adapter swaps, and custom checks.
- `checkride init` for new projects (flat / monorepo / hybrid shapes, each green
  out of the box) and existing projects (additive adoption, idempotent AGENTS.md
  stanza, failing slots disabled with a report).
- `checkride doctor` (read-only environment + tooling verification) and
  `checkride fix` (runs every active adapter's fix command).
- Flags: `--only`, `--skip`, `--bail`, `--json`, `--changed`, `--all`,
  `--include`.

[0.28.4]: https://www.npmjs.com/package/checkride/v/0.28.4
[0.28.3]: https://www.npmjs.com/package/checkride/v/0.28.3
[0.28.2]: https://www.npmjs.com/package/checkride/v/0.28.2
[0.28.1]: https://www.npmjs.com/package/checkride/v/0.28.1
[0.28.0]: https://www.npmjs.com/package/checkride/v/0.28.0
[0.27.6]: https://www.npmjs.com/package/checkride/v/0.27.6
[0.27.5]: https://www.npmjs.com/package/checkride/v/0.27.5
[0.27.4]: https://www.npmjs.com/package/checkride/v/0.27.4
[0.27.3]: https://www.npmjs.com/package/checkride/v/0.27.3
[0.27.2]: https://www.npmjs.com/package/checkride/v/0.27.2
[0.27.1]: https://www.npmjs.com/package/checkride/v/0.27.1
[0.27.0]: https://www.npmjs.com/package/checkride/v/0.27.0
[0.26.0]: https://www.npmjs.com/package/checkride/v/0.26.0
[0.25.0]: https://www.npmjs.com/package/checkride/v/0.25.0
[0.24.1]: https://www.npmjs.com/package/checkride/v/0.24.1
[0.24.0]: https://www.npmjs.com/package/checkride/v/0.24.0
[0.23.0]: https://www.npmjs.com/package/checkride/v/0.23.0
[0.22.0]: https://www.npmjs.com/package/checkride/v/0.22.0
[0.21.0]: https://www.npmjs.com/package/checkride/v/0.21.0
[0.20.0]: https://www.npmjs.com/package/checkride/v/0.20.0
[0.19.3]: https://www.npmjs.com/package/checkride/v/0.19.3
[0.19.2]: https://www.npmjs.com/package/checkride/v/0.19.2
[0.19.1]: https://www.npmjs.com/package/checkride/v/0.19.1
[0.19.0]: https://www.npmjs.com/package/checkride/v/0.19.0
[0.18.0]: https://www.npmjs.com/package/checkride/v/0.18.0
[0.17.0]: https://www.npmjs.com/package/checkride/v/0.17.0
[0.16.0]: https://www.npmjs.com/package/checkride/v/0.16.0
[0.15.1]: https://www.npmjs.com/package/checkride/v/0.15.1
[0.15.0]: https://www.npmjs.com/package/checkride/v/0.15.0
[0.14.0]: https://www.npmjs.com/package/checkride/v/0.14.0
[0.13.0]: https://www.npmjs.com/package/checkride/v/0.13.0
[0.12.5]: https://www.npmjs.com/package/checkride/v/0.12.5
[0.12.4]: https://www.npmjs.com/package/checkride/v/0.12.4
[0.12.2]: https://www.npmjs.com/package/checkride/v/0.12.2
[0.12.1]: https://www.npmjs.com/package/checkride/v/0.12.1
[0.12.0]: https://www.npmjs.com/package/checkride/v/0.12.0
[0.11.2]: https://www.npmjs.com/package/checkride/v/0.11.2
[0.11.1]: https://www.npmjs.com/package/checkride/v/0.11.1
[0.11.0]: https://www.npmjs.com/package/checkride/v/0.11.0
[0.10.3]: https://www.npmjs.com/package/checkride/v/0.10.3
[0.10.2]: https://www.npmjs.com/package/checkride/v/0.10.2
[0.10.1]: https://www.npmjs.com/package/checkride/v/0.10.1
[0.10.0]: https://www.npmjs.com/package/checkride/v/0.10.0
[0.9.6]: https://www.npmjs.com/package/checkride/v/0.9.6
[0.9.5]: https://www.npmjs.com/package/checkride/v/0.9.5
[0.9.4]: https://www.npmjs.com/package/checkride/v/0.9.4
[0.9.3]: https://www.npmjs.com/package/checkride/v/0.9.3
[0.9.2]: https://www.npmjs.com/package/checkride/v/0.9.2
[0.9.1]: https://www.npmjs.com/package/checkride/v/0.9.1
[0.9.0]: https://www.npmjs.com/package/checkride/v/0.9.0
[0.8.1]: https://www.npmjs.com/package/checkride/v/0.8.1
[0.8.0]: https://www.npmjs.com/package/checkride/v/0.8.0
[0.7.0]: https://www.npmjs.com/package/checkride/v/0.7.0
[0.6.0]: https://www.npmjs.com/package/checkride/v/0.6.0
[0.5.3]: https://www.npmjs.com/package/checkride/v/0.5.3
[0.5.2]: https://www.npmjs.com/package/checkride/v/0.5.2
[0.5.1]: https://www.npmjs.com/package/checkride/v/0.5.1
[0.5.0]: https://www.npmjs.com/package/checkride/v/0.5.0
[0.4.3]: https://www.npmjs.com/package/checkride/v/0.4.3
[0.4.2]: https://www.npmjs.com/package/checkride/v/0.4.2
[0.4.1]: https://www.npmjs.com/package/checkride/v/0.4.1
[0.4.0]: https://www.npmjs.com/package/checkride/v/0.4.0
[0.3.0]: https://www.npmjs.com/package/checkride/v/0.3.0
[0.2.1]: https://www.npmjs.com/package/checkride/v/0.2.1
[0.2.0]: https://www.npmjs.com/package/checkride/v/0.2.0
[0.1.6]: https://www.npmjs.com/package/checkride/v/0.1.6
[0.1.5]: https://www.npmjs.com/package/checkride/v/0.1.5
[0.1.4]: https://www.npmjs.com/package/checkride/v/0.1.4
[0.1.3]: https://www.npmjs.com/package/checkride/v/0.1.3
[0.1.2]: https://www.npmjs.com/package/checkride/v/0.1.2
[0.1.1]: https://www.npmjs.com/package/checkride/v/0.1.1
[0.1.0]: https://www.npmjs.com/package/checkride/v/0.1.0
