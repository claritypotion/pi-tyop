import { readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { readDictionary } from "./dictionary-encoding.ts";
import { DictionarySet } from "./dictionary-set.ts";
import { loadHunspellWasm, type DictionaryFiles, type HunspellChecker } from "./hunspell-wasm.ts";
import { findSystemDictionary, isSystemDictionaryId } from "./system-dictionaries.ts";

/** `letters` marks the non-ASCII UTF-16 code units a pack can spell; English packs have none. */
export type LoadedDictionary = HunspellChecker & { letters?: Uint8Array };

const builtinPacks = {
  "en-US": { stem: "en_US", name: "US English" },
  "en-GB": { stem: "en_GB-ise", name: "British English" },
} as const;
const builtinDirectory = new URL("../assets/dictionaries/", import.meta.url);
const wasmDirectory = fileURLToPath(new URL("../assets/hunspell-wasm/", import.meta.url));
const MAX_SYSTEM_FILE_BYTES = 64 * 1024 * 1024;

export type BuiltinDictionaryId = keyof typeof builtinPacks;
/** Every bundled pack, in the order they are listed and checked. */
export const BUILTIN_DICTIONARY_IDS: readonly BuiltinDictionaryId[] = Object.keys(builtinPacks).filter(isBuiltinDictionaryId);
export const DEFAULT_DICTIONARY_IDS = ["en-US", "en-GB"] as const satisfies readonly BuiltinDictionaryId[];

const languageNames = new Intl.DisplayNames(["en"], { type: "language" });

/** "German (Germany)" for a system dictionary called `de_DE` or `de_DE_frami`; its own name if that is not a known locale. */
export function dictionaryName(id: string): string {
  if (isBuiltinDictionaryId(id)) return builtinPacks[id].name;
  try {
    const locale = new Intl.Locale(id.replaceAll("_", "-"));
    const known = languageNames.of(locale.language) !== locale.language;
    const tag = [locale.language, locale.script, locale.region].filter(Boolean).join("-");
    return (known ? languageNames.of(tag) : undefined) ?? id;
  } catch {
    return id;
  }
}

export function isBuiltinDictionaryId(value: unknown): value is BuiltinDictionaryId {
  return typeof value === "string" && Object.hasOwn(builtinPacks, value);
}

/** A bundled pack, or the file stem of a Hunspell pair installed on this machine. */
export function isDictionaryId(value: unknown): value is string {
  return isBuiltinDictionaryId(value) || isSystemDictionaryId(value);
}

export async function readBuiltinDictionaryFiles(id: BuiltinDictionaryId): Promise<DictionaryFiles> {
  const { stem } = builtinPacks[id];
  const [aff, dic] = await Promise.all([
    readFile(new URL(`${stem}.aff`, builtinDirectory)),
    readFile(new URL(`${stem}.dic`, builtinDirectory)),
  ]);
  return { aff, dic };
}

async function readSystemFile(path: string): Promise<Uint8Array> {
  if ((await stat(path)).size > MAX_SYSTEM_FILE_BYTES) throw new RangeError(`Dictionary file is too large: ${path}`);
  return readFile(path);
}

export async function loadDictionary(id: string): Promise<LoadedDictionary> {
  if (isBuiltinDictionaryId(id)) return loadHunspellWasm(wasmDirectory, await readBuiltinDictionaryFiles(id));
  const found = await findSystemDictionary(id);
  if (!found) throw new Error("Not installed");
  const [aff, dic] = await Promise.all([readSystemFile(found.aff), readSystemFile(found.dic)]);
  const { files, encoding, letters } = readDictionary({ aff, dic });
  return Object.assign(await loadHunspellWasm(wasmDirectory, files, encoding), { letters });
}

export type SkippedDictionary = { id: string; reason: string };

/** Load every pack that can be loaded and say why the others were skipped. Fails only if none loads. */
export async function loadDictionaries(
  ids: readonly string[],
  load: (id: string) => Promise<LoadedDictionary> = loadDictionary,
): Promise<{ dictionaries: DictionarySet; skipped: SkippedDictionary[] }> {
  const selected = [...ids];
  if (!selected.every(isDictionaryId)) throw new Error("Unknown dictionary ID");
  if (new Set(selected).size !== selected.length) throw new Error("Duplicate dictionary IDs");
  const dictionaries = new DictionarySet();
  const skipped: SkippedDictionary[] = [];
  for (const id of selected) {
    try {
      // eslint-disable-next-line no-await-in-loop -- Take ownership of each pack before starting the next load.
      dictionaries.add(id, await load(id));
    } catch (error) {
      skipped.push({ id, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  const [first] = skipped;
  if (first && skipped.length === selected.length) throw new Error(`Could not load ${first.id}: ${first.reason}`);
  return { dictionaries, skipped };
}
