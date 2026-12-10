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
    if (remaining <= 0) throw new Error(`Timed out waiting for lock: ${lock}`);
    // eslint-disable-next-line no-await-in-loop -- Allow the current lock owner time to finish.
    await setTimeout(Math.min(LOCK_RETRY_MS, remaining));
  }
}

/** Serialize cooperating writers without stealing a possibly live lock. */
export async function withFileLock<T>(path: string, update: () => Promise<T>): Promise<T> {
  const lock = `${path}.lock`;
  await acquireLock(lock);
  try {
    return await update();
  } finally {
    await rmdir(lock);
  }
}
