import { retainRanges, SCAN_SAMPLE_UNITS, type Range } from "./scan.ts";

export type DraftSnapshot = { lines: readonly string[]; sample: string; starts: readonly number[] };

export function matchesPrefix(prefix: readonly string[], lines: readonly string[]): boolean {
  return prefix.length <= lines.length && prefix.every((line, index) => line === lines[index]);
}

export function snapshotDraft(lines: readonly string[], maxUnits: number, cached?: DraftSnapshot): DraftSnapshot | undefined {
  if (!Array.isArray(lines)) throw new TypeError("Expected logical editor lines");
  if (cached && cached.lines.length === lines.length && matchesPrefix(cached.lines, lines)) return cached;

  const starts: number[] = [];
  const sample: string[] = [];
  let length = 0;
  for (const [index, line] of lines.entries()) {
    if (typeof line !== "string") throw new TypeError("Expected a logical editor line");
    if (index > 0) length++;
    if (length < SCAN_SAMPLE_UNITS) {
      starts.push(length);
      sample.push(line.slice(0, SCAN_SAMPLE_UNITS - length));
    } else if (length === SCAN_SAMPLE_UNITS && index > 0) {
      // Keep the one-unit lookahead even if it is a newline.
      sample.push("");
    }
    length += line.length;
    if (length > maxUnits) return undefined;
  }
  return { lines: [...lines], sample: sample.join("\n"), starts };
}

export type ScanKey = { sample: string; revision: number };
export type ScanTarget = ScanKey & { scan(sample: string): Promise<readonly Range[]> };

export function sameKey(a: ScanKey | undefined, b: ScanKey | undefined): boolean {
  return a?.sample === b?.sample && a?.revision === b?.revision;
}

const empty: readonly Range[] = [];

type View = {
  readCurrent(): ScanTarget | undefined;
  complete(key: ScanKey, ranges: readonly Range[], failed: boolean): void;
};

/** One posted scan and one replaceable desired target, paced from scan starts. */
export function createLatestScan(intervalMs = 30, now = () => performance.now()) {
  let generation = 0;
  let last: { key: ScanKey; ranges: readonly Range[] } | undefined;
  let desired: { target: ScanTarget; ranges: readonly Range[]; done: boolean } | undefined;
  let view: View | undefined;
  let busy = false;
  let lastStart: { time: number; revision: number } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function cancelTimer() {
    clearTimeout(timer);
    timer = undefined;
  }

  function want(target: ScanTarget | undefined) {
    if (sameKey(target, desired?.target)) return;
    if (target && last?.key.revision !== target.revision) last = undefined;
    const exact = last && sameKey(last.key, target) ? last : undefined;
    desired = target && { target, done: !!exact,
      ranges: exact?.ranges ?? (last ? retainRanges(last.key.sample, target.sample, last.ranges) : empty) };
  }

  function pump() {
    if (busy) return;
    if (!desired || desired.done) {
      if (timer !== undefined) cancelTimer();
      return;
    }
    const { target } = desired;
    const time = now();
    // Edits replace the target, not the deadline. First scans after reset or
    // a dictionary revision are immediate once the physical slot is free.
    if (lastStart?.revision === target.revision && intervalMs > 0) {
      const remaining = lastStart.time + intervalMs - time;
      if (remaining > 0) {
        timer ??= setTimeout(() => {
          timer = undefined;
          // Pi may have edited or disabled the editor before its next render.
          want(view?.readCurrent());
          pump();
        }, Math.ceil(remaining));
        return;
      }
    }
    if (timer !== undefined) cancelTimer();
    const owner = generation;
    lastStart = { time, revision: target.revision };
    busy = true;
    void run().catch(() => {
      // Host callbacks are best-effort; never leak a rejection into Pi.
    });

    async function run() {
      let ranges: readonly Range[] = empty;
      let failed = false;
      try { ranges = await target.scan(target.sample); }
      catch { failed = true; }
      try {
        if (!view) return;
        // Re-read even after an editor reset: the replacement's pending target
        // could also have changed without an intervening render.
        const current = view.readCurrent();
        want(current);
        if (owner !== generation || !desired || !sameKey(target, current)) return;
        desired.done = true;
        desired.ranges = ranges;
        last = failed ? undefined : { key: target, ranges };
        view.complete(target, ranges, failed);
      } finally {
        busy = false;
        pump();
      }
    }
  }

  return {
    reset() {
      generation++;
      desired = last = view = lastStart = undefined;
      if (timer !== undefined) cancelTimer();
      // Don't free the physical scan slot until the previous job settles.
    },
    rangesFor(target: ScanTarget, nextView: View): readonly Range[] {
      view = nextView;
      want(target);
      pump();
      return desired?.ranges ?? empty;
    },
  };
}
