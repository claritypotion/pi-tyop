import { isUtf8 } from "node:buffer";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export type DictionaryFiles = { aff: Uint8Array; dic: Uint8Array };
export type HunspellChecker = {
  correct(word: string): boolean;
  suggest(word: string): string[];
  dispose(): void;
};

type HunspellModule = {
  FS: { writeFile(path: string, bytes: Uint8Array): void; unlink(path: string): void };
  _malloc(size: number): number;
  _free(pointer: number): void;
  _Hunspell_create(aff: number, dic: number): number;
  _Hunspell_destroy(handle: number): void;
  _Hunspell_spell(handle: number, word: number): number;
  _Hunspell_suggest(handle: number, list: number, word: number): number;
  _Hunspell_free_list(handle: number, list: number, count: number): void;
  lengthBytesUTF8(text: string): number;
  stringToUTF8(text: string, pointer: number, maxBytes: number): void;
  UTF8ToString(pointer: number): string;
  getValue(pointer: number, type: "i32"): number;
};

type Factory = (options: { wasmBinary: Uint8Array }) => Promise<HunspellModule>;

// The loader and ABI are produced together by scripts/build-hunspell-wasm.sh.
function hasFactory(value: unknown): value is { default: Factory } {
  return value !== null && typeof value === "object" && "default" in value && typeof value.default === "function";
}

function withAllocation<T>(wasm: HunspellModule, size: number, run: (ptr: number) => T): T {
  const ptr = wasm._malloc(size);
  if (!ptr) throw new Error("Hunspell WASM allocation failed");
  try {
    return run(ptr);
  } finally {
    wasm._free(ptr);
  }
}

function withString<T>(wasm: HunspellModule, text: string, run: (ptr: number) => T): T {
  const size = wasm.lengthBytesUTF8(text) + 1;
  return withAllocation(wasm, size, (ptr) => {
    wasm.stringToUTF8(text, ptr, size);
    return run(ptr);
  });
}

/** Each checker owns a WASM instance and can release its memory independently. */
export async function loadHunspellWasm(artifactDir: string, files: DictionaryFiles): Promise<HunspellChecker> {
  const affText = new TextDecoder("utf-8", { fatal: true }).decode(files.aff);
  if (!/^SET[ \t]+UTF-8[ \t]*\r?$/im.test(affText)) throw new Error("Hunspell WASM requires a UTF-8 dictionary");
  if (!isUtf8(files.dic)) throw new TypeError("Hunspell dictionary data is not valid UTF-8");

  const loaderUrl = pathToFileURL(join(artifactDir, "hunspell.mjs"));
  const imported: unknown = await import(loaderUrl.href);
  if (!hasFactory(imported)) throw new Error("Invalid Hunspell WASM loader");
  const wasm = await imported.default({ wasmBinary: await readFile(join(artifactDir, "hunspell.wasm")) });
  const aff = "/dictionary.aff";
  const dic = "/dictionary.dic";
  const mounted: string[] = [];
  let handle: number;
  try {
    for (const [path, bytes] of [[aff, files.aff], [dic, files.dic]] as const) {
      wasm.FS.writeFile(path, bytes);
      mounted.push(path);
    }
    handle = withString(wasm, aff, (affPtr) =>
      withString(wasm, dic, (dicPtr) => wasm._Hunspell_create(affPtr, dicPtr)));
    if (!handle) throw new Error("Hunspell failed to open the dictionary");
  } catch (error) {
    for (const path of mounted) wasm.FS.unlink(path);
    throw error;
  }

  return ownedChecker({ instance: { wasm, handle } }, mounted);
}

type CheckerState = { instance: { wasm: HunspellModule; handle: number } | undefined };

function ownedChecker(state: CheckerState, mounted: string[]): HunspellChecker {
  const open = () => {
    if (!state.instance) throw new Error("Hunspell checker is disposed");
    return state.instance;
  };

  return {
    correct(word) {
      const { wasm: module, handle: active } = open();
      return !word.includes("\0") && withString(module, word, (ptr) => module._Hunspell_spell(active, ptr) !== 0);
    },
    suggest(word) {
      const { wasm: module, handle: active } = open();
      if (word.includes("\0")) return [];
      // This is the wasm32 address of the char** list returned by Hunspell.
      const pointerSize = 4;
      return withString(module, word, (wordPtr) => withAllocation(module, pointerSize, (listPtr) => {
        const count = module._Hunspell_suggest(active, listPtr, wordPtr);
        if (count <= 0) return [];
        try {
          const list = module.getValue(listPtr, "i32");
          return Array.from({ length: count }, (_, i) =>
            module.UTF8ToString(module.getValue(list + i * pointerSize, "i32")));
        } finally {
          module._Hunspell_free_list(active, listPtr, count);
        }
      }));
    },
    dispose() {
      if (!state.instance) return;
      const { wasm: module, handle: active } = state.instance;
      // Drop our reference to linear memory even if the caller keeps this object.
      state.instance = undefined;
      try {
        module._Hunspell_destroy(active);
      } finally {
        for (const path of mounted) module.FS.unlink(path);
      }
    },
  };
}
