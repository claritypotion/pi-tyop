import { Worker } from "node:worker_threads";
import type { SkippedDictionary } from "./dictionary.ts";
import type { PersonalSnapshot } from "./personal-words.ts";
import type { Range } from "./scan.ts";

export type ScanResult = { ranges: readonly Range[]; dictionaryChecks: number };
/** The misspelling at an offset of the sample, and what could replace it, best first. */
export type Suggestion = Range & { words: readonly string[] };
export type WorkerRequest =
  | { type: "load"; ids: readonly string[] }
  | { type: "scan"; sample: string; personal: PersonalSnapshot | undefined }
  | { type: "suggest"; sample: string; offset: number; personal: PersonalSnapshot | undefined };
export type WorkerReply =
  | { type: "ready"; skipped?: readonly SkippedDictionary[] }
  | { type: "load-failed" }
  | { type: "scanned"; result: ScanResult }
  | { type: "scan-failed" }
  | { type: "suggested"; suggestion: Suggestion | undefined }
  | { type: "suggest-failed" };

export type AsyncDictionary = {
  ids: readonly string[];
  /** Selected dictionaries that could not be loaded, and so are not checked. */
  skipped?: readonly SkippedDictionary[];
  scan(sample: string, personal: PersonalSnapshot): Promise<ScanResult>;
  /** Undefined when no misspelling contains `offset`. A request can overlap a scan, not another request. */
  suggest(sample: string, offset: number, personal: PersonalSnapshot): Promise<Suggestion | undefined>;
  dispose(): void;
  /** True once the worker has died. Only a checker with no owner yet needs to be asked. */
  readonly failed: boolean;
  /** Register the owner's callback for an unexpected failure, including when idle. */
  onFailure(listener: () => void): void;
};

type WorkerPort = Pick<Worker, "postMessage" | "ref" | "unref" | "terminate"> & {
  on(event: "message", listener: (reply: WorkerReply) => void): unknown;
  on(event: "error" | "messageerror", listener: (error: Error) => void): unknown;
  on(event: "exit", listener: (code: number) => void): unknown;
};

const LOAD_TIMEOUT_MS = 15_000;
/** For one scan or one suggestion request. */
const REPLY_TIMEOUT_MS = 3_000;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

export async function loadSpellWorker(ids: readonly string[], signal?: AbortSignal): Promise<AsyncDictionary> {
  signal?.throwIfAborted();
  // Suppress the bootstrap's type-strip API warning in this worker only. Raw
  // worker stderr on a Pi terminal can corrupt its drawn frame.
  const worker = new Worker(new URL("./spell-worker-bootstrap.mjs", import.meta.url), {
    execArgv: ["--disable-warning=ExperimentalWarning"],
  });
  return connectSpellWorker(worker, ids, signal);
}

/** Run the single-flight RPC protocol on a dedicated worker. */
export async function connectSpellWorker(worker: WorkerPort, ids: readonly string[], signal?: AbortSignal): Promise<AsyncDictionary> {
  let failed = false;
  let stopped = false;
  let onFailure: (() => void) | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let personal: PersonalSnapshot | undefined;
  let loading: ReturnType<typeof deferred<void>> | undefined = deferred<void>();
  let scanning: ReturnType<typeof deferred<ScanResult>> | undefined;
  let suggesting: ReturnType<typeof deferred<Suggestion | undefined>> | undefined;
  let suggestDeadline: ReturnType<typeof setTimeout> | undefined;
  let skipped: readonly SkippedDictionary[] = [];
  const ready = loading.promise;

  function stop(error: Error) {
    if (stopped) return;
    stopped = true;
    onFailure = undefined;
    clearTimeout(deadline);
    signal?.removeEventListener("abort", cancel);
    loading?.reject(error);
    loading = undefined;
    scanning?.reject(error);
    scanning = undefined;
    clearTimeout(suggestDeadline);
    suggesting?.reject(error);
    suggesting = undefined;
    void worker.terminate().catch(() => {});
  }
  function cancel() { stop(new Error("Spell worker cancelled")); }
  function crashed(error: Error) {
    if (stopped) return;
    failed = true;
    const notifyOwner = onFailure;
    stop(error);
    try { notifyOwner?.(); } catch { /* A host redraw failure must not escape the worker event. */ }
  }
  worker.on("error", crashed);
  worker.on("messageerror", crashed);
  worker.on("exit", (code) => crashed(new Error(`Spell worker exited (${code})`)));
  worker.on("message", (reply: WorkerReply) => {
    if (reply.type === "load-failed") {
      crashed(new Error("Spell dictionary load failed"));
    } else if (reply.type === "ready" && loading) {
      // An outstanding RPC holds the process alive; an idle worker doesn't.
      clearTimeout(deadline);
      worker.unref();
      skipped = reply.skipped ?? [];
      loading.resolve();
      loading = undefined;
    } else if (reply.type === "suggested" || reply.type === "suggest-failed") {
      const job = suggesting;
      if (!job) return;
      clearTimeout(suggestDeadline);
      suggesting = undefined;
      if (!scanning) worker.unref();
      if (reply.type === "suggested") job.resolve(reply.suggestion);
      else job.reject(new Error("Spell suggestion failed"));
    } else if (scanning && reply.type !== "ready") {
      clearTimeout(deadline);
      if (!suggesting) worker.unref();
      const job = scanning;
      scanning = undefined;
      if (reply.type === "scanned") job.resolve(reply.result);
      else job.reject(new Error("Spell scan failed"));
    }
  });
  signal?.addEventListener("abort", cancel, { once: true });
  function send(request: WorkerRequest) {
    try {
      // eslint-disable-next-line unicorn/require-post-message-target-origin -- Node worker, not a Window.
      worker.postMessage(request);
    } catch { crashed(new Error("Could not send to spell worker")); }
  }
  if (signal?.aborted) cancel();
  else {
    deadline = setTimeout(() => crashed(new Error("Spell dictionary load timed out")), LOAD_TIMEOUT_MS);
    send({ type: "load", ids });
  }
  await ready;
  signal?.removeEventListener("abort", cancel);
  if (stopped) throw new Error("Spell worker stopped during activation");

  return {
    ids: [...ids],
    skipped,
    get failed() { return failed; },
    onFailure(listener) { if (!stopped) onFailure = listener; },
    scan(sample, snapshot) {
      if (stopped || scanning) return Promise.reject(new Error("Spell worker not available"));
      const job = deferred<ScanResult>();
      scanning = job;
      worker.ref();
      deadline = setTimeout(() => crashed(new Error("Spell scan timed out")), REPLY_TIMEOUT_MS);
      send({ type: "scan", sample, personal: personal === snapshot ? undefined : snapshot });
      personal = snapshot;
      return job.promise;
    },
    suggest(sample, offset, snapshot) {
      if (stopped || suggesting) return Promise.reject(new Error("Spell worker not available"));
      const job = deferred<Suggestion | undefined>();
      suggesting = job;
      worker.ref();
      suggestDeadline = setTimeout(() => crashed(new Error("Spell suggestion timed out")), REPLY_TIMEOUT_MS);
      send({ type: "suggest", sample, offset, personal: personal === snapshot ? undefined : snapshot });
      personal = snapshot;
      return job.promise;
    },
    dispose: cancel,
  };
}
