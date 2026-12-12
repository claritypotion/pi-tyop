import { MAX_LAYOUT_UNITS } from "./editor.ts";
import { snapshotDraft } from "./spell-render-state.ts";
import type { Suggestion } from "./spell-worker-client.ts";

type Cursor = { line: number; col: number };
type Suggest = (sample: string, offset: number) => Promise<Suggestion | undefined>;
/** Replace columns `start` to `end` of `line` with `candidates[index]`. The original word is the last candidate. */
type Fix = { line: number; start: number; end: number; candidates: readonly string[]; index: number };
/** A fix, the draft and cursor it was worked out for, and how many fixes `forget` had ended by then. */
type FoundFix = { text: string; cursor: Cursor; fix: Fix; ended: number };

/**
 * Works out fixes for the misspelling at the cursor. The first request only lists the suggestions;
 * each repeat gives the next one to write, and after the last the original word comes back.
 */
export function createSpellFixes() {
  // The word being fixed, and which candidate the draft holds now.
  let applied: { text: string; fix: Fix } | undefined;
  let ended = 0;
  return {
    /**
     * The next fix at the cursor; "listed" for a misspelling whose suggestions are now on show; the word
     * itself if nothing can replace it; undefined if it is not a misspelling.
     */
    async find(lines: readonly string[], cursor: Cursor, suggest: Suggest): Promise<FoundFix | "listed" | { unknown: string } | undefined> {
      const text = lines.join("\n");
      if (applied?.text === text) {
        // Still on the word the last fix wrote: offer the next candidate in its place.
        const { fix } = applied;
        const end = fix.start + (fix.candidates[fix.index] ?? "").length;
        if (cursor.line === fix.line && cursor.col >= fix.start && cursor.col <= end) {
          return { text, cursor, ended, fix: { ...fix, end, index: (fix.index + 1) % fix.candidates.length } };
        }
      }
      const draft = snapshotDraft(lines, MAX_LAYOUT_UNITS);
      const lineStart = draft?.starts[cursor.line];
      const line = lines[cursor.line];
      if (!draft || lineStart === undefined || line === undefined) return undefined;
      const found = await suggest(draft.sample, lineStart + cursor.col);
      if (!found) return undefined;
      const start = found.start - lineStart;
      const end = found.end - lineStart;
      const original = line.slice(start, end);
      const words = found.words.filter((word) => word !== original);
      if (!words.length) return { unknown: original };
      applied = { text, fix: { line: cursor.line, start, end, candidates: [...words, original], index: words.length } };
      return "listed";
    },

    /** Whether a word is being fixed. Cheap: a frame with no fix under way asks nothing else. */
    get listing(): boolean {
      return applied !== undefined;
    },

    /**
     * The suggestions for the word at the cursor while it is being fixed, and which one the draft holds
     * (-1 for the original). Any other edit ends the fix: the same text typed again starts from the list.
     */
    list(lines: readonly string[], cursor: Cursor): { words: readonly string[]; selected: number } | undefined {
      if (applied && applied.text !== lines.join("\n")) applied = undefined;
      if (!applied) return undefined;
      const { fix: { line, start, candidates, index } } = applied;
      if (cursor.line !== line || cursor.col < start || cursor.col > start + (candidates[index] ?? "").length) return undefined;
      const words = candidates.slice(0, -1);
      return { words, selected: index < words.length ? index : -1 };
    },

    /** Start over: the suggestions that `find` listed are not on show. A fix found before this is no longer written. */
    forget(): void {
      applied = undefined;
      ended++;
    },

    /**
     * The draft with a found fix written in, and where the cursor goes: after the word, or on its last
     * character when `onWord` (a block cursor, as in pi-vim's Normal mode). Undefined if the draft or
     * cursor has changed since the fix was found, or `forget` has ended it.
     */
    write(found: FoundFix, lines: readonly string[], cursor: Cursor, onWord: boolean): { lines: string[]; cursor: Cursor } | undefined {
      if (found.ended !== ended || found.cursor.line !== cursor.line || found.cursor.col !== cursor.col
        || found.text !== lines.join("\n")) return undefined;
      const { fix } = found;
      const word = fix.candidates[fix.index] ?? "";
      const line = lines[fix.line] ?? "";
      const next = [...lines];
      next[fix.line] = line.slice(0, fix.start) + word + line.slice(fix.end);
      applied = { text: next.join("\n"), fix };
      return { lines: next, cursor: { line: fix.line, col: fix.start + Math.max(0, word.length - (onWord ? 1 : 0)) } };
    },
  };
}
