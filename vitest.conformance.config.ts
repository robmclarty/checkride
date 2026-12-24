import { defineConfig } from 'vitest/config';

// The conformance suite: what docs/contract.md promises, asked of an executable
// and nothing else (test/conformance/runner.ts). It runs the built `dist/`, so
// it's kept out of the default suite (see vitest.config.ts); run it explicitly
// via `pnpm test:conformance`.
export default defineConfig({
  test: {
    include: ['test/conformance/**/*.test.ts'],
    // No case reads a CHECKRIDE_* variable the shell or CI exported.
    setupFiles: ['test/helpers/clean-env.ts'],
    testTimeout: 60_000,
    reporters: ['default'],
  },
});
