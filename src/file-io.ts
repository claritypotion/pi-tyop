import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import type { TextDecoder } from "node:util";
import { hasCode } from "./file-lock.ts";

type BoundedReadOptions = {
  maxBytes: number;
  decoder: TextDecoder;
  notRegularFile: string;
  sizeError: () => RangeError;
  mapOpenError?: (error: unknown) => unknown;
};

export async function readBoundedText(path: string, options: BoundedReadOptions): Promise<string | undefined> {
  const { maxBytes, decoder, notRegularFile, sizeError, mapOpenError } = options;
  // Reject final-component symlinks (including dangling ones) and don't block on FIFOs.
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: unknown) => {
    if (hasCode(error, "ENOENT")) return undefined;
    throw mapOpenError ? mapOpenError(error) : error;
  });
  if (file === undefined) return undefined;
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error(notRegularFile);
    if (stat.size > maxBytes) throw sizeError();

    // Enforce the cap even if the file grows after stat().
    const bytes = Buffer.allocUnsafe(maxBytes + 1);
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

// Produce the text after exclusive open so serialization failures follow write cleanup.
export async function replaceTextFile(path: string, getText: () => string): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`;
  const file = await open(temp, "wx", 0o600);
  try {
    try {
      await file.writeFile(getText(), "utf8");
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
