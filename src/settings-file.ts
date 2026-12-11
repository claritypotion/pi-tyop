import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { DEFAULT_DICTIONARY_IDS } from "./dictionary.ts";
import { hasCode, withFileLock, type LockReleaseNotice } from "./file-lock.ts";
import { DEFAULT_TYOP_SETTINGS, parseTyopSettings, type TyopSettings, type TyopSettingsChange, type TyopSettingsUpdate } from "./settings.ts";

const MAX_FILE_BYTES = 64 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });

async function readText(path: string): Promise<string | undefined> {
  // Refuse final-component symlinks and avoid blocking when opening a FIFO.
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: unknown) => {
    if (hasCode(error, "ENOENT")) return undefined;
    if (hasCode(error, "ELOOP")) throw new Error("symbolic links are not supported", { cause: error });
    throw error;
  });
  if (file === undefined) return undefined;
  try {
    const stat = await file.stat();
    if (!stat.isFile()) throw new Error("not a regular file");
    const tooLarge = () => new RangeError(`file exceeds ${MAX_FILE_BYTES} bytes`);
    if (stat.size > MAX_FILE_BYTES) throw tooLarge();

    // Enforce the limit even if the file grows after stat().
    const bytes = Buffer.allocUnsafe(MAX_FILE_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      // eslint-disable-next-line no-await-in-loop -- The next read depends on the previous byte count.
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, null);
      if (bytesRead === 0) return utf8.decode(bytes.subarray(0, length));
      length += bytesRead;
    }
    throw tooLarge();
  } finally {
    await file.close();
  }
}

async function readGlobal(path: string): Promise<TyopSettings> {
  const text = await readText(path);
  if (text === undefined) return DEFAULT_TYOP_SETTINGS;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error("invalid JSON", { cause: error });
  }
  const { settings, warning } = parseTyopSettings(value);
  if (warning !== undefined) throw new Error(warning);
  return settings;
}

function settingsFileError(action: "read" | "write", path: string, cause: unknown): Error {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new Error(`Cannot ${action} Tyop settings file ${path}: ${detail}`, { cause });
}

export async function readSettingsFile(path: string): Promise<TyopSettings> {
  try {
    return await readGlobal(path);
  } catch (error) {
    throw settingsFileError("read", path, error);
  }
}

function applyChange(settings: TyopSettings, change: TyopSettingsChange): TyopSettingsUpdate {
  if (change.kind === "enabled") {
    if (settings.enabled === change.enabled) return { settings, status: "unchanged" };
    return { settings: { ...settings, enabled: change.enabled }, status: "saved" };
  }
  const selected = new Set(settings.dictionaries);
  if (selected.has(change.id) === change.enabled) return { settings, status: "unchanged" };
  if (change.enabled) selected.add(change.id);
  else selected.delete(change.id);
  if (selected.size === 0) return { settings, status: "last-dictionary" };
  const dictionaries = DEFAULT_DICTIONARY_IDS.filter((id) => selected.has(id));
  return { settings: { ...settings, dictionaries }, status: "saved" };
}

async function replaceFile(path: string, settings: TyopSettings): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`;
  const file = await open(temp, "wx", 0o600);
  try {
    try {
      await file.writeFile(`${JSON.stringify(settings, null, 2)}\n`, "utf8");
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

/** Re-read under the lock so a stale panel cannot overwrite unrelated settings. */
export async function updateSettingsFile(path: string, change: TyopSettingsChange): Promise<TyopSettingsUpdate & LockReleaseNotice> {
  const target = resolve(path);
  try {
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    const { result, ...notice } = await withFileLock(target, async () => {
      const update = applyChange(await readGlobal(target), change);
      if (update.status === "saved") await replaceFile(target, update.settings);
      return update;
    });
    return { ...result, ...notice };
  } catch (error) {
    throw settingsFileError("write", path, error);
  }
}
