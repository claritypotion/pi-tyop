const MAX_PERSONAL_WORD_UNITS = 128;

/** The only tokens Tyop checks or saves: ASCII letters with inner apostrophes. */
export function isEnglishWord(text: string): boolean {
  return /^[a-z]+(?:['’][a-z]+)*$/i.test(text);
}

/** Dictionaries and word lists spell every apostrophe as the ASCII one. */
export function foldApostrophes(word: string): string {
  return word.replaceAll("’", "'");
}

export function normalizePersonalWord(input: string): string | undefined {
  if (input.length > MAX_PERSONAL_WORD_UNITS || !isEnglishWord(input)) return undefined;
  return foldApostrophes(input.toLowerCase());
}
