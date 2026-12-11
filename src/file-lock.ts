import { mkdir, rmdir } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";

const LOCK_TIMEOUT_MS = 1000;
const LOCK_RETRY_MS = 25;

export function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

async function acquireLock(lock: string): Promise<void> {
  const deadline = performance.now() + LOCK_TIMEOUT_MS;
  while (true) {
    try {
      // eslint-disable-next-line no-await-in-loop -- Retry only after the previous attempt found an existing lock.
      await mkdir(lock, { mode: 0o700 });
      return;
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
    }
    const remaining = deadline - performance.now();
    if (remaining <= 0) {
      throw new Error(`Timed out waiting for lock: ${lock}. If it was left behind, close all Pi processes using this agent directory before removing it.`);
    }
    // eslint-disable-next-line no-await-in-loop -- Allow the current lock owner time to finish.
    await setTimeout(Math.min(LOCK_RETRY_MS, remaining));
  }
}

export type LockReleaseNotice = { lockReleaseWarning?: string };

/** Serialize cooperating writers without stealing a possibly live lock. */
export async function withFileLock<T>(path: string, update: () => Promise<T>): Promise<{ result: T } & LockReleaseNotice> {
  const lock = `${path}.lock`;
  await acquireLock(lock);
  let result: T;
  try {
    result = await update();
  } catch (error) {
    // Preserve the update error if releasing the lock also fails.
    await rmdir(lock).catch(() => {});
    throw error;
  }
  try {
    await rmdir(lock);
    return { result };
  } catch (error) {
    // The update succeeded; report cleanup separately so the caller can still apply the result.
    if (hasCode(error, "ENOENT")) {
      return { result, lockReleaseWarning: `Tyop's lock ${lock} disappeared before release. Do not remove locks while Pi processes may still be writing.` };
    }
    const detail = error instanceof Error ? error.message : String(error);
    return { result, lockReleaseWarning: `Tyop could not release lock ${lock} (${detail}). Future writes may time out if the lock remains.` };
  }
}
