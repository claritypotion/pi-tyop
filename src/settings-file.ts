import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { DEFAULT_DICTIONARY_IDS } from "./dictionary.ts";
import { readBoundedText, replaceTextFile } from "./file-io.ts";
import { hasCode, withFileLock, type LockReleaseNotice } from "./file-lock.ts";
import { DEFAULT_TYOP_SETTINGS, parseTyopSettings, type TyopSettings, type TyopSettingsChange, type TyopSettingsUpdate } from "./settings.ts";

const MAX_FILE_BYTES = 64 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });

async function readGlobal(path: string): Promise<TyopSettings> {
  const text = await readBoundedText(path, {
    maxBytes: MAX_FILE_BYTES,
    decoder: utf8,
    notRegularFile: "not a regular file",
    sizeError: () => new RangeError(`file exceeds ${MAX_FILE_BYTES} bytes`),
    mapOpenError: (error) => hasCode(error, "ELOOP")
      ? new Error("symbolic links are not supported", { cause: error })
      : error,
  });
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

/** Re-read under the lock so a stale panel cannot overwrite unrelated settings. */
export async function updateSettingsFile(path: string, change: TyopSettingsChange): Promise<TyopSettingsUpdate & LockReleaseNotice> {
  const target = resolve(path);
  try {
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    const { result, ...notice } = await withFileLock(target, async () => {
      const update = applyChange(await readGlobal(target), change);
      if (update.status === "saved") await replaceTextFile(target, () => `${JSON.stringify(update.settings, null, 2)}\n`);
      return update;
    });
    return { ...result, ...notice };
  } catch (error) {
    throw settingsFileError("write", path, error);
  }
}
