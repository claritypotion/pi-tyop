import type { Dictionary, DisposableDictionary } from "./dictionary.ts";

type Pack = Dictionary & Partial<DisposableDictionary>;

/** Owns the active language packs for one extension session, in preference order. */
export class DictionarySet implements Dictionary {
  readonly #packs = new Map<string, Pack>();
  #revision = 0;

  get ids(): readonly string[] {
    return [...this.#packs.keys()];
  }

  get revision(): number {
    return this.#revision;
  }

  /** Transfers ownership only on success. */
  add(id: string, dictionary: Pack): void {
    if (!id.trim()) throw new Error("Dictionary ID must not be empty");
    if (this.#packs.has(id)) throw new Error(`Dictionary already active: ${id}`);
    this.#packs.set(id, dictionary);
    this.#revision++;
  }

  remove(id: string): boolean {
    const pack = this.#packs.get(id);
    if (!pack) return false;
    this.#packs.delete(id);
    this.#revision++;
    pack.dispose?.();
    return true;
  }

  dispose(): void {
    if (!this.#packs.size) return;
    const packs = [...this.#packs.values()];
    this.#packs.clear();
    this.#revision++;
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

  suggest(word: string): string[] {
    if (this.correct(word)) return [];
    const unique = new Set<string>();
    for (const dictionary of this.#packs.values()) {
      for (const suggestion of dictionary.suggest(word)) unique.add(suggestion);
    }
    return [...unique];
  }
}
