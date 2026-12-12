import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rmdir, statfs, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";

const LOCK_TIMEOUT_MS = 1000;
const LOCK_RETRY_MS = 25;
const OWNER = /^flock-v1-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

// Some network mounts implement flock only on the client. Opt in on known
// local filesystems. Darwin assigns filesystem type numbers at boot.
async function supportsRecovery(path: string): Promise<boolean> {
  const { type } = await statfs(dirname(path));
  if (process.platform === "darwin") return type !== 0 && type === (await statfs("/")).type;
  // Linux statfs(2) lists the IDs for ext2/3/4, XFS, Btrfs, tmpfs and overlayfs.
  return process.platform === "linux" && [0xef53, 0x58465342, 0x9123683e, 0x01021994, 0x794c7630].includes(type);
}

// Node 22 has no flock API. The helper locks an inherited descriptor and exits.
// On Linux and macOS the lock stays with our open file description until close
// or process death, even if Pi is suspended. Never pass a path to the helper.
async function tryFlock(dir: FileHandle): Promise<boolean> {
  const mac = process.platform === "darwin";
  const command = mac ? "/usr/bin/perl" : "/usr/bin/flock";
  const args = mac ? ["-T", "-MFcntl=:flock", "-e", "flock(STDIN, LOCK_EX | LOCK_NB) or exit 1"] : ["-n", "0"];
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      env: {}, stdio: [dir.fd, "ignore", "ignore"], timeout: LOCK_TIMEOUT_MS, killSignal: "SIGKILL",
    });
    child.once("error", () => resolve(false));
    child.once("exit", (code) => resolve(code === 0));
  });
}

type Release = () => Promise<void>;

async function tryAcquire(lock: string, recover: boolean): Promise<Release | undefined> {
  let previous: string | undefined;
  try {
    await mkdir(lock, { mode: 0o700 });
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
    // Old versions use empty directories. Never reclaim those, manual locks,
    // symlinks, or a directory containing anything we don't recognize.
    if (!recover || !(await lstat(lock)).isDirectory()) return undefined;
    const entries = await readdir(lock, { withFileTypes: true });
    const owner = entries[0];
    if (entries.length !== 1 || !owner?.isDirectory() || !OWNER.test(owner.name)) return undefined;
    previous = join(lock, owner.name);
    if ((await readdir(previous)).length !== 0) return undefined;
  }

  let dir: FileHandle | undefined;
  let acquired = false;
  try {
    if (recover) {
      dir = await open(lock, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    }
    // Node's permission model can reject spawn synchronously. Only a fresh
    // mkdir permits falling back to a non-recoverable lock.
    const locked = dir && await tryFlock(dir).catch(() => false);
    if (previous && !locked) return undefined;
    const marker = join(lock, `${locked ? "flock-v1" : "manual"}-${randomUUID()}`);
    // Only publish a recoverable marker once we hold flock. A delayed contender
    // must still claim the exact marker it observed before opening the directory.
    if (previous) await rename(previous, marker);
    else await mkdir(marker, { mode: 0o700 });
    acquired = true;
    return async () => {
      try {
        // If the directory was replaced, our unique marker is gone. Never
        // remove the outer directory in that case, even on update failure.
        await rmdir(marker);
        await rmdir(lock);
      } finally {
        await dir?.close();
      }
    };
  } finally {
    if (!acquired) await dir?.close();
  }
}

async function acquireLock(lock: string): Promise<Release> {
  const recover = await supportsRecovery(lock).catch(() => false);
  const deadline = performance.now() + LOCK_TIMEOUT_MS;
  while (true) {
    try {
      // eslint-disable-next-line no-await-in-loop -- Retry only after a competing writer.
      const release = await tryAcquire(lock, recover);
      if (release) return release;
    } catch (error) {
      // Another writer released the observed directory or claimed its marker.
      if (!hasCode(error, "ENOENT")) throw error;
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
  const release = await acquireLock(lock);
  let result: T;
  try {
    result = await update();
  } catch (error) {
    // Preserve the update error if releasing the lock also fails.
    await release().catch(() => {});
    throw error;
  }
  try {
    await release();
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
