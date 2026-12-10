export const MAX_DRAFT_UNITS = 8192;
export const MAX_RANGES = 256;

export type Range = { start: number; end: number };

// Code blocks take precedence over inline spans. Recognize ordinary Markdown
// fences, but not nested/list indentation or other Markdown block syntax.
function* proseBlocks(text: string): Iterable<Range> {
  let start = 0;
  let open: string | undefined;
  for (const match of text.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)/gm)) {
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

function* proseWords(text: string): Iterable<Range & { word: string }> {
  // Match inline code (paired backtick runs of equal width) and URLs before
  // splitting punctuation. An unmatched backtick run is just punctuation.
  // For other tokens, slashes, @, ::, leading flags/sigils, dotted names,
  // digits, underscores and camel/PascalCase usually indicate code, not prose.
  const chunks = /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)|\[paste #\d+(?: (?:\+\d+ lines|\d+ chars))?\]|(?:[a-z][a-z0-9+.-]*:\/\/|www\.|mailto:)[^\s<>()[\]{}"`'’]+|[\p{L}\p{M}\p{N}_.'’~:/\\@#$%+&-]+/giu;
  for (const block of proseBlocks(text)) {
    for (const chunkMatch of text.slice(block.start, block.end).matchAll(chunks)) {
      const [chunk, backticks] = chunkMatch;
      if (backticks || chunk.startsWith("[paste #") || /[\\/@]|::/.test(chunk) || /^(?:www\.|mailto:|--?[a-z0-9]|[#$])/i.test(chunk)) continue;
      for (const token of chunk.matchAll(/[\p{L}\p{M}\p{N}_]+(?:['’.][\p{L}\p{M}\p{N}_]+)*/gu)) {
        // Allow simple Markdown emphasis, without checking parts of identifiers
        // or ASCII fragments of words in other alphabets.
        const emphasis = /^(_{1,2})([^_]+)\1$/.exec(token[0]);
        const word = emphasis?.[2] ?? token[0];
        if (!/^[a-z]+(?:['’][a-z]+)*$/i.test(word) || /[a-z][A-Z]/.test(word)) continue;
        const start = block.start + chunkMatch.index + token.index + (emphasis?.[1]?.length ?? 0);
        yield { word, start, end: start + word.length };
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

export function scannableDraft(text: string): string {
  const draft = text.slice(0, MAX_DRAFT_UNITS);
  // Don't strip formatting here: ranges must refer to unmodified source text.
  // Skip ESC and C1 controls, including incomplete formatting sequences.
  // eslint-disable-next-line no-control-regex -- Terminal controls invalidate source offsets.
  if (/[\x1b\x80-\x9f]/.test(draft) || isCommand(draft)) return "";
  return trimPartialToken(draft, text[MAX_DRAFT_UNITS]);
}

/** Return half-open UTF-16 source ranges, including repeated misspellings. */
export function scanMisspellings(text: string, correct: (word: string) => boolean): Range[] {
  const ranges: Range[] = [];
  const checked = new Map<string, boolean>();
  for (const { word, start, end } of proseWords(scannableDraft(text))) {
    const key = word.replaceAll("’", "'");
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
