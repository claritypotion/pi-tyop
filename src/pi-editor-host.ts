import { CustomEditor, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Editor as PiEditor, visibleWidth } from "@earendil-works/pi-tui";
import { clampPadding, installUnderline, isTyping, type BorderEdge } from "./editor.ts";
import { paintBorderList, paintListRow } from "./paint.ts";
import type { VisualRow } from "./project-ranges.ts";
import { DEFAULT_TYOP_SETTINGS, type SuggestionPlace } from "./settings.ts";
import { createSpellFixes } from "./spell-fix.ts";
import { createLatestScan } from "./spell-render-state.ts";
import type { SpellSession } from "./spell-session.ts";

type UI = ExtensionContext["ui"];
type EditorFactory = NonNullable<ReturnType<UI["getEditorComponent"]>>;
type Editor = ReturnType<EditorFactory>;
/** What a fix reads from the editor. Pi's own editor has all but `getMode`, which pi-vim adds; other components may have none. */
type Draft = {
  getLines(): string[]; getCursor(): { line: number; col: number }; isShowingAutocomplete(): boolean; getMode(): string;
  getPaddingX(): number;
};
type List = { words: readonly string[]; selected: number };
type RowPlacement = "aboveEditor" | "belowEditor";

/**
 * Pi 1.8 has no public call that replaces a range of the draft, and `setText` would drop collapsed
 * pastes and the cursor. These are the members Pi's editor uses for its own programmatic insert
 * (`insertTextAtCursor`); all but `onChange` are private.
 */
type DraftWriter = {
  state: { lines: string[]; cursorLine: number; cursorCol: number };
  pushUndoSnapshot(): void;
  setCursorCol(col: number): void;
  lastAction: unknown;
  exitHistoryBrowsing(): void;
  onChange(text: string): void;
};

// Pi keeps one widget per key; this one is the list's own row.
const ROW_KEY = "tyop-suggestions";

function items({ words }: List) {
  return words.map((text) => ({ text, width: visibleWidth(text) }));
}

function borderEdge(place: SuggestionPlace): BorderEdge | undefined {
  return place === "top-border" ? "top" : place === "bottom-border" ? "bottom" : undefined;
}

function rowPlacement(place: SuggestionPlace): RowPlacement | undefined {
  return place === "row-above" ? "aboveEditor" : place === "row-below" ? "belowEditor" : undefined;
}

// Pi 1.8 wraps logical lines independently but only exposes a whole-editor map.
// Use a fresh editor so setText neither touches the draft nor retains edits in undo.
export function createPiLineWrapper(tui: Parameters<EditorFactory>[0], theme: Parameters<EditorFactory>[1]) {
  return (line: string, width: number): readonly VisualRow[] | undefined => {
    try {
      const scratch = new PiEditor(tui, theme);
      scratch.setText(line);
      if (scratch.getText() !== line) return undefined; // Pi normalizes tabs and line endings.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The same private Pi method used by installUnderline.
      const layout = scratch as unknown as { buildVisualLineMap(width: number): VisualRow[] };
      return layout.buildVisualLineMap(width);
    } catch {
      return undefined; // Let the live editor supply the full map.
    }
  };
}

/** Own the factory wrapper and the render patch on its current editor instance. */
export function createPiEditorHost(session: Pick<SpellSession, "active" | "checker" | "checkerVersion" | "suggester">) {
  const scheduler = createLatestScan(); // Keep the physical scan slot across editor replacements.
  const fixes = createSpellFixes();
  let factory: EditorFactory | undefined;
  let instance: { published: EditorFactory | undefined; editor?: Editor } | undefined;
  let attachment: ReturnType<typeof installUnderline>;
  let requestRender: (() => void) | undefined;
  let place = DEFAULT_TYOP_SETTINGS.suggestionPlace;
  let edge = borderEdge(place);
  // The list's border as Pi last drew it, to tell whether a list fits there.
  let lastBorder: string | undefined;
  // The list's own row as registered with Pi, and the width Pi last gave it.
  let row: { ui: UI; placement: RowPlacement; width?: number } | undefined;
  let closed = false;

  /** The list on a row of its own at `width`, lined up with the draft. Undefined if it cannot fit. */
  function paintRow(list: List, width: number): string | undefined {
    const editor: (Editor & Partial<Draft>) | undefined = instance?.editor;
    const padding = editor?.getPaddingX?.();
    const indent = padding !== undefined && Number.isInteger(padding) && padding >= 0 ? clampPadding(padding, width) : 0;
    return paintListRow(items(list), list.selected, width, indent);
  }

  /** Pi renders this on every frame. It takes no space, and reads no draft, unless a word is being fixed. */
  function renderRow(width: number): string[] {
    try {
      if (row) row.width = width;
      if (!fixes.listing || !row || !session.active || checkAttachment(row.ui) !== "ready") return [];
      const editor: (Editor & Partial<Draft>) | undefined = instance?.editor;
      if (typeof editor?.getLines !== "function" || typeof editor.getCursor !== "function") return [];
      const list = fixes.list(editor.getLines(), editor.getCursor());
      const painted = list && paintRow(list, width);
      return painted === undefined ? [] : [painted];
    } catch {
      return []; // Like the render wrapper: a failure here must not break Pi's frame.
    }
  }

  /** Give the list a row of its own while a row is its place and an editor is attached; otherwise take the row away. */
  function syncRow(ui: UI | undefined) {
    const placement = attachment && !closed ? rowPlacement(place) : undefined;
    if (row && row.placement !== placement) {
      const { ui: owner } = row;
      row = undefined;
      try { owner.setWidget(ROW_KEY, undefined); } catch { /* Pi has already dropped this session's widgets. */ }
    }
    if (!placement || row || !ui) return;
    try {
      // A widget with no lines adds no row: Pi's spacer above the editor is there with or without it.
      ui.setWidget(ROW_KEY, () => ({ render: renderRow, invalidate() {} }), { placement });
      row = { ui, placement };
    } catch { /* No row: the list falls back to a notice. */ }
  }

  /** Whether the list's place can show `list` now, and each of its words once that word is the one written. */
  function shows(list: List): boolean {
    const all = items(list);
    const width = row?.width;
    const border = lastBorder;
    const fits = rowPlacement(place)
      ? (selected: number) => width !== undefined && paintRow({ ...list, selected }, width) !== undefined
      : (selected: number) => border !== undefined && paintBorderList(border, all, selected) !== border;
    return fits(-1) && all.every((_, index) => fits(index));
  }

  function releaseInstance() {
    const previous = attachment;
    instance = undefined;
    attachment = undefined;
    requestRender = undefined;
    lastBorder = undefined;
    previous?.detach();
  }

  function retireFactory() {
    factory = undefined;
    releaseInstance();
    syncRow(undefined); // No editor of ours is left to list for.
  }

  function checkAttachment(ui: UI): "ready" | "editor-replaced" | "unsupported-editor" {
    if (!instance) return "editor-replaced";
    try {
      if (ui.getEditorComponent() === instance.published) return attachment ? "ready" : "unsupported-editor";
      retireFactory();
      return "editor-replaced";
    } catch {
      retireFactory();
      return "unsupported-editor";
    }
  }

  return {
    attach(ui: UI, isRequested?: () => boolean): "ready" | "draft-present" | "unsupported-editor" {
      if (closed) return "unsupported-editor";
      const state = checkAttachment(ui);
      if (state !== "editor-replaced") return state;
      try {
        const current = ui.getEditorComponent();
        // Pi transfers text on a factory swap, not cursor or mode. In particular,
        // pi-vim's Ex bridge may invoke this command over a live draft.
        if (ui.getEditorText().length > 0) return "draft-present";
        // Host callbacks can replace the editor or cancel activation during preparation.
        if (ui.getEditorComponent() !== current || closed || isRequested?.() === false) return "unsupported-editor";

        const wrapper: EditorFactory = (tui, theme, keys) => {
          // Pi publishes the outer factory before it delegates. Track that
          // identity for this instance, separately from our live wrapper.
          // Pi offers no way to check whether the caller returns this editor.
          let owner: typeof instance;
          if (factory === wrapper) {
            try { owner = { published: ui.getEditorComponent() }; }
            catch { retireFactory(); }
          }
          const base = current ? current(tui, theme, keys) : new CustomEditor(tui, theme, keys, { embedWorkingStatus: true });
          if (!owner || factory !== wrapper) return base;
          releaseInstance();
          instance = owner;
          const draft: Editor & Partial<Draft> = base;
          const stillCurrent = () => instance === owner && checkAttachment(ui) === "ready";
          const redraw = () => { if (stillCurrent()) tui.requestRender(); };
          // Direct replacements need not call our factory at all. Check also
          // before rendering or reading the draft for a pending scan result.
          attachment = installUnderline(base, () => stillCurrent() ? session.checker : undefined, () => session.checkerVersion, {
            requestRender: redraw,
            stillCurrent,
            scheduler,
            // Pi's outer factory can change segmentation even when it keeps our stock editor.
            ...(!current && owner.published === wrapper && { wrapLine: createPiLineWrapper(tui, theme) }),
            border(at, border, lines) {
              if (at !== edge) return border;
              lastBorder = border;
              // No fix under way: nothing more to read on this frame.
              if (!fixes.listing) return border;
              const cursor = draft.getCursor?.();
              const list = cursor && fixes.list(lines, cursor);
              return list ? paintBorderList(border, items(list), list.selected) : border;
            },
            onDiagnostic(issue) {
              if (!session.active) return;
              if (issue === "unsupported-host") ui.notify("Tyop could not read this Pi editor's layout; leaving the draft unmodified.", "warning");
              if (issue === "scanner-failure") ui.notify("Tyop could not check this draft; leaving it unmodified.", "warning");
            },
          });
          if (attachment) {
            requestRender = redraw;
            owner.editor = base;
          }
          // Here, not in `attach`: Pi also calls this factory when it rebuilds the editor.
          syncRow(ui);
          return base;
        };
        factory = wrapper;
        ui.setEditorComponent(wrapper);
        return attachment ? "ready" : "unsupported-editor";
      } catch {
        retireFactory();
        return "unsupported-editor";
      }
    },
    checkAttachment,
    /** List the suggestions for the misspelling at the cursor; on a repeat, write the next one. Does nothing anywhere else. */
    async fix(ui: UI): Promise<void> {
      const owner = instance;
      const suggest = session.suggester;
      const editor: (Editor & Partial<Draft & DraftWriter>) | undefined = owner?.editor;
      if (!editor || !suggest || checkAttachment(ui) !== "ready") return;
      const { getLines, getCursor, isShowingAutocomplete, getMode, state, pushUndoSnapshot, setCursorCol, exitHistoryBrowsing } = editor;
      if (typeof getLines !== "function" || typeof getCursor !== "function" || typeof isShowingAutocomplete !== "function"
        || !state || !Array.isArray(state.lines) || typeof pushUndoSnapshot !== "function" || typeof setCursorCol !== "function"
        || typeof exitHistoryBrowsing !== "function") {
        ui.notify("This Pi editor does not expose a compatible draft for spelling suggestions.", "warning");
        return;
      }
      // An open completion list belongs to the text as it is now: list and write nothing under it.
      if (isShowingAutocomplete.call(editor)) return;
      let found: Awaited<ReturnType<typeof fixes.find>>;
      try {
        found = await fixes.find(getLines.call(editor), getCursor.call(editor), suggest);
      } catch {
        return; // A busy or stopped checker has nothing to offer.
      }
      if (!found || closed || instance !== owner || checkAttachment(ui) !== "ready") return;
      if (found === "listed") {
        requestRender?.();
        // The list's place may have no room: a border full of a working status or scroll count, or a
        // narrow terminal. A suggestion must not be written unseen, so the list goes into a notice.
        const list = fixes.list(getLines.call(editor), getCursor.call(editor));
        // The cursor left the word during the lookup, so nothing shows the list: the next press asks again.
        if (!list) fixes.forget();
        else if (!shows(list)) ui.notify(`Suggestions: ${list.words.join(", ")}`, "info");
        return;
      }
      if ("unknown" in found) {
        ui.notify(`No spelling suggestions for ${found.unknown}`, "info");
        return;
      }
      // Other work ran during the await above: a completion list may have opened. `write` checks the draft and cursor.
      if (isShowingAutocomplete.call(editor)) return;
      // pi-vim's Normal mode keeps the cursor on a character, never after the last one.
      const onWord = !isTyping(typeof getMode === "function" ? getMode.call(editor) : undefined);
      const next = fixes.write(found, getLines.call(editor), getCursor.call(editor), onWord);
      if (!next) return;
      // The steps of Pi 1.8's own insert: one undo step, then the edit. Like typing, it ends history
      // recall; otherwise the next Up or Down would load another entry over the fixed draft.
      pushUndoSnapshot.call(editor);
      editor.lastAction = null;
      exitHistoryBrowsing.call(editor);
      state.lines = next.lines;
      state.cursorLine = next.cursor.line;
      setCursorCol.call(editor, next.cursor.col);
      editor.onChange?.(editor.getText());
      requestRender?.();
    },
    /** Move the suggestion list. It applies to the next frame, without a reload. */
    setPlace(ui: UI, next: SuggestionPlace) {
      if (closed || next === place) return;
      place = next;
      edge = borderEdge(next);
      lastBorder = undefined;
      // A list was checked against the old place only (pi-vim can run /tyop over a live draft): the next
      // press lists again, and one already on its way writes nothing.
      fixes.forget();
      syncRow(ui);
      requestRender?.();
    },
    redraw() {
      requestRender?.();
    },
    reset() {
      attachment?.reset();
      requestRender?.();
    },
    close() {
      closed = true;
      // Restoring the factory via Pi would recreate the editor, and could also
      // clobber a newer factory. Retire ours in place and detach only our render.
      retireFactory();
    },
  };
}
