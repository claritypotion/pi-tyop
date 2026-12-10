import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { DictionarySet } from "./dictionary-set.ts";
import { loadHunspellWasm } from "./hunspell-wasm.ts";

export type Dictionary = {
  correct(word: string): boolean;
  suggest(word: string): string[];
};

export type DisposableDictionary = Dictionary & { dispose(): void };
export type DictionaryFiles = { aff: Uint8Array; dic: Uint8Array };

const builtinPacks = {
  "en-US": "en_US",
  "en-GB": "en_GB-ise",
} as const;
const builtinDirectory = new URL("../assets/dictionaries/", import.meta.url);
const wasmDirectory = fileURLToPath(new URL("../assets/hunspell-wasm/", import.meta.url));

export type BuiltinDictionaryId = keyof typeof builtinPacks;
export const DEFAULT_DICTIONARY_IDS = ["en-US", "en-GB"] as const satisfies readonly BuiltinDictionaryId[];

export function isBuiltinDictionaryId(value: unknown): value is BuiltinDictionaryId {
  return typeof value === "string" && Object.hasOwn(builtinPacks, value);
}

export async function readBuiltinDictionaryFiles(id: BuiltinDictionaryId): Promise<DictionaryFiles> {
  const stem = builtinPacks[id];
  const [aff, dic] = await Promise.all([
    readFile(new URL(`${stem}.aff`, builtinDirectory)),
    readFile(new URL(`${stem}.dic`, builtinDirectory)),
  ]);
  return { aff, dic };
}

export async function loadDictionary(id: BuiltinDictionaryId): Promise<DisposableDictionary> {
  return loadHunspellWasm(wasmDirectory, await readBuiltinDictionaryFiles(id));
}

export async function loadDictionaries(
  ids: readonly BuiltinDictionaryId[] = DEFAULT_DICTIONARY_IDS,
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
