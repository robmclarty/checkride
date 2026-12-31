/**
 * Crash-consistent artifact writes.
 *
 * Consumers parse `.check/summary.json` (and the digest, the raw slot files,
 * and the committed baseline) as machine input; a run killed mid-write must
 * never leave them a half-written file to read. Writing to a temp sibling
 * and renaming into place makes each artifact either the previous complete
 * version or the new complete version — `rename(2)` is atomic within a
 * directory — never torn.
 */

import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { isRecord } from './json.js';

/** The writes under way, which {@link holdWrites} waits for. */
const underWay = new Set<Promise<void>>();

/** Whether the process is stopping, so that no write may start. */
let held = false;

/**
 * Start no write from now on, and resolve once those under way have finished.
 * For a process about to die by a signal: a write cut off part way leaves its
 * temp file behind, which nothing would ever remove, and a run whose checks
 * were just killed has nothing worth writing.
 */
export async function holdWrites(): Promise<void> {
  held = true;
  await Promise.allSettled(underWay);
}

/**
 * Write `data` to `path` atomically: temp sibling, flushed to disk, then
 * renamed over.
 *
 * The `fsync` before the rename is what makes the promise above true rather
 * than nearly true. `rename(2)` is atomic for the *name*, but a write that is
 * still sitting in the page cache when the machine loses power can leave the
 * renamed inode holding nothing — the reader then finds a file that exists and
 * is empty, which is the torn read this exists to prevent, just relocated.
 *
 * The containing directory is deliberately not synced. Without that, the
 * rename itself may not survive a crash — but the reader then sees the
 * *previous complete version*, which is exactly what is promised. Paying a
 * second fsync per artifact to also guarantee which of the two you get is not
 * worth it for a report that the next run rewrites anyway.
 *
 * After {@link holdWrites} it writes nothing and never settles, so its caller
 * goes no further either.
 */
export async function writeFileAtomic(path: string, data: string | Uint8Array, mode?: number): Promise<void> {
  if (held) await new Promise<never>(() => {});
  const write = replaceFile(path, data, mode);
  underWay.add(write);
  await write.finally(() => { underWay.delete(write); });
}

/**
 * One atomic write: the temp file, the flush and the rename. `writeFile` does
 * the flush, since under yarn's Plug'n'Play the `fs` a process gets is yarn's
 * own, and a file handle opened from it has no working `sync()`.
 */
async function replaceFile(path: string, data: string | Uint8Array, mode?: number): Promise<void> {
  const previous = lstatSync(path, { throwIfNoEntry: false });
  // A replacement must not make a private file public. The umask still applies.
  const permissions = mode ?? (previous?.isFile() ? previous.mode & 0o777 : 0o666);
  const tmp = join(dirname(path), `.checkride-${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, data, { flag: 'wx', mode: permissions, flush: true });
  } catch (err) {
    // When the exclusive open failed the name was never ours to remove.
    if (isRecord(err) && err['syscall'] !== 'open' && err['code'] !== 'EEXIST') await rm(tmp, { force: true });
    throw err;
  }
  try {
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}
