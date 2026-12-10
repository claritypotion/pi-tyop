import { parentPort } from "node:worker_threads";
import { loadDictionaries } from "./dictionary.ts";
import { normalizePersonalWord } from "./personal-word-file.ts";
import { scanMisspellings } from "./scan.ts";
import type { WorkerReply, WorkerRequest } from "./spell-worker-client.ts";
import { cacheVerdicts } from "./verdict-cache.ts";

if (!parentPort) throw new Error("Missing spell worker port");
const port = parentPort;
const send = (reply: WorkerReply) => port.postMessage(reply);
const measureScan = process.env.TYOP_BENCH_SCAN_TIMING === "1";
let correct: ((word: string) => boolean) | undefined;
let personal = new Set<string>();
let dictionaryChecks = 0;

async function load(ids: Extract<WorkerRequest, { type: "load" }>["ids"]) {
  const dictionaries = await loadDictionaries(ids);
  // The worker owns the set and its entire WASM instance lifetime. Terminating
  // the worker also releases its isolate if startup or a scan is interrupted.
  correct = cacheVerdicts((word) => {
    dictionaryChecks++;
    return dictionaries.correct(word);
  });
  send({ type: "ready" });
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
    });
    // Benchmark-only additive field. The client forwards result unchanged;
    // normal worker replies still have exactly the public ScanResult shape.
    const result = measureScan ? { ranges, dictionaryChecks, scanMs: performance.now() - start } : { ranges, dictionaryChecks };
    send({ type: "scanned", result });
  } catch {
    send({ type: "scan-failed" });
  }
});
