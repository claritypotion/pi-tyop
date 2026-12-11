import { parentPort } from "node:worker_threads";
import { isBuiltinDictionaryId, loadDictionaries } from "./dictionary.ts";
import { scanMisspellings } from "./scan.ts";
import type { WorkerReply, WorkerRequest } from "./spell-worker-client.ts";
import { findSystemDictionary } from "./system-dictionaries.ts";
import { cacheVerdicts } from "./verdict-cache.ts";
import { normalizePersonalWord } from "./word.ts";

if (!parentPort) throw new Error("Missing spell worker port");
const port = parentPort;
const send = (reply: WorkerReply) => port.postMessage(reply);
const measureScan = process.env.TYOP_BENCH_SCAN_TIMING === "1";
let correct: ((word: string) => boolean) | undefined;
let personal = new Set<string>();
let letters: Uint8Array | undefined;
let dictionaryChecks = 0;

async function load(ids: Extract<WorkerRequest, { type: "load" }>["ids"]) {
  // A selected system dictionary can be uninstalled; check with the rest.
  const located = await Promise.all(ids.map(async (id) => isBuiltinDictionaryId(id) || await findSystemDictionary(id) !== undefined));
  const missing = ids.filter((_, index) => !located[index]);
  if (missing.length === ids.length) throw new Error("No selected dictionary is installed");
  const dictionaries = await loadDictionaries(ids.filter((_, index) => located[index]));
  letters = dictionaries.letters;
  // The worker owns the set and its entire WASM instance lifetime. Terminating
  // the worker also releases its isolate if startup or a scan is interrupted.
  correct = cacheVerdicts((word) => {
    dictionaryChecks++;
    return dictionaries.correct(word);
  });
  send({ type: "ready", missing });
}

port.on("message", (request: WorkerRequest) => {
  if (request.type === "load") {
    void load(request.ids).catch(() => send({ type: "load-failed" }));
    return;
  }
  if (request.personal) personal = new Set(request.personal.words);
  const dictionary = correct;
  if (!dictionary) throw new Error("Spell worker not loaded");
  dictionaryChecks = 0;
  try {
    const start = measureScan ? performance.now() : 0;
    const ranges = scanMisspellings(request.sample, (word) => {
      const normalized = normalizePersonalWord(word);
      return (normalized !== undefined && personal.has(normalized)) || dictionary(word);
    }, letters);
    // Benchmark-only additive field. The client forwards result unchanged;
    // normal worker replies still have exactly the public ScanResult shape.
    const result = measureScan ? { ranges, dictionaryChecks, scanMs: performance.now() - start } : { ranges, dictionaryChecks };
    send({ type: "scanned", result });
  } catch {
    send({ type: "scan-failed" });
  }
});
