// Run from the checkout: node --expose-gc scripts/bench-editor.ts
/* oxlint-disable eslint/no-console -- This standalone CLI reports its measurements to stdout. */
/* oxlint-disable eslint/no-await-in-loop -- Sequential key pacing and isolated CPU measurements are intentional. */
import assert from "node:assert/strict";
import { setImmediate as afterPoll, setTimeout as sleep } from "node:timers/promises";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import { DEFAULT_DICTIONARY_IDS } from "../src/dictionary.ts";
import { installUnderline } from "../src/editor.ts";
import { createPiLineWrapper } from "../src/pi-editor-host.ts";
import { MAX_DRAFT_UNITS } from "../src/scan.ts";
import { createLatestScan } from "../src/spell-render-state.ts";
import { loadSpellWorker } from "../src/spell-worker-client.ts";

const ms = (value: number) => value.toFixed(2);
const mibDelta = (after: number, before: number) => `${((after - before) / 1024 ** 2).toFixed(2)} MiB`;
const cpuMs = (start: NodeJS.CpuUsage) => {
  const { user, system } = process.cpuUsage(start);
  return (user + system) / 1000;
};

async function loadTimedWorker() {
  // The worker inherits a copy of this process's environment at construction.
  const previous = process.env.TYOP_BENCH_SCAN_TIMING;
  process.env.TYOP_BENCH_SCAN_TIMING = "1";
  try { return await loadSpellWorker(DEFAULT_DICTIONARY_IDS); }
  finally {
    if (previous === undefined) delete process.env.TYOP_BENCH_SCAN_TIMING;
    else process.env.TYOP_BENCH_SCAN_TIMING = previous;
  }
}

globalThis.gc?.();
const before = process.memoryUsage();
const loadStart = performance.now();
const loadCpu = process.cpuUsage();
const worker = await loadTimedWorker();
const loadElapsed = performance.now() - loadStart;
const loadCpuMs = cpuMs(loadCpu);
globalThis.gc?.();
const after = process.memoryUsage();
console.log(`Node ${process.version} ${process.platform}/${process.arch}; real Pi CustomEditor, headless (no terminal diff/I/O)`);
console.log(`Cold ${worker.ids.join(" + ")} worker startup/load: ${ms(loadElapsed)} ms wall, ${ms(loadCpuMs)} ms process CPU`);
console.log(`Memory delta (${globalThis.gc ? "main-isolate GC before/after" : "no forced GC"}; main-isolate heapUsed ${mibDelta(after.heapUsed, before.heapUsed)},`
  + ` process RSS ${mibDelta(after.rss, before.rss)})`);

const width = 80;
const repeatFrames = 160;
const keyDelayMs = 10;
const uncappedScans = process.argv.includes("--uncapped-scans");
const fullMaps = process.argv.includes("--full-maps");
const delayResolution = 2;
const typed = " Please chekc the speling. ";
const example = "Could you chekc the colour and rewrite this sentence without changing `someFunction()`?\n"
  + "See https://example.com/file.html for context. Don't change the code 🙂.\n"
  + "The report has a speling erorr near the end.\n";
// Sizes are UTF-16 units, like the adapter's limits. Leave headroom for typing.
const drafts = [example.trimEnd(), ...[MAX_DRAFT_UNITS, 4 * MAX_DRAFT_UNITS].map((units) =>
  example.repeat(Math.ceil(units / example.length)).slice(0, units - typed.length - 1).trimEnd())];

const workloads = [
  { position: "head", phase: "stable" },
  { position: "head", phase: "paced" },
  { position: "tail", phase: "paced" },
  { position: "head", phase: "burst" },
  { position: "tail", phase: "burst" },
] as const;
type Workload = typeof workloads[number];
type Mode = "bare" | "spell";
const counts = () => ({ frames: 0, maps: 0, lineMaps: 0, scans: 0, replies: 0, checks: 0, requests: 0, asyncFrames: 0 });
const timings = () => ({ map: 0, paint: 0, scan: 0, rtt: 0, input: 0 });
const plain = (text: string) => text;

function fixture(draft: string, { position }: Workload, mode: Mode) {
  let calls = counts();
  let time = timings();
  let dirty = false;
  let scheduled: Promise<void> | undefined;
  let pending: Promise<unknown> | undefined;
  let lastSample: string | undefined;
  let postedSample: string | undefined;
  let onPost: ((sample: string) => void) | undefined;
  type Args = ConstructorParameters<typeof CustomEditor>;
  // Only the terminal height/redraw interface is used; skip app-level shortcuts
  // and colors. The real editor still wraps, scrolls and handles printable keys.
  const tui = { terminal: { rows: 30 }, requestRender };
  const keys = { matches: () => false };
  const theme: Args[1] = {
    borderColor: plain,
    selectList: { selectedPrefix: plain, selectedText: plain, description: plain, scrollInfo: plain, noMatch: plain },
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow headless fixtures for Pi's nominal classes.
  const editor = new CustomEditor(tui as Args[0], theme, keys as unknown as Args[2], { paddingX: 1 });
  editor.focused = true;
  if (position === "tail") {
    editor.setText(draft);
  } else {
    // Recall into an empty editor to start at the top, without mutating private state.
    editor.addToHistory(draft);
    editor.handleInput("\x1b[A");
    assert.deepEqual(editor.getCursor(), { line: 0, col: 0 });
  }
  assert.equal(editor.getText(), draft);

  // Count/time all calls to this private Pi method, including any made by the
  // host itself. Pi's own render wrapping uses a separate method.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The checked method is private in Pi's type declarations.
  const layout = editor as unknown as { buildVisualLineMap?: (width: number) => unknown };
  assert.ok(typeof layout.buildVisualLineMap === "function", "Pi no longer exposes the visual map used by this benchmark");
  const map = layout.buildVisualLineMap.bind(editor);
  layout.buildVisualLineMap = (mapWidth) => {
    calls.maps++;
    const start = performance.now();
    try { return map(mapWidth); }
    finally { time.map += performance.now() - start; }
  };
  if (mode === "spell") {
    const personal = { words: [] };
    const check = (sample: string) => {
      calls.scans++;
      lastSample = postedSample = sample;
      onPost?.(sample);
      const start = performance.now();
      const reply = worker.scan(sample, personal).then((result) => {
        time.rtt += performance.now() - start;
        assert.ok("scanMs" in result && typeof result.scanMs === "number", "Expected benchmark timing from worker");
        time.scan += result.scanMs;
        calls.replies++;
        calls.checks += result.dictionaryChecks;
        return result.ranges;
      });
      pending = reply;
      return reply;
    };
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Same headless TUI as the live editor.
    const wrap = createPiLineWrapper(tui as Args[0], theme);
    const wrapLine = (line: string, mapWidth: number) => {
      calls.lineMaps++;
      const start = performance.now();
      try { return wrap(line, mapWidth); }
      finally { time.map += performance.now() - start; }
    };
    assert.ok(installUnderline(editor, () => check, () => 0, {
      requestRender,
      ...(!fullMaps && { wrapLine }),
      scheduler: createLatestScan(uncappedScans ? 0 : undefined),
      onPaintTiming(elapsedMs) { time.paint += elapsedMs; },
    }));
  }

  function render() {
    dirty = false; // An input frame can satisfy an already-queued redraw.
    calls.frames++;
    return editor.render(width);
  }
  function requestRender() {
    calls.requests++;
    dirty = true;
    scheduled ??= afterPoll().then(() => {
      scheduled = undefined;
      if (dirty) {
        calls.asyncFrames++;
        render();
      }
    });
  }
  return {
    editor, render,
    input(key: string) {
      const start = performance.now();
      editor.handleInput(key);
      time.input += performance.now() - start;
    },
    reset() { calls = counts(); time = timings(); lastSample = undefined; },
    snapshot() { return { ...calls, time: { ...time }, lastSample }; },
    async settle(expectedSample?: string) {
      // There can be no RPC in flight while waiting for the trailing scan.
      // Wait for the final prefix to be posted (or fail), without CPU polling.
      if (mode === "spell" && expectedSample !== undefined && postedSample !== expectedSample) {
        let deadline: ReturnType<typeof setTimeout> | undefined;
        try {
          await new Promise<void>((resolve, reject) => {
            onPost = (sample) => { if (sample === expectedSample) resolve(); };
            deadline = setTimeout(() => reject(new Error("Final scan was not posted")), 5000);
          });
        } finally { clearTimeout(deadline); onPost = undefined; }
      }
      // Replies can pump a newer scan and/or queue a render. Allow the
      // scheduler's promise continuation to run before testing for idle.
      for (;;) {
        const current = pending;
        const redraw = scheduled;
        if (current) {
          await current;
          await afterPoll();
          if (pending === current) pending = undefined;
        } else if (redraw) await redraw;
        else return;
      }
    },
  };
}

async function measure(draft: string, workload: Workload, mode: Mode) {
  const bench = fixture(draft, workload, mode);
  for (let i = 0; i < 8; i++) bench.render();
  await bench.settle();
  const initial = bench.render();
  if (mode === "spell" && workload.position === "head") {
    assert.ok(initial.some((row) => row.includes("\x1b[4:3m")), "Expected visible spell decorations after warmup");
  }
  // Start typing after an idle gap; the warmup scan must not cap the first key.
  if (workload.phase !== "stable") await sleep(40);
  bench.reset();
  const start = performance.now();
  let lastTick = start;
  let loopMax = 0;
  let loopSamples = 0;
  // Arm before any synchronous frames: even a completely unyielding burst
  // delays a known timer, instead of needing a histogram warmup sample first.
  const probe = setInterval(() => {
    const now = performance.now();
    loopMax = Math.max(loopMax, now - lastTick - delayResolution);
    loopSamples++;
    lastTick = now;
  }, delayResolution);
  probe.unref();
  const cpu = process.cpuUsage();
  const keys: number[] = [];
  if (workload.phase === "stable") {
    for (let i = 0; i < repeatFrames; i++) bench.render();
  } else {
    for (const [i, key] of Array.from(typed).entries()) {
      if (workload.phase === "paced" && i > 0) await sleep(keyDelayMs);
      const keyStart = performance.now();
      bench.input(key);
      bench.render();
      keys.push(performance.now() - keyStart);
    }
  }
  const endFrames = performance.now();
  const finalDraft = workload.position === "head" ? typed + draft : draft + typed;
  const finalSample = finalDraft.slice(0, MAX_DRAFT_UNITS + 1);
  if (workload.phase !== "stable") await bench.settle(finalSample);
  const elapsed = performance.now() - start;
  const cpuElapsed = cpuMs(cpu);
  const { time, lastSample, ...calls } = bench.snapshot();
  // Let the sampler observe a synchronous batch's blocking, without including
  // this extra timer turn in the measured wall/CPU numbers.
  await sleep(delayResolution);
  clearInterval(probe);
  assert.equal(calls.scans, calls.replies, "Expected all scans to settle");
  if (workload.phase !== "stable") {
    assert.equal(bench.editor.getText(), finalDraft);
    const sampleChanges = workload.position === "head" || draft.length <= MAX_DRAFT_UNITS;
    if (mode === "spell") assert.equal(lastSample, sampleChanges ? finalSample : undefined);
    if (workload.phase === "burst" && mode === "spell") {
      assert.equal(calls.scans, sampleChanges ? 2 : 0, "One in-flight scan, then only the latest changed sample");
    }
  }
  // eslint-disable-next-line unicorn/no-array-sort -- The samples are no longer needed in input order.
  const p95 = keys.sort((a, b) => a - b)[Math.ceil(keys.length * 0.95) - 1];
  return { units: draft.length, position: workload.position, phase: workload.phase, mode,
    "wall ms": ms(elapsed), "settle ms": workload.phase === "stable" ? "—" : ms(elapsed - (endFrames - start)),
    "CPU ms": ms(cpuElapsed), "key p95 ms": p95 === undefined ? "—" : ms(p95),
    "input ms": ms(time.input), "map ms": ms(time.map), "paint ms": ms(time.paint),
    "scan ms": ms(time.scan), "RPC ms": ms(time.rtt),
    "loop max ms": loopSamples ? ms(loopMax) : "—", "loop samples": loopSamples, ...calls };
}

console.log(`Stable: ${repeatFrames} frames. Paced: ${typed.length} keys with ${keyDelayMs} ms waits between keys. Burst: the same keys without yielding.`);
console.log(`Scan scheduler: ${uncappedScans ? "uncapped (one in flight)" : "default cadence"}.`);
console.log("Wall/CPU/counts include settle (trailing scan, outstanding RPCs and coalesced redraws); settle ms starts after the last input frame.");
console.log("Each key renders synchronously (key p95 = handleInput + render); input is handleInput only. Async requests queue at most one extra frame per turn, subsumed by an input frame if one comes first.");
console.log(`Map = live editor maps + single-line maps (including scratch editor setup, ${fullMaps ? "disabled" : "enabled"}). Paint includes map time, projection and decoration, including reply comparisons.`);
console.log("Scan = worker's scanMisspellings elapsed time (includes dictionary checks); RPC also includes messaging, queueing and waiting for main-thread reply delivery. Totals overlap wall/CPU.");
console.log(`Loop max is main-thread timer lateness above a ${delayResolution} ms interval; coarse/noisy, often one sample for an unyielding batch, not key latency.`);
console.log("Shared warm worker/cache after startup; checks count cache misses. Process CPU includes all threads and GC. Headless scheduling approximates redraw coalescing, not Pi's terminal event/render loop.");
try {
  const results = [];
  for (const draft of drafts) {
    for (const workload of workloads) {
      for (const mode of ["bare", "spell"] as const) results.push(await measure(draft, workload, mode));
    }
  }
  console.table(results);
} finally { worker.dispose(); }
