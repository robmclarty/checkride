#!/usr/bin/env node
/**
 * Executable form of the quality reader — what the bundled `/checkride:qa`
 * skill invokes:
 *
 * ```
 * node <plugin-root>/dist/qa/cli.js [cwd] [--out <dir>]
 * ```
 *
 * It ships in the package's existing `dist/`, so both the published tarball and
 * an installed plugin cache already carry it and no consumer build step exists.
 * It runs `checkride qa` itself, so flags, variables and output are that
 * command's. `--out` (else `CHECKRIDE_OUT`) points it at another
 * output directory, resolved against the working directory.
 *
 * Exit code 0 means *a report was rendered* — including one whose every
 * artifact is missing, which is a legitimate answer about a repo and not a
 * reader failure. Unlike the triage reader, this one spawns nothing at all.
 */

import { runCli } from '../cli.js';
import { dieCleanOnSignals, exitWhenFlushed, survivePipeClose } from '../proc.js';

dieCleanOnSignals();
survivePipeClose([process.stdout, process.stderr]);
const { stdout, stderr, env } = process;
const code = await runCli(['qa', ...process.argv.slice(2)], { cwd: process.cwd(), stdout, stderr, env });
await exitWhenFlushed(code, [stdout, stderr]);
