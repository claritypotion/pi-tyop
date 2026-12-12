import { isUtf8 } from "node:buffer";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export type DictionaryFiles = { aff: Uint8Array; dic: Uint8Array };
/** How words reach a dictionary that is not UTF-8: `encode` returns undefined for a word it cannot spell. */
export type WordEncoding = { encode(word: string): Uint8Array | undefined; decode(bytes: Uint8Array): string };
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
  getValue(pointer: number, type: "i32"): number;
};

// Node provides WebAssembly, but its types are in TypeScript's DOM library, which is not loaded here.
type WasmMemory = { readonly buffer: ArrayBuffer };
type WasmInstance = { readonly exports: Record<string, unknown> };
declare const WebAssembly: {
  compile(bytes: Uint8Array): Promise<object>;
  Instance: new (module: object, imports: object) => WasmInstance;
  Memory: new () => WasmMemory;
};
type Wasm = HunspellModule & { memory: WasmMemory };

type Factory = (options: {
  instantiateWasm(imports: object, receive: (instance: WasmInstance, module: object) => void): object;
}) => Promise<HunspellModule>;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();
const utf8: WordEncoding = { encode: (word) => utf8Encoder.encode(word), decode: (bytes) => utf8Decoder.decode(bytes) };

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

/** Pass `bytes` as a C string. The view is made after allocating, which may grow the memory. */
function withBytes<T>(wasm: Wasm, bytes: Uint8Array, run: (ptr: number) => T): T {
  return withAllocation(wasm, bytes.length + 1, (ptr) => {
    const target = new Uint8Array(wasm.memory.buffer, ptr, bytes.length + 1);
    target.set(bytes);
    target[bytes.length] = 0;
    return run(ptr);
  });
}

function cString(wasm: Wasm, ptr: number): Uint8Array {
  const memory = new Uint8Array(wasm.memory.buffer);
  return memory.slice(ptr, memory.indexOf(0, ptr));
}

/**
 * Each checker owns a WASM instance and can release its memory independently.
 * Hunspell reads the files as they are: a dictionary that is not UTF-8 needs its `encoding`.
 */
export async function loadHunspellWasm(artifactDir: string, files: DictionaryFiles, encoding?: WordEncoding): Promise<HunspellChecker> {
  if (!encoding) {
    const affText = new TextDecoder("utf-8", { fatal: true }).decode(files.aff);
    if (!/^SET[ \t]+UTF-8[ \t]*\r?$/im.test(affText)) throw new Error("Hunspell WASM requires a UTF-8 dictionary");
    if (!isUtf8(files.dic)) throw new TypeError("Hunspell dictionary data is not valid UTF-8");
  }

  const loaderUrl = pathToFileURL(join(artifactDir, "hunspell.mjs"));
  const imported: unknown = await import(loaderUrl.href);
  if (!hasFactory(imported)) throw new Error("Invalid Hunspell WASM loader");
  const compiled = await WebAssembly.compile(await readFile(join(artifactDir, "hunspell.wasm")));
  let memory: WasmMemory | undefined;
  // The loader exports no way to write raw bytes, so instantiate through
  // Emscripten's `instantiateWasm` hook and keep the instance's memory.
  const module = await imported.default({
    instantiateWasm(imports, receive) {
      const instance = new WebAssembly.Instance(compiled, imports);
      memory = Object.values(instance.exports).find((value) => value instanceof WebAssembly.Memory);
      receive(instance, compiled);
      return instance.exports;
    },
  });
  if (!memory) throw new Error("Invalid Hunspell WASM loader");
  const wasm: Wasm = Object.assign(module, { memory });
  const aff = "/dictionary.aff";
  const dic = "/dictionary.dic";
  const mounted: string[] = [];
  let handle: number;
  try {
    for (const [path, bytes] of [[aff, files.aff], [dic, files.dic]] as const) {
      wasm.FS.writeFile(path, bytes);
      mounted.push(path);
    }
    handle = withBytes(wasm, utf8Encoder.encode(aff), (affPtr) =>
      withBytes(wasm, utf8Encoder.encode(dic), (dicPtr) => wasm._Hunspell_create(affPtr, dicPtr)));
    if (!handle) throw new Error("Hunspell failed to open the dictionary");
  } finally {
    // Hunspell reads both files while it is created and never opens them again. The file system
    // keeps their bytes alive, so let go of them now and not when the checker is disposed.
    for (const path of mounted) wasm.FS.unlink(path);
  }

  return ownedChecker({ instance: { wasm, handle } }, encoding ?? utf8);
}

type CheckerState = { instance: { wasm: Wasm; handle: number } | undefined };

function ownedChecker(state: CheckerState, encoding: WordEncoding): HunspellChecker {
  const open = () => {
    if (!state.instance) throw new Error("Hunspell checker is disposed");
    return state.instance;
  };

  return {
    correct(word) {
      const { wasm: module, handle: active } = open();
      const bytes = word.includes("\0") ? undefined : encoding.encode(word);
      return bytes !== undefined && withBytes(module, bytes, (ptr) => module._Hunspell_spell(active, ptr) !== 0);
    },
    suggest(word) {
      const { wasm: module, handle: active } = open();
      const bytes = word.includes("\0") ? undefined : encoding.encode(word);
      if (bytes === undefined) return [];
      // This is the wasm32 address of the char** list returned by Hunspell.
      const pointerSize = 4;
      return withBytes(module, bytes, (wordPtr) => withAllocation(module, pointerSize, (listPtr) => {
        const count = module._Hunspell_suggest(active, listPtr, wordPtr);
        if (count <= 0) return [];
        try {
          const list = module.getValue(listPtr, "i32");
          return Array.from({ length: count }, (_, i) =>
            encoding.decode(cString(module, module.getValue(list + i * pointerSize, "i32"))));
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
      module._Hunspell_destroy(active);
    },
  };
}
