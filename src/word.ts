const MAX_PERSONAL_WORD_UNITS = 128;

/** ASCII letters with inner apostrophes: the tokens every dictionary can check. */
export function isEnglishWord(text: string): boolean {
  return /^[a-z]+(?:['’][a-z]+)*$/i.test(text);
}

/** Letters of any alphabet with inner apostrophes: the only tokens Tyop checks or saves. */
export function isWord(text: string): boolean {
  return /^[\p{L}\p{M}]+(?:['’][\p{L}\p{M}]+)*$/u.test(text);
}

/** Dictionaries and word lists spell every apostrophe as the ASCII one. */
export function foldApostrophes(word: string): string {
  return word.replaceAll("’", "'");
}

export function normalizePersonalWord(input: string): string | undefined {
  if (input.length > MAX_PERSONAL_WORD_UNITS || !isWord(input)) return undefined;
  return foldApostrophes(input.normalize("NFC").toLowerCase());
}
