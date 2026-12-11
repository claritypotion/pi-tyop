import type { DisposableDictionary } from "./dictionary.ts";

type Pack = Pick<DisposableDictionary, "correct"> & Partial<Pick<DisposableDictionary, "dispose">>;

/** Owns the selected language packs and checks them in preference order. */
export class DictionarySet {
  readonly #packs = new Map<string, Pack>();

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
}
