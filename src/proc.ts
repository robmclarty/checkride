/**
 * Killing a spawned check, and everything it started.
 *
 * Every subprocess checkride spawns is `detached`, so it leads its own process
 * group and a negated-pid signal reaches the whole tree — a wrapper's
 * grandchildren included. That is the difference between a timed-out
 * `sh -c 'slow-tool …'` leaving its real worker orphaned and alive, and taking
 * the tree down with it.
 *
 * Both spawners need the same two-step escalation (SIGTERM, then SIGKILL after
 * a grace), so it lives here rather than in either of them: the orchestrator's
 * per-check timeout and fatal-signal reaping (`../orchestrator/spawn.ts`), and the
 * triage reader's gate budget (`./triage/env.ts`).
 *
 * It also holds the registry of groups in flight, so whichever command is
 * running, a fatal signal reaps every tree this process started: a check, the
 * gate's own run, or the run the triage reader starts.
 */

/** Grace between SIGTERM and SIGKILL when a process group won't die politely. */
export const KILL_GRACE_SECONDS = 5;

/**
 * Signal a spawned process's whole group. ESRCH is swallowed: the group racing
 * to exit on its own before we signal is success, not an error (and `pid` is
 * absent only when the spawn itself failed).
 */
function killGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // Group already gone (raced with a clean exit) — nothing left to kill.
  }
}

/**
 * Ask a process group to stop, then insist. SIGTERM now; SIGKILL after
 * {@link KILL_GRACE_SECONDS} if it is still there. Returns the escalation
 * timer so the caller can clear it when the process closes first — a pending
 * timer would otherwise hold the event loop open past the run.
 */
export function killGroupEscalating(pid: number | undefined): ReturnType<typeof setTimeout> {
  killGroup(pid, 'SIGTERM');
  return setTimeout(() => { killGroup(pid, 'SIGKILL'); }, KILL_GRACE_SECONDS * 1000);
}

/**
 * The longest delay a Node timer takes. A larger one overflows 32 bits and
 * fires after a millisecond, so a timeout written as a huge number to mean
 * "no cap" would kill its check at once.
 */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** `seconds` as a timer's delay, held to the longest one a timer takes. */
export function timerDelay(seconds: number): number {
  return Math.min(seconds * 1000, MAX_TIMER_MS);
}

/**
 * Process groups in flight: the leader's pid → a promise that settles when
 * the spawner untracks it. A spawner tracks each detached child it starts and
 * untracks it when the child is done; {@link killLiveGroups} walks the
 * registry when the CLI takes a fatal signal.
 */
const liveGroups = new Map<number, Promise<void>>();

/**
 * Register a detached child's group as in flight. Returns the function that
 * takes it out again, which the spawner calls once the child is done. A `pid`
 * that is absent, because the spawn failed, registers nothing.
 */
export function trackGroup(pid: number | undefined): () => void {
  if (pid === undefined) return () => {};
  let settle: (() => void) | null = null;
  liveGroups.set(pid, new Promise<void>((resolve) => { settle = resolve; }));
  return () => {
    liveGroups.delete(pid);
    settle?.();
  };
}

/**
 * Reap every group in flight: SIGTERM each one, SIGKILL after
 * {@link KILL_GRACE_SECONDS} for a group that won't die politely, and resolve
 * once every group is done or has been SIGKILLed.
 */
export async function killLiveGroups(): Promise<void> {
  await Promise.all(
    [...liveGroups.entries()].map(async ([pid, done]) => {
      killGroup(pid, 'SIGTERM');
      let escalate: ReturnType<typeof setTimeout> | null = null;
      const grace = new Promise<void>((resolve) => {
        escalate = setTimeout(() => {
          killGroup(pid, 'SIGKILL');
          resolve();
        }, KILL_GRACE_SECONDS * 1000);
      });
      await Promise.race([done, grace]);
      if (escalate !== null) clearTimeout(escalate);
    }),
  );
}

/**
 * Signal every group in flight, now, without waiting. For the process's
 * `exit` event, where nothing asynchronous runs: whatever ended the process,
 * a crash included, no tree it started is left running unasked.
 */
export function signalLiveGroups(signal: NodeJS.Signals): void {
  for (const pid of liveGroups.keys()) killGroup(pid, signal);
}

/** The signals that end a run from outside: an interrupt, a kill, a closed terminal, a quit. */
const FATAL_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'] as const;

/**
 * How long after the first fatal signal a repeat counts as the same stop. A
 * forwarded copy lands within milliseconds; a person pressing Ctrl-C again
 * takes longer than this.
 */
const REPEAT_GRACE_MS = 500;

/**
 * Die clean on a signal. Every spawned tree runs in its own detached group, so
 * the timeout kill can reach grandchildren, which also means a terminal's
 * SIGINT, or the SIGHUP of a closed terminal or a dropped SSH session, never
 * reaches them: without forwarding, an interrupted run leaves every tree in
 * flight running as orphans. Each handler runs `reap`, then removes the
 * handlers and re-raises, so the process still dies by the signal's default
 * disposition and the shell sees the conventional 128 + n; the 0/1/2 exit
 * contract never learns about signals.
 *
 * The handlers stay installed while `reap` runs. Without one, a second signal
 * meets the default disposition and kills the process mid-reap, which leaves
 * every tree in flight orphaned. That second signal is routine: a package
 * manager that runs its script in its own process group and also passes
 * signals on (pnpm 11.17 does) delivers one stop twice. A repeat inside
 * {@link REPEAT_GRACE_MS} is that same stop, and the reap under way answers
 * it. A later one is an impatient second Ctrl-C: it kills at once, but
 * SIGKILLs every group in flight first, so nothing is left running.
 *
 * The `exit` listener covers every other way out, an uncaught exception
 * included: it signals whatever is still in flight, which on an ordinary exit
 * is nothing. Call this only on an entry-point path: an importing test must
 * not have its process signals rewired.
 */
export function dieCleanOnSignals(reap: () => Promise<void> = killLiveGroups): void {
  const handlers = new Map<NodeJS.Signals, () => void>();
  let stoppingSince: number | null = null;
  const die = (signal: NodeJS.Signals): void => {
    for (const [sig, handler] of handlers) process.removeListener(sig, handler);
    process.kill(process.pid, signal);
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    if (stoppingSince === null) {
      stoppingSince = Date.now();
      void reap().finally(() => { die(signal); });
      return;
    }
    if (Date.now() - stoppingSince < REPEAT_GRACE_MS) return;
    signalLiveGroups('SIGKILL');
    die(signal);
  };
  for (const signal of FATAL_SIGNALS) {
    const handler = (): void => { onSignal(signal); };
    handlers.set(signal, handler);
    process.on(signal, handler);
  }
  process.on('exit', () => { signalLiveGroups('SIGTERM'); });
}

/** The two streams a command writes, as {@link exitWhenFlushed} and {@link survivePipeClose} take them. */
type StdStream = NodeJS.WriteStream;

/**
 * Keep running when a reader of stdout or stderr goes away. `checkride | head`
 * closes the pipe after a few lines, and the next write would otherwise throw
 * an uncaught EPIPE: the run would die with nothing written to the output
 * directory, its checks still running, and an exit code that reads as red.
 * With the error taken, the run finishes and its artifacts say what happened.
 * Any other stream error still throws.
 */
export function survivePipeClose(streams: readonly StdStream[]): void {
  for (const stream of streams) {
    stream.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EPIPE') return;
      throw err;
    });
  }
}

/**
 * Exit with `code` once both streams have handed their bytes to the kernel. A
 * pipe is written asynchronously, and `process.exit` drops whatever is still
 * queued, which cut a `--json` summary over 64 KiB off mid-string. A stream
 * whose reader is gone calls back with the error, so this never waits on one.
 */
export async function exitWhenFlushed(code: number, streams: readonly StdStream[]): Promise<never> {
  await Promise.all(streams.map((stream) => new Promise<void>((resolve) => {
    if (stream.destroyed || stream.writableEnded) {
      resolve();
      return;
    }
    stream.write('', () => { resolve(); });
  })));
  process.exit(code);
}
