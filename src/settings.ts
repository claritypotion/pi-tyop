import { BUILTIN_DICTIONARY_IDS, DEFAULT_DICTIONARY_IDS, dictionaryName, isBuiltinDictionaryId, isDictionaryId } from "./dictionary.ts";

export type TyopSettings = {
  enabled: boolean;
  dictionaries: readonly string[];
  /** The Pi key that lists suggestions for the word at the cursor, or `NO_KEY`. */
  suggestionKey: string;
  suggestionPlace: SuggestionPlace;
};
export type TyopSettingsChange =
  | { kind: "enabled"; enabled: boolean }
  | { kind: "suggestion-key"; key: string }
  | { kind: "suggestion-place"; place: SuggestionPlace }
  | { kind: "dictionary"; id: string; enabled: boolean };

export type TyopSettingsUpdate = {
  settings: TyopSettings;
  status: "saved" | "unchanged" | "last-dictionary";
};

/**
 * Where the suggestion list shows: in a border of the editor, which adds no row, or on a row of its own
 * above or below the editor for as long as there is a list.
 */
export const SUGGESTION_PLACES = ["top-border", "bottom-border", "row-above", "row-below"] as const;
export type SuggestionPlace = typeof SUGGESTION_PLACES[number];

export const NO_KEY = "off";
/** Keys the settings panel offers. Any other Pi key can be written in tyop.json. */
export const SUGGESTION_KEYS: readonly string[] = ["ctrl+.", "alt+.", "ctrl+q", NO_KEY];
// Pi's key format, in any case: modifiers joined by "+", then a named key (f2, pageUp) or one symbol.
const KEY = /^(?:(?:ctrl|alt|shift|super)\+)*(?:[a-z0-9]+|[^\sa-z0-9])$/i;

export const DEFAULT_TYOP_SETTINGS: TyopSettings = {
  enabled: false, dictionaries: DEFAULT_DICTIONARY_IDS, suggestionKey: "ctrl+.", suggestionPlace: "top-border",
};

export function isSuggestionPlace(value: unknown): value is SuggestionPlace {
  return SUGGESTION_PLACES.some((place) => place === value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate the global tyop.json, filling in any omitted defaults. */
export function parseTyopSettings(value: unknown): TyopSettings {
  const defaults = DEFAULT_TYOP_SETTINGS;
  if (value === undefined) return defaults;
  if (!isRecord(value)) throw new Error("tyop must be an object");

  const { enabled, dictionaries, suggestionKey, suggestionPlace } = value;
  if (enabled !== undefined && typeof enabled !== "boolean") throw new Error("tyop.enabled must be true or false");
  if (suggestionKey !== undefined && (typeof suggestionKey !== "string" || !KEY.test(suggestionKey))) {
    throw new Error(`tyop.suggestionKey must be a Pi key such as ctrl+. or alt+c, or "${NO_KEY}"`);
  }
  if (suggestionPlace !== undefined && !isSuggestionPlace(suggestionPlace)) {
    throw new Error(`tyop.suggestionPlace must be one of ${SUGGESTION_PLACES.join(", ")}`);
  }
  const rest = {
    enabled: enabled ?? defaults.enabled,
    // Pi matches keys in any case; one spelling keeps comparisons simple.
    suggestionKey: suggestionKey?.toLowerCase() ?? defaults.suggestionKey,
    suggestionPlace: suggestionPlace ?? defaults.suggestionPlace,
  };
  if (dictionaries === undefined) return { ...rest, dictionaries: defaults.dictionaries };
  const ids: unknown[] = Array.isArray(dictionaries) ? [...dictionaries] : [];
  if (ids.length === 0 || !ids.every(isDictionaryId) || new Set(ids).size !== ids.length) {
    throw new Error("tyop.dictionaries must list dictionary names such as en-US, en-GB or de_DE, without duplicates");
  }
  return { ...rest, dictionaries: ids };
}

export function applySettingsChange(settings: TyopSettings, change: TyopSettingsChange): TyopSettingsUpdate {
  if (change.kind === "enabled") {
    if (settings.enabled === change.enabled) return { settings, status: "unchanged" };
    return { settings: { ...settings, enabled: change.enabled }, status: "saved" };
  }
  if (change.kind === "suggestion-key") {
    if (settings.suggestionKey === change.key) return { settings, status: "unchanged" };
    return { settings: { ...settings, suggestionKey: change.key }, status: "saved" };
  }
  if (change.kind === "suggestion-place") {
    if (settings.suggestionPlace === change.place) return { settings, status: "unchanged" };
    return { settings: { ...settings, suggestionPlace: change.place }, status: "saved" };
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
