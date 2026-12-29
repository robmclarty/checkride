# Running checkride in CI

One job, one command, exit 0 = done. The recipe below is copy-paste for a
pnpm repo on GitHub Actions; the npm/yarn/bun variants follow.

```yaml
name: check

on:
  push:
    branches: [main]
  pull_request:

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7

      - uses: pnpm/action-setup@v6 # reads the version from packageManager

      - uses: actions/setup-node@v6
        with:
          node-version: 24 # or 22 — checkride supports >=22.18
          cache: pnpm

      - run: pnpm install --frozen-lockfile

      # --strict: zero checks actually running is exit 2, never a silent pass.
      # A gate should always run strict.
      - run: pnpm exec checkride --strict

      # On failure, keep the raw diagnostics for humans and agents.
      - if: failure()
        uses: actions/upload-artifact@v7
        with:
          name: check-report
          path: .check/
          include-hidden-files: true
```

Notes:

- **Always pass `--strict` in CI.** Without it, a run in which no check ran
  exits 0 having verified nothing. With it, that run exits 2 and the job
  fails. One check is enough to clear it, and `links` runs wherever a config
  doesn't turn it off, so read the run's last line as well: `only 1 of 8
  checks ran` is a gate that checked almost nothing. See
  [the contract](./contract.md#vacuous-green) and
  [Reliability](./reliability.md#the-vacuous-green-problem).
- **Exit codes:** `0` pass, `1` a check failed, `2` the harness broke or was
  misused — a CI gate can treat 1 as "red build" and 2 as "fix the pipeline".
- If the repo uses `--changed` locally, still run the **full** (default) set in
  CI: CI is the place the whole pipeline gets observed, which is also what
  lets a committed baseline [ratchet](./baseline.md).
- **Wave concurrency depends on the runner's core count.** The default pool
  width is `min(4, cores)` when `CI` is set (every provider sets it) and
  `min(4, cores − 1)` locally, where a core is reserved to keep the machine
  responsive. A standard GitHub-hosted `ubuntu-latest` runner reports 2 CPUs,
  so its pool is 2; larger runners widen it up to the cap of 4, and
  `--concurrency <n>` overrides either way. To see whether your waves
  actually overlap, compare `total_duration_ms` in `.check/summary.json`
  against the sum of the per-check `duration_ms` values — equal numbers mean
  a fully serialized run. (Before 0.9.0 the local reservation also applied on
  CI, which collapsed a 2-core runner's pool to 1 and silently serialized
  every wave.)

## Annotations on the pull request

`--annotate github` (or `CHECKRIDE_ANNOTATE=github`; the flag wins) writes
each finding of a red check as a GitHub Actions workflow command, so it shows
on the line of the pull request's diff it's about and in the job's annotation
list:

```yaml
      - run: pnpm exec checkride --strict --annotate github
```

Where the job runs a package script, set the variable on the step instead,
and the script stays as it is:

```yaml
      - run: pnpm check
        env:
          CHECKRIDE_ANNOTATE: github
```

The lines go to stderr, below the report's `report:` line and any notice
under it, and above the digest when the run prints one with `--digest`, which
stays last. Each finding gets one line:

```text
::error file=src/cart.ts,line=12,col=7,title=lint: no-unused-vars::'total' is declared but never used.
::error title=deploy::error: service "api" has no healthcheck
```

- **What is annotated** is what the report lists beneath the check's status
  line. For a check whose tool checkride parses, each finding that can fail
  it, and only the new ones where a [baseline](./baseline.md)
  grandfathers the rest. For a failing vitest or `go test` run, each failing
  test, with the first line of its error. Any other red check, a custom
  `command` or one that timed out, gets one annotation with no file: its
  reason, else the first line of the excerpt the terminal shows.
- **A finding the baseline holds, found more often than it grandfathers**,
  is one annotation, on the first place the tool reported it, with both
  counts after its message, as in `(4 found, 3 grandfathered)`. A baseline
  key names a finding by what it is, not where it sits, so nothing says
  which of the four is the new one.
- **Ten at most.** GitHub shows ten error annotations for a step, so a run
  writes its first ten, in the order it reports its checks, then one
  `::notice` that counts the rest and names `summary.json`.
- **Paths are from the repository root**, wherever in the repository the run
  starts and whichever target the check belongs to. An annotation names a
  file only when it is a file on disk inside the repository, so a finding
  about a package, a directory or a file outside the repository keeps its
  annotation and loses its place, and it carries a line or a column only
  from 1 up.
- **It is never on by default**, in GitHub Actions or anywhere else, and
  `github` is its only value. Any other is exit 2.
- **Nothing else changes.** The exit code, `summary.json`, the digest and the
  report are those of a run without it, `--json` still prints the summary
  alone on stdout, and a green run writes no annotation. It works beside
  `--suite`, `--changed` and `--only`.

The run takes it and no other command does. A variable set for the whole job
is safe: `fix`, `doctor`, `baseline` and the rest never read it, and say
nothing about it. The [stop gate](./cheatsheet.md#checkride-gate-protect-triage-and-qa) drops the
variable from the check it starts, since a hook hands that output to an
agent, not to GitHub.

## Writing artifacts somewhere else

`--out <dir>` (or `CHECKRIDE_OUT`) writes the summary, the raw output and the
digest to `<dir>` instead of `.check/`, and every line that points at an
artifact names `<dir>`. Use it when one job runs checkride more than once over
the same checkout, say once with the base branch's config and once with the
PR's, so each run keeps its own artifacts:

```bash
pnpm exec checkride --strict --config base.json --out "$RUNNER_TEMP/base"
pnpm exec checkride --strict --out "$RUNNER_TEMP/pr"
```

A directory outside the repo makes the run a consumer run: it never ratchets
`checkride.baseline.json`. `snippets` and `smoke` still generate their scratch
files under the repo's `.check/`, and skip when it can't be written. Separate
`--out` values keep artifacts apart but not the tools' own caches (tsc build
info, test caches, `.fallow/`), so runs that would fight over those belong in
separate worktrees. Archive `<dir>` on failure in place of `.check/`.

## Legacy repos with a baseline

If the repo adopted checkride with `checkride baseline`, commit
`checkride.baseline.json` and CI needs nothing extra: grandfathered
diagnostics are masked, new ones fail, and a full green run prunes fixed
entries from the baseline. The prune edits the file in the CI workspace only —
it won't be committed unless you add a step that does; locally the next full
run performs the same prune and the developer commits it.

One failure mode worth knowing: a merge — often an agent resolving a conflict
by deleting the "problem" lines — can silently drop baseline entries, and the
next CI run becomes a wall of "new, not in baseline" findings. The run
diagnoses this when it can: a red run whose new findings were grandfathered
until a recent commit prints a `hint:` line naming that commit, and
`checkride recover` restores the entries from git history additively. Both
need that history to exist in the clone — `actions/checkout` defaults to
`fetch-depth: 1`, which sees only the merged state — so run the recovery
locally (where full history lives), or give the checkout more depth.

## The verdict on the run's page

`--summary github` (or `CHECKRIDE_SUMMARY=github`; the flag wins) appends the
run's verdict as a table to the job's step summary, which GitHub shows on the
run's page: each check, its status and time, its new findings, and the
baseline keys it added and removed against the base.

```yaml
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0 # the base needs main's history

      - run: pnpm check
        env:
          CHECKRIDE_SUMMARY: github
          CHECKRIDE_BASE: ${{ github.event_name == 'pull_request' && github.event.pull_request.base.sha || github.event.before }}
```

- **The base** is the one `--changed` reads: `--base` or `CHECKRIDE_BASE`,
  then the config's `changedBase`, then `origin/main`. On a push to `main`,
  `origin/main` is the commit being checked, so the counts would always be
  zero; name the pull request's base, or the commit before the push, as
  above. A base the checkout can't reach drops the two key columns, and the
  table says why.
- **In a matrix, set it on one job**, or the run's page carries one table
  per job.
- **It appends.** A second run in the same step, a named suite's, lands its
  table beneath the first, under a heading that names its suite.
- **Nothing else changes.** Outside Actions, with `GITHUB_STEP_SUMMARY`
  unset, it warns on stderr and writes nothing, and the exit code is the
  run's either way.

## Guard the baseline

A pull request that adds keys to `checkride.baseline.json`, or raises a key's
count, grandfathers its own findings, and the check stays green.
`baseline diff --fail-on-added` catches it: exit 1 when the working tree
grandfathers more than the ref, exit 0 when it holds the same keys or fewer.
Run it as a job of its own:

```yaml
  baseline-guard:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0 # the merge base needs main's history

      - uses: pnpm/action-setup@v6

      - uses: actions/setup-node@v6
        with:
          node-version: 24
          cache: pnpm

      - run: pnpm install --frozen-lockfile

      - run: pnpm exec checkride baseline diff "$(git merge-base origin/main HEAD)" --fail-on-added
```

It diffs against the merge base, not the tip of `main`, because a key `main`
pruned after the branch left it would otherwise read as added by the branch.

Leave this job out of the required checks. Some changes grow the baseline on
purpose: the pull request that adopts checkride, one that adds a target over
old code, or a tool upgrade that reports more. The flag has no override, so a
code owner of the baseline file reads the red job's report and merges over it
on purpose. A `CODEOWNERS` line for `checkride*.json` names who that is.

[checkride on a team](./team.md) puts this job beside the required check in
one workflow, with `--changed` on each push and a full run in the merge queue.

## Other package managers

Replace the pnpm steps; the checkride invocation is identical.

```yaml
# npm
- uses: actions/setup-node@v6
  with: { node-version: 24, cache: npm }
- run: npm ci
- run: npx checkride --strict
```

```yaml
# yarn
- run: corepack enable
- uses: actions/setup-node@v6
  with: { node-version: 24, cache: yarn }
- run: yarn install --immutable
- run: yarn checkride --strict
```

```yaml
# bun
- uses: oven-sh/setup-bun@v2
- run: bun install --frozen-lockfile
- run: bunx checkride --strict
```

The `security` slot (`pnpm audit`) is pnpm-specific and reports itself
unavailable under the others — see
[Package managers](./tools.md#package-managers). That's the ts pack's
`security`. The go, rust and terraform packs fill the slot with their own
tools, tied to no package manager: govulncheck for a go target, cargo-deny for
a rust one, and trivy's config scan for a terraform one. Each is opt-in.
govulncheck and cargo-deny read their advisory databases over the network, as
`pnpm audit` does, while trivy's scan runs offline on the checks it ships with.

## A repo without Node

A Go, Rust, Python, Terraform or Odin repo with no `package.json` pins checkride in
its `mise.toml` (`init --lang go` and `--lang rust` write it), so CI installs
it with mise rather than a package manager. Checks never download, so fetch
dependencies first:

```yaml
name: check

on:
  push:
    branches: [main]
  pull_request:

jobs:
  check:
    runs-on: ubuntu-latest
    env:
      # For a mise.toml that sets a tool option or an env var, which mise
      # loads only once it's trusted; this one is the repo's own.
      MISE_TRUSTED_CONFIG_PATHS: ${{ github.workspace }}
    steps:
      - uses: actions/checkout@v7

      # Installs every tool mise.toml pins: checkride's binary, and the
      # language's own tools, such as go and golangci-lint. It passes the
      # job's token to mise, which asks GitHub's API for the binary.
      - uses: jdx/mise-action@v5

      # One per pack the repo uses: checks run offline, so a missing module,
      # crate, package or provider fails rather than downloads.
      - run: go mod download # cargo fetch, uv sync, terraform init -backend=false

      - run: mise exec -- checkride --strict

      - if: failure()
        uses: actions/upload-artifact@v7
        with:
          name: check-report
          path: .check/
          include-hidden-files: true
```

`MISE_TRUSTED_CONFIG_PATHS` trusts the repo's `mise.toml`. The file
`init --lang go|rust` writes needs no trust, since mise asks for it only where
a file sets a tool option or an env var; the variable covers the day the
repo's file does, as it does where checkride is pinned as `npm:checkride`.
mise already trusts every config file when it detects a CI run, as on GitHub
Actions; the variable says so explicitly, and keeps the job working on a
runner mise doesn't recognize as CI. See
[Installing checkride](./distribution.md) for the pin itself.

mise finds checkride's binary by listing the release's assets through
GitHub's API, whose anonymous limit is 60 requests an hour per IP address. A
hosted runner shares its address, so an install without a token can fail with
a 403. `jdx/mise-action` passes the job's token by default, which is why the
recipe above sets none. A job that runs `mise install` itself sets it on that
step:

```yaml
      - run: mise install
        env:
          GITHUB_TOKEN: ${{ github.token }}
```

[GitHub's rate limit](./distribution.md#githubs-rate-limit) has the rest.

## A repo with targets in other languages

A repo with a `package.json` and targets of other packs keeps the pnpm recipe
above, checkride still a devDependency, and adds what those targets need: the
step that puts their tools on `PATH`, and each pack's fetch, run from its
target's root:

```yaml
      - run: pnpm install --frozen-lockfile
      - uses: jdx/mise-action@v5 # go, golangci-lint, shellcheck, as mise.toml pins them
      - run: go mod download
        working-directory: services/api
      - run: pnpm exec checkride --strict
```

[A polyglot repo, end to end](./polyglot.md#in-ci) has the whole job for a
repo with TypeScript, Go and OpenTofu targets.

## Any other CI

Nothing above is GitHub-specific. On any CI that can run Node `>=22.18` —
GitLab, CircleCI, Buildkite, Jenkins, a bare shell — the job is the same three
steps: check out, install from the lockfile, run checkride with `--strict` and
gate on the exit code:

```bash
pnpm install --frozen-lockfile
pnpm exec checkride --strict   # or the npx / yarn / bunx form
```

A repo on the mise route runs `mise install` instead, with `GITHUB_TOKEN` set
so GitHub's API doesn't rate-limit the binary's download, fetches its
dependencies, and runs `mise exec -- checkride --strict`. A `mise.toml` that
sets a tool option or an env var needs `mise trust` first where mise doesn't
detect CI.

If the platform supports build artifacts, archive `.check/` on failure the way
the GitHub recipe does — that is where humans and agents read the diagnostics.
