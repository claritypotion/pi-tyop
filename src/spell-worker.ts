import { parentPort } from "node:worker_threads";
import { loadDictionaries } from "./dictionary.ts";
import { misspellingAt, scanMisspellings } from "./scan.ts";
import type { Suggestion, WorkerReply, WorkerRequest } from "./spell-worker-client.ts";
import { cacheVerdicts } from "./verdict-cache.ts";
import { normalizePersonalWord } from "./word.ts";

if (!parentPort) throw new Error("Missing spell worker port");
const port = parentPort;
const send = (reply: WorkerReply) => port.postMessage(reply);
const measureScan = process.env.TYOP_BENCH_SCAN_TIMING === "1";
let correct: ((word: string) => boolean) | undefined;
let suggest: ((word: string) => string[]) | undefined;
let personal = new Set<string>();
let letters: Uint8Array | undefined;
let dictionaryChecks = 0;

async function load(ids: Extract<WorkerRequest, { type: "load" }>["ids"]) {
  const { dictionaries, skipped } = await loadDictionaries(ids);
  letters = dictionaries.letters;
  // The worker owns the set and its entire WASM instance lifetime. Terminating
  // the worker also releases its isolate if startup or a scan is interrupted.
  correct = cacheVerdicts((word) => {
    dictionaryChecks++;
    return dictionaries.correct(word);
  });
  suggest = (word) => dictionaries.suggest(word);
  send({ type: "ready", skipped });
}

function suggestionAt(sample: string, offset: number, accepts: (word: string) => boolean): Suggestion | undefined {
  const found = misspellingAt(sample, offset, accepts, letters);
  if (!found || !suggest) return undefined;
  return { start: found.start, end: found.end, words: suggest(found.word) };
}

port.on("message", (request: WorkerRequest) => {
  if (request.type === "load") {
    void load(request.ids).catch(() => send({ type: "load-failed" }));
    return;
  }
  if (request.personal) personal = new Set(request.personal.words);
  const dictionary = correct;
  if (!dictionary) throw new Error("Spell worker not loaded");
  const accepts = (word: string) => {
    const normalized = normalizePersonalWord(word);
    return (normalized !== undefined && personal.has(normalized)) || dictionary(word);
  };
  if (request.type === "suggest") {
    try {
      send({ type: "suggested", suggestion: suggestionAt(request.sample, request.offset, accepts) });
    } catch {
      send({ type: "suggest-failed" });
    }
    return;
  }
  dictionaryChecks = 0;
  try {
    const start = measureScan ? performance.now() : 0;
    const ranges = scanMisspellings(request.sample, accepts, letters);
    // Benchmark-only additive field. The client forwards result unchanged;
    // normal worker replies still have exactly the public ScanResult shape.
    const result = measureScan ? { ranges, dictionaryChecks, scanMs: performance.now() - start } : { ranges, dictionaryChecks };
    send({ type: "scanned", result });
  } catch {
    send({ type: "scan-failed" });
  }
});
