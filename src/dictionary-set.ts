type Pack = { correct(word: string): boolean; suggest(word: string): string[]; dispose?(): void; letters?: Uint8Array };

/** How many replacements one word is offered. */
const MAX_SUGGESTIONS = 5;

/** Owns the selected language packs and checks them in preference order. */
export class DictionarySet {
  readonly #packs = new Map<string, Pack>();

  /** Non-ASCII UTF-16 code units some active pack can spell; undefined if none can. */
  get letters(): Uint8Array | undefined {
    const tables = [...this.#packs.values()].flatMap(({ letters }) => letters ?? []);
    if (tables.length < 2) return tables[0];
    const union = new Uint8Array(0x10000);
    for (const table of tables) table.forEach((used, unit) => { if (used) union[unit] = 1; });
    return union;
  }

  /** Transfers ownership only on success. */
  add(id: string, dictionary: Pack): void {
    if (!id.trim()) throw new Error("Dictionary ID must not be empty");
    if (this.#packs.has(id)) throw new Error(`Dictionary already active: ${id}`);
    this.#packs.set(id, dictionary);
  }

  dispose(): void {
    if (!this.#packs.size) return;
    const packs = [...this.#packs.values()];
    this.#packs.clear();
    const errors: unknown[] = [];
    for (const pack of packs) {
      try { pack.dispose?.(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, "Could not dispose dictionary packs");
  }

  correct(word: string): boolean {
    if (!this.#packs.size) return true; // Checking is disabled, not a miss on every word.
    for (const dictionary of this.#packs.values()) {
      if (dictionary.correct(word)) return true;
    }
    return false;
  }

  /** Replacements for a rejected word: each pack's best first, taking turns in preference order, without repeats. */
  suggest(word: string): string[] {
    const lists = [...this.#packs.values()].map((pack) => pack.suggest(word));
    const merged = new Set<string>();
    for (let rank = 0; merged.size < MAX_SUGGESTIONS && lists.some((list) => rank < list.length); rank++) {
      for (const list of lists) {
        const candidate = list[rank];
        if (candidate !== undefined && merged.size < MAX_SUGGESTIONS) merged.add(candidate);
      }
    }
    return [...merged];
  }
}
