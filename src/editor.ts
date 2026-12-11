import { paintRow } from "./paint.ts";
import { projectRanges, type VisualRow } from "./project-ranges.ts";
import { MAX_DRAFT_UNITS, mayContainPasteMarker, type Range } from "./scan.ts";
import { createLatestScan, matchesPrefix, sameKey, snapshotDraft, type DraftSnapshot, type ScanKey, type ScanTarget } from "./spell-render-state.ts";

type Layout = {
  getLines(): string[];
  getPaddingX(): number;
  getCursor?(): { line: number; col: number };
  getMode?(): string; // pi-vim; the stock Pi editor is always in insert mode
  buildVisualLineMap(width: number): VisualRow[];
  lastWidth: number;
  scrollOffset: number;
  renderedVisibleLineCount: number;
};

type RenderIssue = "unsupported-host" | "unpaintable-row" | "scanner-failure";
type RenderOptions = {
  requestRender(): void;
  scheduler?: ReturnType<typeof createLatestScan>;
  /** Revalidate after host layout hooks, just before handing work to the scanner. */
  stillCurrent?(): boolean;
  /** Report each kind once per attachment, without including editor contents. */
  onDiagnostic?(issue: RenderIssue): void;
  /** Benchmark only: elapsed time projecting/painting ranges, including map construction on a miss. */
  onPaintTiming?(this: void, elapsedMs: number): void;
};

type UnderlineAttachment = { reset(): void; detach(): void };

// Pi's private map wraps the whole buffer, not just the scanned prefix.
const MAX_LAYOUT_UNITS = 4 * MAX_DRAFT_UNITS;

function intAtLeast(value: number | undefined, minimum: number): value is number {
  return value !== undefined && Number.isInteger(value) && value >= minimum;
}

function equalRanges(a: readonly Range[], b: readonly Range[]): boolean {
  return a === b || (a.length === b.length && a.every(({ start, end }, i) => start === b[i]?.start && end === b[i]?.end));
}

function differs(a: readonly string[], b: readonly string[]): boolean {
  return a !== b && (a.length !== b.length || a.some((row, i) => row !== b[i]));
}

function prefixMayContainPaste({ lines, starts }: DraftSnapshot): boolean {
  // Pi 1.8 only merges segments beginning with this exact introducer. Inspect
  // whole logical lines: a marker can cross the scanner's code-unit limit.
  return starts.some((_, i) => mayContainPasteMarker(lines[i] ?? ""));
}

// Pi 1.8 has no decoration API. Wrap rendering only; don't take ownership of
// terminal input or the editor's onChange callback.
export function installUnderline(
  base: { render: (width: number) => readonly string[] },
  getChecker: () => ScanTarget["scan"] | undefined,
  getDictionaryRevision: () => number,
  options: RenderOptions,
): UnderlineAttachment | undefined {
  const editor = base as typeof base & Partial<Layout>;
  const reported = new Set<RenderIssue>();
  function diagnostic(issue: RenderIssue) {
    if (!options.onDiagnostic || reported.has(issue)) return;
    reported.add(issue);
    try { options.onDiagnostic(issue); } catch { /* Diagnostics must not break host rendering. */ }
  }
  function unsupported() {
    diagnostic("unsupported-host");
  }

  try {
    const { render: original, getLines, getPaddingX, buildVisualLineMap } = editor;
    const ownRender = Object.getOwnPropertyDescriptor(editor, "render");
    if (typeof original !== "function" || typeof getLines !== "function" || typeof getPaddingX !== "function"
      || typeof buildVisualLineMap !== "function" || (ownRender && !("value" in ownRender))
      || !intAtLeast(editor.lastWidth, 1) || !intAtLeast(editor.scrollOffset, 0)
      || !intAtLeast(editor.renderedVisibleLineCount, 0)) {
      unsupported();
      return undefined;
    }

    const layoutFor = buildVisualLineMap.bind(editor);
    const readPadding = getPaddingX.bind(editor);
    const timePaint = options.onPaintTiming;
    let attached = true;
    let draft: DraftSnapshot | undefined;
    let mapped: { prefix: readonly string[]; width: number; rows: readonly VisualRow[] } | undefined;
    const readDraft = () => draft = snapshotDraft(getLines.call(editor), MAX_LAYOUT_UNITS, draft);
    const scan = options.scheduler ?? createLatestScan();
    function readCurrent(): ScanTarget | undefined {
      try {
        const check = getChecker();
        if (!check) return undefined;
        const current = readDraft();
        if (!attached || options.stillCurrent?.() === false) return undefined;
        return current?.sample ? { sample: current.sample, revision: getDictionaryRevision(), scan: check } : undefined;
      } catch {
        unsupported();
        return undefined;
      }
    }

    const reset = () => {
      scan.reset();
      draft = undefined;
      mapped = undefined;
    };

    const wrapper = (width: number): readonly string[] => {
      const rows = original.call(editor, width);
      if (!attached) return rows;
      try {
        const check = getChecker();
        if (!check) {
          if (attached) reset();
          return rows;
        }
        const { lastWidth, scrollOffset, renderedVisibleLineCount: count } = editor;
        if (!intAtLeast(lastWidth, 1) || !intAtLeast(scrollOffset, 0) || !intAtLeast(count, 0)
          || !Array.isArray(rows) || count + 2 > rows.length) {
          unsupported();
          return rows;
        }
        if (count === 0) return rows;

        const current = readDraft();
        if (!current?.sample) {
          reset();
          return rows;
        }
        const { sample, starts } = current;
        const target = { sample, revision: getDictionaryRevision(), scan: check };

        let editingOffset: number | undefined;
        const mode = editor.getMode?.();
        if (mode === undefined || mode === "insert" || mode === "replace") {
          const cursor = editor.getCursor?.();
          const lineStart = cursor && starts[cursor.line];
          if (lineStart !== undefined && cursor) editingOffset = lineStart + cursor.col;
        }

        const viewport = { width, lastWidth, scrollOffset, count };
        const paint = (ranges: readonly Range[]): readonly string[] => {
          if (!ranges.length) return rows;
          if (!timePaint) return paintMarks(current, rows, ranges, viewport, editingOffset);
          const start = performance.now();
          try { return paintMarks(current, rows, ranges, viewport, editingOffset); }
          finally { try { timePaint(performance.now() - start); } catch { /* Benchmark must not break rendering. */ } }
        };
        let painted: readonly string[] = rows;
        if (!attached || options.stillCurrent?.() === false) return rows;
        let provisional: readonly Range[] | undefined;
        let inline: [ScanKey, readonly Range[], boolean] | undefined;
        const complete = (key: ScanKey, ranges: readonly Range[], failed: boolean) => {
          if (provisional === undefined) {
            // Inline replies must wait until there's a painted frame to compare against.
            inline = [key, ranges, failed];
            return;
          }
          try {
            if (failed) diagnostic("scanner-failure");
            if (sameKey(target, key) && equalRanges(provisional, ranges)) return;
            // Do not compare old rendered rows against potentially changed paste geometry.
            if (!sameKey(target, key) || draft !== current || prefixMayContainPaste(current)
              || differs(painted, paint(ranges))) options.requestRender();
          } catch { unsupported(); }
        };
        provisional = scan.rangesFor(target, { readCurrent, complete });
        painted = paint(provisional);
        if (inline) complete(...inline);
        return painted;
      } catch {
        unsupported();
        return rows;
      }
    };

    function paintMarks(current: DraftSnapshot, rows: readonly string[], ranges: readonly Range[],
      { width, lastWidth, scrollOffset, count }: { width: number; lastWidth: number; scrollOffset: number; count: number },
      editingOffset: number | undefined,
    ): readonly string[] {
      const { lines, starts } = current;
      let layout = mapped?.width === lastWidth && mapped.prefix.length === starts.length && matchesPrefix(mapped.prefix, lines)
        ? mapped.rows : undefined;
      if (!layout) {
        const all = layoutFor(lastWidth);
        const tail = all.findIndex((row) => row.logicalLine >= starts.length);
        layout = tail < 0 ? all : all.slice(0, tail);
        // Tail edits cannot rewrap this prefix, but Pi can change its registry of
        // atomic paste markers without changing the text. Only cache marker-free prefixes.
        mapped = prefixMayContainPaste(current) ? undefined : { prefix: lines.slice(0, starts.length), width: lastWidth, rows: layout };
      }
      if (scrollOffset >= layout.length) return rows;
      const paddingX = readPadding();
      if (!intAtLeast(paddingX, 0)) {
        unsupported();
        return rows;
      }
      const padding = Math.min(paddingX, Math.max(0, Math.floor((width - 1) / 2)));
      const projected = projectRanges(lines, starts, ranges, layout, { offset: scrollOffset, count }, padding, editingOffset);
      if (!projected) {
        unsupported();
        return rows;
      }
      const left = " ".repeat(padding);
      let out: string[] | undefined;
      for (const { visibleIndex, text, spans } of projected) {
        const i = visibleIndex + 1; // Pi puts a border before the visible text.
        const row = rows[i];
        if (typeof row !== "string") {
          diagnostic("unpaintable-row");
          continue;
        }
        const painted = paintRow(row, left + text, spans);
        if (painted === row) diagnostic("unpaintable-row");
        else (out ??= [...rows])[i] = painted;
      }
      return out ?? rows;
    }

    if (!Reflect.defineProperty(editor, "render", ownRender ? { value: wrapper } : {
      value: wrapper, configurable: true, writable: true, enumerable: true,
    })) {
      unsupported();
      return undefined;
    }
    return {
      reset,
      detach() {
        if (!attached) return;
        attached = false; // A later wrapper may still call ours.
        reset();
        try {
          if (editor.render !== wrapper) return;
          const restored = ownRender ? Reflect.defineProperty(editor, "render", ownRender) : Reflect.deleteProperty(editor, "render");
          if (!restored) unsupported();
        } catch {
          unsupported();
        }
      },
    };
  } catch {
    unsupported();
    return undefined;
  }
}
