import type { LockReleaseNotice } from "./file-lock.ts";
import { normalizePersonalWord, type PersonalWordEdit, type PersonalWordFile } from "./personal-word-file.ts";

export type PersonalSnapshot = { readonly words: readonly string[] };

/** Session and saved allowlists, layered on top of both bundled English packs. */
export class PersonalWords {
  readonly #file: Pick<PersonalWordFile, "read" | "edit">;
  readonly #session = new Set<string>();
  #saved = new Set<string>();
  #revision = 0;
  #snapshot: PersonalSnapshot | undefined;
  #tail: Promise<void> = Promise.resolve();
  #pendingEdit: Promise<void> | undefined;

  constructor(file: Pick<PersonalWordFile, "read" | "edit">) {
    this.#file = file;
  }

  get revision(): number {
    return this.#revision;
  }

  snapshot(): PersonalSnapshot {
    return this.#snapshot ??= { words: [...new Set([...this.#session, ...this.#saved])] };
  }

  accepts(word: string): boolean {
    if (!this.#session.size && !this.#saved.size) return false;
    const normalized = normalizePersonalWord(word);
    return normalized !== undefined && (this.#session.has(normalized) || this.#saved.has(normalized));
  }

  editSession(word: string, action: PersonalWordEdit): boolean {
    const normalized = normalizePersonalWord(word);
    if (normalized === undefined) throw new TypeError("Expected a single English word");
    if (action === "add") {
      if (this.#session.has(normalized)) return false;
      this.#session.add(normalized);
    } else if (!this.#session.delete(normalized)) {
      return false;
    }
    this.#snapshot = undefined;
    this.#revision++;
    return true;
  }

  reloadSaved(): Promise<void> {
    return this.#queue(async () => this.#replaceSaved(await this.#file.read()));
  }

  editSaved(word: string, action: PersonalWordEdit): Promise<{ changed: boolean } & LockReleaseNotice> {
    const result = this.#queue(async () => {
      const { words, ...outcome } = await this.#file.edit(word, action);
      this.#replaceSaved(words); // Include changes from other Pi processes, even on a no-op.
      return outcome;
    });
    // Writes are ordered, so completion of the last one covers earlier writes.
    this.#pendingEdit = this.#tail;
    return result;
  }

  async waitForSavedEdits(timeoutMs = 1500): Promise<void> {
    const pending = this.#pendingEdit;
    if (!pending) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); });
    try {
      await Promise.race([pending, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  #replaceSaved(words: Set<string>): void {
    if (words.size === this.#saved.size && [...words].every((word) => this.#saved.has(word))) return;
    this.#saved = words;
    this.#snapshot = undefined;
    this.#revision++;
  }

  #queue<T>(action: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(action);
    this.#tail = result.then(() => {}, () => {});
    return result;
  }
}
