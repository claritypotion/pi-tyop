import { DEFAULT_DICTIONARY_IDS, isBuiltinDictionaryId, type BuiltinDictionaryId } from "./dictionary.ts";

export type TyopSettings = {
  enabled: boolean;
  dictionaries: readonly BuiltinDictionaryId[];
};
export type TyopSettingsChange =
  | { kind: "enabled"; enabled: boolean }
  | { kind: "dictionary"; id: BuiltinDictionaryId; enabled: boolean };

export type TyopSettingsUpdate = {
  settings: TyopSettings;
  status: "saved" | "unchanged" | "last-dictionary";
};

type ParsedSettings = { settings: TyopSettings; warning?: string };

export const DEFAULT_TYOP_SETTINGS: TyopSettings = { enabled: false, dictionaries: DEFAULT_DICTIONARY_IDS };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate the global tyop.json, filling in any omitted defaults. */
export function parseTyopSettings(value: unknown): ParsedSettings {
  const defaults = DEFAULT_TYOP_SETTINGS;
  if (value === undefined) return { settings: defaults };
  if (!isRecord(value)) return { settings: defaults, warning: "tyop must be an object" };

  const { enabled, dictionaries } = value;
  if (enabled !== undefined && typeof enabled !== "boolean") {
    return { settings: defaults, warning: "tyop.enabled must be true or false" };
  }
  if (dictionaries === undefined) return { settings: { ...defaults, enabled: enabled ?? defaults.enabled } };
  const ids: unknown[] = Array.isArray(dictionaries) ? [...dictionaries] : [];
  if (ids.length === 0 || !ids.every(isBuiltinDictionaryId) || new Set(ids).size !== ids.length) {
    return { settings: defaults, warning: "tyop.dictionaries must list en-US, en-GB, or both without duplicates" };
  }
  return { settings: { enabled: enabled ?? defaults.enabled, dictionaries: ids } };
}

export function dictionaryLabel(ids: readonly BuiltinDictionaryId[]): string {
  if (ids.length > 1) return "US and British English";
  return ids[0] === "en-GB" ? "British English" : "US English";
}
