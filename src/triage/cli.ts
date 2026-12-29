#!/usr/bin/env node
/**
 * Executable form of the triage reader — what the bundled `/checkride:check`
 * skill invokes:
 *
 * ```
 * node <plugin-root>/dist/triage/cli.js [cwd] [--out <dir>]
 * ```
 *
 * It ships in the package's existing `dist/`, so both the published tarball and
 * an installed plugin cache already carry it and no consumer build step exists.
 * It runs `checkride triage` itself, so flags, variables and output are that
 * command's. `--out` (else `CHECKRIDE_OUT`) points it at another
 * output directory, resolved against the working directory, and the gate run
 * it starts writes there.
 *
 * Exit code 0 means *a report was rendered*, however the gate came back — the
 * gate's verdict is in the Markdown, not in this process's status, so a red repo
 * does not look to the caller like a broken reader. Only a failure to produce a
 * report at all exits non-zero.
 */

import { runCli } from '../cli.js';
import { dieCleanOnSignals, exitWhenFlushed, survivePipeClose } from '../proc.js';

dieCleanOnSignals();
survivePipeClose([process.stdout, process.stderr]);
const { stdout, stderr, env } = process;
const code = await runCli(['triage', ...process.argv.slice(2)], { cwd: process.cwd(), stdout, stderr, env });
await exitWhenFlushed(code, [stdout, stderr]);
