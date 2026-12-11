import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import type { TextDecoder } from "node:util";
import { hasCode, withFileLock, type LockReleaseNotice } from "./file-lock.ts";

const MAX_FILE_BYTES = 64 * 1024;

function sizeError(): RangeError {
  return new RangeError(`file exceeds ${MAX_FILE_BYTES} bytes`);
}

/** Read one of Tyop's small private files. Undefined means it does not exist. */
export async function readTextFile(path: string, decoder: TextDecoder): Promise<string | undefined> {
  // Reject final-component symlinks (including dangling ones) and don't block on FIFOs.
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: unknown) => {
    if (hasCode(error, "ENOENT")) return undefined;
    throw error;
  });
  if (file === undefined) return undefined;
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("not a regular file");
    if (stat.size > MAX_FILE_BYTES) throw sizeError();

    // Enforce the cap even if the file grows after stat().
    const bytes = Buffer.allocUnsafe(MAX_FILE_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      // eslint-disable-next-line no-await-in-loop -- The next read depends on this one's byte count.
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);
      if (bytesRead === 0) return decoder.decode(bytes.subarray(0, length));
      length += bytesRead;
    }
    throw sizeError();
  } finally {
    await file.close();
  }
}

async function replaceTextFile(path: string, text: string): Promise<void> {
  if (Buffer.byteLength(text, "utf8") > MAX_FILE_BYTES) throw sizeError();
  const temp = `${path}.${randomUUID()}.tmp`;
  const file = await open(temp, "wx", 0o600);
  try {
    try {
      await file.writeFile(text, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

/**
 * Re-read the file under its lock, so writers in other Pi processes are not
 * overwritten. `change` returns the replacement text, or none to leave the file alone.
 */
export async function updateTextFile<T extends object>(
  path: string, decoder: TextDecoder, change: (text: string | undefined) => { text?: string; result: T },
): Promise<T & LockReleaseNotice> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const { result, ...notice } = await withFileLock(path, async () => {
    const next = change(await readTextFile(path, decoder));
    if (next.text !== undefined) await replaceTextFile(path, next.text);
    return next.result;
  });
  return { ...result, ...notice };
}
