export const VERDICT_CACHE_ENTRIES = 4096;
const MAX_CACHED_WORD_UNITS = 128;

/** Dictionary-only LRU; a cache belongs to exactly one dictionary set. Words are keyed as given: the scanner folds apostrophes first. */
export function cacheVerdicts(check: (word: string) => boolean, capacity = VERDICT_CACHE_ENTRIES) {
  const verdicts = new Map<string, boolean>();
  return (word: string): boolean => {
    if (word.length > MAX_CACHED_WORD_UNITS || capacity === 0) return check(word);
    const cached = verdicts.get(word);
    if (cached !== undefined) verdicts.delete(word);
    const correct = cached ?? check(word);
    verdicts.set(word, correct);
    if (verdicts.size > capacity) {
      const oldest = verdicts.keys().next();
      if (!oldest.done) verdicts.delete(oldest.value);
    }
    return correct;
  };
}
