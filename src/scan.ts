import { foldApostrophes, isEnglishWord, isWord } from "./word.ts";

export const MAX_DRAFT_UNITS = 8192;
/** What a scan reads: the draft cap plus one unit of lookahead, to tell whether the last token is cut off. */
export const SCAN_SAMPLE_UNITS = MAX_DRAFT_UNITS + 1;
export const MAX_RANGES = 256;

export type Range = { start: number; end: number };

// Pi shows a large paste as one atomic marker that starts like this.
const PASTE_MARKER_START = "[paste #";

export function mayContainPasteMarker(text: string): boolean {
  return text.includes(PASTE_MARKER_START);
}

const FENCE = " {0,3}(`{3,}|~{3,})";
const fenceLines = new RegExp(`^${FENCE}([^\\r\\n]*)`, "gm");
const fenceStart = new RegExp(`^${FENCE}`, "m");

// Code blocks take precedence over inline spans. Recognize ordinary Markdown
// fences, but not nested/list indentation or other Markdown block syntax.
function* proseBlocks(text: string): Iterable<Range> {
  let start = 0;
  let open: string | undefined;
  for (const match of text.matchAll(fenceLines)) {
    const [, fence, rest = ""] = match;
    if (!fence) continue;
    if (open === undefined) {
      if (fence[0] === "`" && rest.includes("`")) continue;
      yield { start, end: match.index };
      open = fence;
    } else if (fence[0] === open[0] && fence.length >= open.length && /^[ \t]*$/.test(rest)) {
      open = undefined;
      start = match.index + match[0].length;
    }
  }
  if (open === undefined) yield { start, end: text.length };
}

// A token is checked only if it is a plain word. Words with non-ASCII letters
// need a pack that uses each of them: `letters` is indexed by UTF-16 code unit.
function lookupKey(word: string, letters: Uint8Array | undefined): string | undefined {
  if (isEnglishWord(word)) return /[a-z][A-Z]/.test(word) ? undefined : word;
  if (!letters || !isWord(word)) return undefined;
  const composed = foldApostrophes(word.normalize("NFC"));
  if (/\p{Ll}\p{Lu}/u.test(composed)) return undefined;
  for (let i = 0; i < composed.length; i++) {
    const unit = composed.charCodeAt(i);
    if (unit > 0x7f && !letters[unit]) return undefined;
  }
  return composed;
}

function* proseWords(text: string, letters: Uint8Array | undefined): Iterable<Range & { word: string }> {
  // Match inline code (paired backtick runs of equal width) and URLs before
  // splitting punctuation. An unmatched backtick run is just punctuation.
  // For other tokens, slashes, @, ::, leading flags/sigils, dotted names,
  // digits, underscores and camel/PascalCase usually indicate code, not prose.
  const chunks = /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)|\[paste #\d+(?: (?:\+\d+ lines|\d+ chars))?\]|(?:[a-z][a-z0-9+.-]*:\/\/|www\.|mailto:)[^\s<>()[\]{}"`'’]+|[\p{L}\p{M}\p{N}_.'’~:/\\@#$%+&-]+/giu;
  for (const block of proseBlocks(text)) {
    for (const chunkMatch of text.slice(block.start, block.end).matchAll(chunks)) {
      const [chunk, backticks] = chunkMatch;
      if (backticks || chunk.startsWith(PASTE_MARKER_START) || /[\\/@]|::/.test(chunk) || /^(?:www\.|mailto:|--?[a-z0-9]|[#$])/i.test(chunk)) continue;
      for (const token of chunk.matchAll(/[\p{L}\p{M}\p{N}_]+(?:['’.][\p{L}\p{M}\p{N}_]+)*/gu)) {
        // Allow simple Markdown emphasis, without checking parts of identifiers
        // or fragments of words in alphabets no active pack covers.
        const emphasis = /^(_{1,2})([^_]+)\1$/.exec(token[0]);
        const source = emphasis?.[2] ?? token[0];
        const word = lookupKey(source, letters);
        if (word === undefined) continue;
        const start = block.start + chunkMatch.index + token.index + (emphasis?.[1]?.length ?? 0);
        yield { word, start, end: start + source.length };
      }
    }
  }
}

function isCommand(draft: string): boolean {
  return /^\s*[/!]/.test(draft);
}

function trimPartialToken(draft: string, nextUnit: string | undefined): string {
  // Don't check a partial token at the cap (including a split surrogate).
  if (nextUnit === undefined || !/\S/.test(nextUnit)) return draft;
  let end = draft.length;
  while (end > 0 && /\S/.test(draft.charAt(end - 1))) end--;
  return draft.slice(0, end);
}

function scannableDraft(text: string): string {
  const draft = text.slice(0, MAX_DRAFT_UNITS);
  // Don't strip formatting here: ranges must refer to unmodified source text.
  // Skip ESC and C1 controls, including incomplete formatting sequences.
  // eslint-disable-next-line no-control-regex -- Terminal controls invalidate source offsets.
  if (/[\x1b\x80-\x9f]/.test(draft) || isCommand(draft)) return "";
  return trimPartialToken(draft, text[MAX_DRAFT_UNITS]);
}

/**
 * Return half-open UTF-16 source ranges, including repeated misspellings.
 * Without `letters`, only ASCII words are checked.
 */
export function scanMisspellings(text: string, correct: (word: string) => boolean, letters?: Uint8Array): Range[] {
  const ranges: Range[] = [];
  const checked = new Map<string, boolean>();
  for (const { word, start, end } of proseWords(scannableDraft(text), letters)) {
    const key = foldApostrophes(word);
    let isCorrect = checked.get(key);
    if (isCorrect === undefined) {
      isCorrect = correct(key);
      checked.set(key, isCorrect);
    }
    if (isCorrect) continue;
    ranges.push({ start, end });
    if (ranges.length === MAX_RANGES) break;
  }
  return ranges;
}

/** The misspelling that contains `offset` or ends there, with the spelling that was looked up. */
export function misspellingAt(
  text: string, offset: number, correct: (word: string) => boolean, letters: Uint8Array | undefined,
): (Range & { word: string }) | undefined {
  for (const { word, start, end } of proseWords(scannableDraft(text), letters)) {
    if (start > offset) break;
    if (offset > end) continue;
    const key = foldApostrophes(word);
    return correct(key) ? undefined : { word: key, start, end };
  }
  return undefined;
}

/** Whether the UTF-16 unit at `index` is whitespace (`\s`). ASCII, which is nearly every unit, needs no regex. */
function spaceAt(text: string, index: number): boolean {
  const unit = text.charCodeAt(index);
  return unit < 0x80 ? unit === 0x20 || (unit >= 0x09 && unit <= 0x0d) : /\s/.test(text.charAt(index));
}

/** Only retain token runs whose scanner context can be proved unchanged. */
export function retainRanges(before: string, after: string, ranges: readonly Range[]): readonly Range[] {
  if (!ranges.length) return ranges;
  const old = scannableDraft(before);
  const next = scannableDraft(after);
  if (old === next) return ranges;
  // A paste marker can cross the whitespace cuts used below. Also bail on
  // unusual line separators: scanner fence anchors and tails treat them differently.
  const ambiguous = /\[paste |[\u2028\u2029]/iu;
  if (!next || !old || ambiguous.test(old) || ambiguous.test(next)) return [];

  // Find unchanged text cut at shared whitespace. Compare effective drafts,
  // not raw text beyond the cap. Ordinary scanner chunks can't cross these cuts.
  let prefix = 0;
  let boundary = 0;
  while (prefix < old.length && old.charCodeAt(prefix) === next.charCodeAt(prefix)) {
    if (spaceAt(old, prefix)) boundary = prefix;
    prefix++;
  }
  let suffix = 0;
  let tail = 0;
  const shared = Math.min(old.length, next.length) - boundary;
  while (suffix < shared && old.charCodeAt(old.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)) {
    if (spaceAt(old, old.length - 1 - suffix)) tail = suffix;
    suffix++;
  }
  const newTailStart = next.length - tail;
  const oldTailStart = old.length - tail;
  // The ordered backtick runs in each prose block must be identical. An
  // edited backtick can retroactively close a span on an earlier line, and
  // even edits without backticks may change a fence line's indentation/tail.
  if (affectsMarkdown(old, boundary, oldTailStart) || affectsMarkdown(next, boundary, newTailStart)) return [];

  const retained = ranges.filter(({ end }) => end <= boundary);
  // An earlier edit can push a valid old range beyond the result cap. Only
  // reuse the suffix when even one miss per new middle code unit fits.
  if (tail && ranges.length < MAX_RANGES && ranges.length + newTailStart - boundary <= MAX_RANGES) {
    const delta = next.length - old.length;
    for (const { start, end } of ranges) {
      if (start >= oldTailStart) retained.push({ start: start + delta, end: end + delta });
    }
  }
  return retained;
}

function affectsMarkdown(draft: string, start: number, end: number): boolean {
  const tick = draft.indexOf("`", start);
  if (tick !== -1 && tick < end) return true;
  // Include both cut lines: a changed suffix can turn a fence closer into
  // ordinary text, even when its fence run lies in the common prefix.
  let first = start;
  while (first > 0 && !/[\r\n]/.test(draft.charAt(first - 1))) first--;
  let last = end;
  if (!/[\r\n]/.test(draft.charAt(end - 1))) {
    while (last < draft.length && !/[\r\n]/.test(draft.charAt(last))) last++;
  }
  return fenceStart.test(draft.slice(first, last));
}
