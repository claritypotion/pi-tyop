import { resolve } from "node:path";
import { hasCode, type LockReleaseNotice } from "./file-lock.ts";
import { applySettingsChange, DEFAULT_TYOP_SETTINGS, parseTyopSettings, type TyopSettings, type TyopSettingsChange, type TyopSettingsUpdate } from "./settings.ts";
import { readTextFile, updateTextFile } from "./text-file.ts";

const utf8 = new TextDecoder("utf-8", { fatal: true });

function parse(text: string | undefined): TyopSettings {
  if (text === undefined) return DEFAULT_TYOP_SETTINGS;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error("invalid JSON", { cause: error });
  }
  return parseTyopSettings(value);
}

function settingsFileError(action: "read" | "write", path: string, cause: unknown): Error {
  const detail = hasCode(cause, "ELOOP") ? "symbolic links are not supported"
    : cause instanceof Error ? cause.message : String(cause);
  return new Error(`Cannot ${action} Tyop settings file ${path}: ${detail}`, { cause });
}

export async function readSettingsFile(path: string): Promise<TyopSettings> {
  try {
    return parse(await readTextFile(path, utf8));
  } catch (error) {
    throw settingsFileError("read", path, error);
  }
}

/** Apply the change to the file's current contents, so a stale panel cannot overwrite unrelated settings. */
export async function updateSettingsFile(path: string, change: TyopSettingsChange): Promise<TyopSettingsUpdate & LockReleaseNotice> {
  try {
    return await updateTextFile(resolve(path), utf8, (text) => {
      const result = applySettingsChange(parse(text), change);
      return result.status === "saved" ? { text: `${JSON.stringify(result.settings, null, 2)}\n`, result } : { result };
    });
  } catch (error) {
    throw settingsFileError("write", path, error);
  }
}
