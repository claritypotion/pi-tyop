import { BUILTIN_DICTIONARY_IDS, DEFAULT_DICTIONARY_IDS, dictionaryName, isBuiltinDictionaryId, isDictionaryId } from "./dictionary.ts";

export type TyopSettings = {
  enabled: boolean;
  dictionaries: readonly string[];
};
export type TyopSettingsChange =
  | { kind: "enabled"; enabled: boolean }
  | { kind: "dictionary"; id: string; enabled: boolean };

export type TyopSettingsUpdate = {
  settings: TyopSettings;
  status: "saved" | "unchanged" | "last-dictionary";
};

export const DEFAULT_TYOP_SETTINGS: TyopSettings = { enabled: false, dictionaries: DEFAULT_DICTIONARY_IDS };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate the global tyop.json, filling in any omitted defaults. */
export function parseTyopSettings(value: unknown): TyopSettings {
  const defaults = DEFAULT_TYOP_SETTINGS;
  if (value === undefined) return defaults;
  if (!isRecord(value)) throw new Error("tyop must be an object");

  const { enabled, dictionaries } = value;
  if (enabled !== undefined && typeof enabled !== "boolean") throw new Error("tyop.enabled must be true or false");
  if (dictionaries === undefined) return { ...defaults, enabled: enabled ?? defaults.enabled };
  const ids: unknown[] = Array.isArray(dictionaries) ? [...dictionaries] : [];
  if (ids.length === 0 || !ids.every(isDictionaryId) || new Set(ids).size !== ids.length) {
    throw new Error("tyop.dictionaries must list dictionary names such as en-US, en-GB or de_DE, without duplicates");
  }
  return { enabled: enabled ?? defaults.enabled, dictionaries: ids };
}

export function applySettingsChange(settings: TyopSettings, change: TyopSettingsChange): TyopSettingsUpdate {
  if (change.kind === "enabled") {
    if (settings.enabled === change.enabled) return { settings, status: "unchanged" };
    return { settings: { ...settings, enabled: change.enabled }, status: "saved" };
  }
  const selected = new Set(settings.dictionaries);
  if (selected.has(change.id) === change.enabled) return { settings, status: "unchanged" };
  if (change.enabled) selected.add(change.id);
  else selected.delete(change.id);
  if (selected.size === 0) return { settings, status: "last-dictionary" };
  const dictionaries = orderDictionaries(selected);
  return { settings: { ...settings, dictionaries }, status: "saved" };
}

/** Bundled packs first, in their listed order, then system dictionaries by name. */
function orderDictionaries(ids: Iterable<string>): string[] {
  const selected = new Set(ids);
  const builtin = BUILTIN_DICTIONARY_IDS.filter((id) => selected.delete(id));
  return [...builtin, ...[...selected].toSorted()];
}

/** Short enough for a settings row: up to two names, else a count. */
export function dictionaryLabel(ids: readonly string[]): string {
  const english = BUILTIN_DICTIONARY_IDS.every((id) => ids.includes(id));
  const names = english
    ? ["US and British English", ...ids.filter((id) => !isBuiltinDictionaryId(id)).map(dictionaryName)]
    : ids.map(dictionaryName);
  return names.length > 2 ? `${ids.length} dictionaries` : names.join(", ");
}
