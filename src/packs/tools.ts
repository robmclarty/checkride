/**
 * Every external tool the packs run, described once. An adapter names its tool
 * by `bin`; this is where that name meets the package that provides it.
 */

import type { Tool } from './types.js';

/**
 * The Go toolchain, which runs a tool a `go.mod` `tool` directive declares as
 * `go tool <bin>`. A `mise.toml` may pin it; otherwise it comes from `PATH`,
 * and the `go` line in `go.mod` sets the oldest version it accepts.
 */
export const GO_TOOLCHAIN: Tool = {
  bin: 'go',
  mise: ['go', 'core:go', 'golang'],
  install: 'install Go 1.24 or later (https://go.dev/dl), or pin it with `mise use go@<version>`',
};

/**
 * cargo, the Rust toolchain's driver, which runs a rustup component a
 * `rust-toolchain.toml` pins, such as `cargo clippy`. rustup's `cargo` reads
 * that file and runs the toolchain it names.
 */
export const CARGO_TOOLCHAIN: Tool = {
  bin: 'cargo',
  component: 'cargo',
  mise: ['rust', 'core:rust'],
  install: 'install Rust with rustup (https://rustup.rs), or pin it with `mise use rust@<version>`',
};

/**
 * Terraform's CLI. A `.terraform-version` pins it, or a `mise.toml`, and
 * otherwise it comes from `PATH`; it's the CLI a terraform target runs unless
 * OpenTofu is declared.
 */
export const TERRAFORM_TOOLCHAIN: Tool = {
  bin: 'terraform',
  mise: ['terraform', 'aqua:hashicorp/terraform'],
  install: 'install Terraform 1.5 or later (https://developer.hashicorp.com/terraform/install), or pin it with `mise use terraform@<version>`',
};

/**
 * OpenTofu's CLI, which a terraform target runs in Terraform's place where an
 * `.opentofu-version` or a `mise.toml` declares it.
 */
export const TOFU_TOOLCHAIN: Tool = {
  bin: 'tofu',
  mise: ['opentofu', 'aqua:opentofu/opentofu'],
  install: 'install OpenTofu 1.6 or later (https://opentofu.org/docs/intro/install), or pin it with `mise use opentofu@<version>`',
};

/**
 * The Odin compiler, which an odin target's every check runs: `odin check`
 * type-checks and vets, and `odin test` builds and runs a package's tests. A
 * `mise.toml` pins a release (`dev-2026-11a`, say) through mise's registry
 * entry for it; otherwise it comes from `PATH`.
 */
const ODIN_TOOLCHAIN: Tool = {
  bin: 'odin',
  mise: ['odin', 'github:odin-lang/Odin'],
  install: 'install Odin (https://odin-lang.org/docs/install), or pin it with `mise use odin@<version>`',
};

/**
 * The executables a toolchain ships, which an adapter runs directly rather
 * than as a tool: each resolves through the toolchain's own pin, the `go` a
 * `mise.toml` declares running both `go` and `gofmt`.
 */
export const TOOLCHAINS: readonly Tool[] = [
  GO_TOOLCHAIN,
  CARGO_TOOLCHAIN,
  TERRAFORM_TOOLCHAIN,
  TOFU_TOOLCHAIN,
  ODIN_TOOLCHAIN,
  {
    bin: 'gofmt',
    mise: ['go', 'core:go', 'golang'],
    install: 'gofmt ships with Go: install Go 1.24 or later (https://go.dev/dl), or pin it with `mise use go@<version>`',
  },
];

/** One row per tool, by executable name. */
export const TOOLS: readonly Tool[] = [
  {
    bin: 'ast-grep',
    npm: '@ast-grep/cli',
    mise: ['ast-grep', 'aqua:ast-grep/ast-grep'],
    install: 'add @ast-grep/cli to devDependencies, or pin the binary with `mise use ast-grep@<version>`',
  },
  { bin: 'attw', npm: '@arethetypeswrong/cli', install: 'add @arethetypeswrong/cli to devDependencies' },
  {
    bin: 'basedpyright',
    pypi: 'basedpyright',
    mise: ['pypi:basedpyright', 'pipx:basedpyright'],
    install: 'add basedpyright to the dev dependencies with `uv add --dev basedpyright`, then run `uv sync`',
  },
  { bin: 'biome', npm: '@biomejs/biome', install: 'add @biomejs/biome to devDependencies' },
  {
    bin: 'cargo-clippy',
    run: ['cargo', 'clippy'],
    component: 'clippy',
    mise: ['rust', 'core:rust'],
    install: 'add the clippy component with `rustup component add clippy`, or pin Rust with it in mise.toml',
  },
  {
    bin: 'cargo-deny',
    run: ['cargo', 'deny'],
    mise: ['cargo-deny', 'aqua:EmbarkStudios/cargo-deny', 'cargo:cargo-deny'],
    install: 'pin it with `mise use cargo-deny@<version>`, or `cargo install cargo-deny`',
  },
  {
    bin: 'cargo-fmt',
    run: ['cargo', 'fmt'],
    component: 'rustfmt',
    mise: ['rust', 'core:rust'],
    install: 'add the rustfmt component with `rustup component add rustfmt`, or pin Rust with it in mise.toml',
  },
  {
    bin: 'cargo-machete',
    run: ['cargo', 'machete'],
    // `ubi:` stays recognised for a repo that pinned it before mise deprecated the backend (it goes in mise 2027.1.0).
    mise: ['github:bnjbvr/cargo-machete', 'ubi:bnjbvr/cargo-machete', 'cargo:cargo-machete'],
    install: 'pin it with `mise use github:bnjbvr/cargo-machete@<version>`, or `cargo install cargo-machete`',
  },
  {
    bin: 'cargo-mutants',
    run: ['cargo', 'mutants'],
    // Its releases ship x86_64 builds alone, so the hint names the `cargo:` backend, which builds it for any machine;
    // `github:` and the deprecated `ubi:` stay recognised for a repo that pins one.
    mise: ['github:sourcefrog/cargo-mutants', 'ubi:sourcefrog/cargo-mutants', 'cargo:cargo-mutants'],
    install: 'pin it with `mise use cargo:cargo-mutants@<version>`, or `cargo install cargo-mutants`',
  },
  {
    bin: 'cargo-nextest',
    run: ['cargo', 'nextest'],
    mise: ['aqua:nextest-rs/nextest/cargo-nextest', 'cargo:cargo-nextest', 'cargo-nextest'],
    install: 'pin it with `mise use aqua:nextest-rs/nextest/cargo-nextest@<version>`, or `cargo install cargo-nextest`',
  },
  { bin: 'cspell', npm: 'cspell', install: 'add cspell to devDependencies' },
  {
    bin: 'deadcode',
    goTool: 'golang.org/x/tools/cmd/deadcode',
    mise: ['go:golang.org/x/tools/cmd/deadcode'],
    install: 'declare it in go.mod with `go get -tool golang.org/x/tools/cmd/deadcode`',
  },
  { bin: 'eslint', npm: 'eslint', install: 'add eslint to devDependencies' },
  { bin: 'fallow', npm: 'fallow', install: 'add fallow to devDependencies' },
  {
    bin: 'golangci-lint',
    mise: ['golangci-lint', 'aqua:golangci/golangci-lint'],
    install: 'pin it with `mise use golangci-lint@<version>`, or install golangci-lint v2 (https://golangci-lint.run)',
  },
  {
    bin: 'govulncheck',
    goTool: 'golang.org/x/vuln/cmd/govulncheck',
    mise: ['go:golang.org/x/vuln/cmd/govulncheck'],
    install: 'declare it in go.mod with `go get -tool golang.org/x/vuln/cmd/govulncheck`',
  },
  { bin: 'jest', npm: 'jest', install: 'add jest to devDependencies' },
  { bin: 'knip', npm: 'knip', install: 'add knip to devDependencies' },
  { bin: 'markdownlint-cli2', npm: 'markdownlint-cli2', install: 'add markdownlint-cli2 to devDependencies' },
  {
    bin: 'mypy',
    pypi: 'mypy',
    mise: ['pypi:mypy', 'pipx:mypy'],
    install: 'add mypy to the dev dependencies with `uv add --dev mypy`, then run `uv sync`',
  },
  { bin: 'oxlint', npm: 'oxlint', install: 'add oxlint to devDependencies' },
  { bin: 'prettier', npm: 'prettier', install: 'add prettier to devDependencies' },
  { bin: 'publint', npm: 'publint', install: 'add publint to devDependencies' },
  {
    bin: 'pytest',
    pypi: 'pytest',
    mise: ['pypi:pytest', 'pipx:pytest'],
    install: 'add pytest to the dev dependencies with `uv add --dev pytest`, then run `uv sync`',
  },
  {
    bin: 'ruff',
    pypi: 'ruff',
    mise: ['ruff', 'aqua:astral-sh/ruff', 'pypi:ruff', 'pipx:ruff'],
    install: 'add ruff to the dev dependencies with `uv add --dev ruff`, then run `uv sync`, or pin the binary with `mise use ruff@<version>`',
  },
  {
    bin: 'rumdl',
    mise: ['rumdl', 'aqua:rvben/rumdl'],
    install: 'pin it with `mise use rumdl@<version>`, or install rumdl (https://github.com/rvben/rumdl)',
  },
  {
    bin: 'shellcheck',
    mise: ['shellcheck', 'aqua:koalaman/shellcheck'],
    install: 'pin it with `mise use shellcheck@<version>`, or install shellcheck (https://www.shellcheck.net)',
  },
  {
    bin: 'shfmt',
    mise: ['shfmt', 'aqua:mvdan/sh'],
    install: 'pin it with `mise use shfmt@<version>`, or install shfmt (https://github.com/mvdan/sh)',
  },
  {
    bin: 'staticcheck',
    goTool: 'honnef.co/go/tools/cmd/staticcheck',
    mise: ['staticcheck', 'aqua:dominikh/go-tools/staticcheck', 'go:honnef.co/go/tools/cmd/staticcheck'],
    install: 'declare it in go.mod with `go get -tool honnef.co/go/tools/cmd/staticcheck`, or pin it with `mise use staticcheck@<version>`',
  },
  { bin: 'stryker', npm: '@stryker-mutator/core', install: 'add @stryker-mutator/core to devDependencies' },
  {
    bin: 'tflint',
    mise: ['tflint', 'aqua:terraform-linters/tflint'],
    install: 'pin it with `mise use tflint@<version>`, or install tflint (https://github.com/terraform-linters/tflint)',
  },
  {
    bin: 'trivy',
    mise: ['trivy', 'aqua:aquasecurity/trivy'],
    install: 'pin it with `mise use trivy@<version>`, or install trivy (https://trivy.dev)',
  },
  { bin: 'tsc', npm: 'typescript', install: 'add typescript to devDependencies' },
  {
    bin: 'typos',
    mise: ['typos', 'aqua:crate-ci/typos'],
    install: 'pin it with `mise use typos@<version>`, or install typos (https://github.com/crate-ci/typos)',
  },
  {
    bin: 'vale',
    npm: '@vvago/vale',
    mise: ['vale', 'aqua:vale-cli/vale'],
    install: 'add @vvago/vale to devDependencies, or pin the binary with `mise use vale@<version>`',
  },
  { bin: 'vitest', npm: 'vitest', install: 'add vitest to devDependencies' },
];
