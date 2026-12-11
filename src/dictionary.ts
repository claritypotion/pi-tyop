import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { DictionarySet } from "./dictionary-set.ts";
import { loadHunspellWasm, type DictionaryFiles, type HunspellChecker } from "./hunspell-wasm.ts";

const builtinPacks = {
  "en-US": { stem: "en_US", name: "US English" },
  "en-GB": { stem: "en_GB-ise", name: "British English" },
} as const;
const builtinDirectory = new URL("../assets/dictionaries/", import.meta.url);
const wasmDirectory = fileURLToPath(new URL("../assets/hunspell-wasm/", import.meta.url));

export type BuiltinDictionaryId = keyof typeof builtinPacks;
/** Every bundled pack, in the order they are listed and checked. */
export const BUILTIN_DICTIONARY_IDS: readonly BuiltinDictionaryId[] = Object.keys(builtinPacks).filter(isBuiltinDictionaryId);
export const DEFAULT_DICTIONARY_IDS = ["en-US", "en-GB"] as const satisfies readonly BuiltinDictionaryId[];

export function dictionaryName(id: BuiltinDictionaryId): string {
  return builtinPacks[id].name;
}

export function isBuiltinDictionaryId(value: unknown): value is BuiltinDictionaryId {
  return typeof value === "string" && Object.hasOwn(builtinPacks, value);
}

export async function readBuiltinDictionaryFiles(id: BuiltinDictionaryId): Promise<DictionaryFiles> {
  const { stem } = builtinPacks[id];
  const [aff, dic] = await Promise.all([
    readFile(new URL(`${stem}.aff`, builtinDirectory)),
    readFile(new URL(`${stem}.dic`, builtinDirectory)),
  ]);
  return { aff, dic };
}

export async function loadDictionary(id: BuiltinDictionaryId): Promise<HunspellChecker> {
  return loadHunspellWasm(wasmDirectory, await readBuiltinDictionaryFiles(id));
}

export async function loadDictionaries(
  ids: readonly BuiltinDictionaryId[],
  load = loadDictionary,
): Promise<DictionarySet> {
  const selected = [...ids];
  if (!selected.every(isBuiltinDictionaryId)) throw new Error("Unknown English dictionary ID");
  if (new Set(selected).size !== selected.length) throw new Error("Duplicate dictionary IDs");
  const dictionaries = new DictionarySet();
  try {
    // eslint-disable-next-line no-await-in-loop -- At most two packs; take ownership before starting the next load.
    for (const id of selected) dictionaries.add(id, await load(id));
    return dictionaries;
  } catch (error) {
    dictionaries.dispose();
    throw error;
  }
}
