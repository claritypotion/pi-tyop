import { paintRow } from "./paint.ts";
import { projectRanges, type Typing, type VisualRow } from "./project-ranges.ts";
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
  /** Only when a single logical line wraps exactly as it would in the live editor. */
  wrapLine?(this: void, line: string, width: number): readonly VisualRow[] | undefined;
  /** Revalidate after host layout hooks, just before handing work to the scanner. */
  stillCurrent?(): boolean;
  /** Report each kind once per attachment, without including editor contents. */
  onDiagnostic?(issue: RenderIssue): void;
  /** Rewrite the editor's top or bottom border row for this draft, or return it unchanged. Called for both on every frame. */
  border?(edge: BorderEdge, row: string, lines: readonly string[]): string;
  /** Benchmark only: elapsed time projecting/painting ranges, including map construction on a miss. */
  onPaintTiming?(this: void, elapsedMs: number): void;
};

export type BorderEdge = "top" | "bottom";
type UnderlineAttachment = { reset(): void; detach(): void };

/** Whether the cursor sits between characters, as when typing. `mode` is pi-vim's; stock Pi has none and always types. */
export function isTyping(mode: string | undefined): boolean {
  return mode === undefined || mode === "insert" || mode === "replace";
}

/** The side padding Pi 1.8's editor uses at `width`: its setting, less on a terminal too narrow for it. */
export function clampPadding(paddingX: number, width: number): number {
  return Math.min(paddingX, Math.max(0, Math.floor((width - 1) / 2)));
}

// Pi's private map wraps the whole buffer, not just the scanned prefix.
// Longer drafts are neither decorated nor offered fixes.
export const MAX_LAYOUT_UNITS = 4 * MAX_DRAFT_UNITS;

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

type CachedLayout = { prefix: readonly string[]; width: number; rows: readonly VisualRow[] };

// On short drafts, creating a separate Pi editor can cost more than rewrapping.
const MIN_REUSED_UNITS = 2048;

function rewrapEdit({ prefix, width, rows }: CachedLayout, { lines, sample }: DraftSnapshot,
  wrapLine: NonNullable<RenderOptions["wrapLine"]>): readonly VisualRow[] | undefined {
  if (sample.length < MIN_REUSED_UNITS || rows.length === prefix.length) return undefined;
  const changed = prefix.findIndex((line, i) => line !== lines[i]);
  const line = lines[changed];
  if (line === undefined || sample.length - line.length < MIN_REUSED_UNITS) return undefined;
  for (let i = changed + 1; i < prefix.length; i++) {
    if (prefix[i] !== lines[i]) return undefined;
  }
  const first = rows.findIndex(row => row.logicalLine === changed);
  if (first < 0) return undefined;
  let end = first + 1;
  while (rows[end]?.logicalLine === changed) end++;
  // Pi already skips word wrapping for lines that fit. Save at least one other wrap.
  if (rows.length - (end - first) === prefix.length - 1) return undefined;
  const replacement = wrapLine(line, width);
  if (!replacement?.length) return undefined;
  const edited = replacement.map(({ startCol, length }) => ({ logicalLine: changed, startCol, length }));
  return rows.slice(0, first).concat(edited, rows.slice(end));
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
    let mapped: CachedLayout | undefined;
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

        let typing: Typing | undefined;
        const mode = editor.getMode?.();
        if (isTyping(mode)) {
          const cursor = editor.getCursor?.();
          const lineStart = cursor && starts[cursor.line];
          // Stock Pi has no mode to step back into, so a word the cursor moved into keeps its mark.
          if (lineStart !== undefined && cursor) typing = { offset: lineStart + cursor.col, inside: mode !== undefined };
        }

        const viewport = { width, lastWidth, scrollOffset, count };
        const paint = (ranges: readonly Range[]): readonly string[] => {
          if (!ranges.length) return rows;
          if (!timePaint) return paintMarks(current, rows, ranges, viewport, typing);
          const start = performance.now();
          try { return paintMarks(current, rows, ranges, viewport, typing); }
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
        if (!options.border) return painted;
        // Pi puts the bottom border after the visible text; completion rows may follow it.
        const last = count + 1;
        const top = painted[0];
        const bottom = painted[last];
        if (top === undefined || bottom === undefined) return painted;
        const newTop = options.border("top", top, current.lines);
        const newBottom = options.border("bottom", bottom, current.lines);
        if (newTop === top && newBottom === bottom) return painted;
        // Keep `painted` as it is: a completed scan compares its rows against it.
        const framed = [...painted];
        framed[0] = newTop;
        framed[last] = newBottom;
        return framed;
      } catch {
        unsupported();
        return rows;
      }
    };

    function paintMarks(current: DraftSnapshot, rows: readonly string[], ranges: readonly Range[],
      { width, lastWidth, scrollOffset, count }: { width: number; lastWidth: number; scrollOffset: number; count: number },
      typing: Typing | undefined,
    ): readonly string[] {
      const { lines, starts } = current;
      const previous = mapped?.width === lastWidth && mapped.prefix.length === starts.length ? mapped : undefined;
      let layout = previous && matchesPrefix(previous.prefix, lines) ? previous.rows : undefined;
      if (!layout) {
        // Tail edits cannot rewrap this prefix, but Pi can change its registry of
        // atomic paste markers without changing the text. Only cache marker-free prefixes.
        const paste = prefixMayContainPaste(current);
        if (!paste && previous && options.wrapLine) layout = rewrapEdit(previous, current, options.wrapLine);
        if (!layout) {
          const all = layoutFor(lastWidth);
          const tail = all.findIndex((row) => row.logicalLine >= starts.length);
          layout = tail < 0 ? all : all.slice(0, tail);
        }
        mapped = paste ? undefined : { prefix: lines.slice(0, starts.length), width: lastWidth, rows: layout };
      }
      if (scrollOffset >= layout.length) return rows;
      const paddingX = readPadding();
      if (!intAtLeast(paddingX, 0)) {
        unsupported();
        return rows;
      }
      const padding = clampPadding(paddingX, width);
      const projected = projectRanges(lines, starts, ranges, layout, { offset: scrollOffset, count }, padding, typing);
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
