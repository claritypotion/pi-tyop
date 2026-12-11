import { DEFAULT_DICTIONARY_IDS, type BuiltinDictionaryId } from "./dictionary.ts";
import type { LockReleaseNotice } from "./file-lock.ts";
import type { PersonalWordEdit } from "./personal-word-file.ts";
import type { PersonalWords } from "./personal-words.ts";
import type { Range } from "./scan.ts";
import type { AsyncDictionary } from "./spell-worker-client.ts";

type WordLists = Pick<PersonalWords, "snapshot" | "revision" | "reloadSaved" | "editSession" | "editSaved" | "waitForSavedEdits">;
type Activation = "toggle" | "on" | "off" | "sync-selection";
type DictionaryLoader = (ids: readonly BuiltinDictionaryId[], signal: AbortSignal) => Promise<AsyncDictionary>;
type AttachResult = "ready" | "draft-present" | "unsupported-editor" | "editor-replaced";
type ActivationResult =
  | { status: "on"; wordListUnreadable: boolean }
  | { status: "off" | "dictionary-failed" | Exclude<AttachResult, "ready"> };

// A request owns only its new candidate, never a borrowed active checker.
type Request = {
  ids: readonly BuiltinDictionaryId[];
  controller: AbortController;
  candidate: AsyncDictionary | undefined;
  requiresActive: boolean;
};

function sameDictionaries(a: readonly string[] | undefined, b: readonly BuiltinDictionaryId[]): boolean {
  return a?.length === b.length && a.every((id, index) => id === b[index]);
}

/** Owns activation intent and the active checker. It knows nothing about Pi or rendering. */
export class SpellSession {
  #closed = false;
  #dictionaries: AsyncDictionary | undefined;
  #request: Request | undefined;
  #activationVersion = 0;

  readonly #personal: WordLists;
  readonly #load: DictionaryLoader;
  readonly #onCheckerFailure: (() => void) | undefined;

  constructor(personal: WordLists, load: DictionaryLoader, onCheckerFailure?: () => void) {
    this.#personal = personal;
    this.#load = load;
    this.#onCheckerFailure = onCheckerFailure;
  }

  get closed(): boolean {
    return this.#closed;
  }

  get active(): boolean {
    return this.#dictionaries !== undefined && !this.#dictionaries.failed;
  }

  get activationState(): "on" | "loading" | "off" {
    return this.active ? "on" : this.#request ? "loading" : "off";
  }

  get activeDictionaryIds(): readonly string[] | undefined {
    return this.active ? this.#dictionaries?.ids : undefined;
  }

  get checker(): ((sample: string) => Promise<readonly Range[]>) | undefined {
    return this.active ? this.#scan : undefined;
  }

  get checkerVersion(): number {
    return 2 * (this.#activationVersion + this.#personal.revision) + Number(this.#dictionaries?.failed === true);
  }

  #scan = async (sample: string): Promise<readonly Range[]> => {
    const dictionaries = this.#dictionaries;
    if (!dictionaries || dictionaries.failed) return [];
    return (await dictionaries.scan(sample, this.#personal.snapshot())).ranges;
  };

  #cancelRequest(): void {
    const request = this.#request;
    this.#request = undefined;
    const candidate = request?.candidate;
    if (request) {
      request.candidate = undefined;
      request.controller.abort();
    }
    candidate?.dispose();
  }

  #deactivate(): void {
    const previous = this.#dictionaries;
    this.#dictionaries = undefined;
    if (previous) this.#activationVersion++;
    try { this.#cancelRequest(); } finally { previous?.dispose(); }
  }

  #checkerFailed(checker: AsyncDictionary): void {
    if (this.#dictionaries !== checker) return;
    this.#dictionaries = undefined;
    this.#activationVersion++;
    try {
      // A settings swap must not turn checking back on after the active worker dies.
      if (this.#request?.requiresActive) this.#cancelRequest();
    } finally {
      checker.dispose();
      this.#onCheckerFailure?.();
    }
  }

  async activate(
    action: Activation, checkEditor: () => AttachResult, ids: readonly BuiltinDictionaryId[] = DEFAULT_DICTIONARY_IDS,
    prepareEditor?: () => AttachResult,
  ): Promise<ActivationResult | undefined> {
    if (this.closed) return undefined;
    if (action === "off" || (action === "toggle" && (this.active || this.#request))) {
      this.#deactivate();
      return { status: "off" };
    }
    const previous = this.#dictionaries;
    if (sameDictionaries(this.#request?.ids, ids)) return undefined; // Coalesce identical in-flight selections.
    const replacement = previous !== undefined && !sameDictionaries(previous.ids, ids);
    if (action === "sync-selection" && (previous?.failed || (!this.#request && !replacement))) return undefined;

    this.#cancelRequest();
    // A save returning to the already active selection only needs to cancel
    // the pending swap. A first activation has no previous checker to reuse.
    if (action === "sync-selection" && previous && !replacement) return undefined;
    const request: Request = {
      ids: [...ids], controller: new AbortController(), candidate: undefined,
      requiresActive: this.active && (action === "sync-selection" || !replacement),
    };
    this.#request = request;
    const editorFailure = (status: Exclude<AttachResult, "ready">): ActivationResult => {
      if (!replacement) this.#deactivate();
      return { status };
    };
    try {
      // Prepare while it is still safe to install the editor wrapper, before
      // waiting for the worker. Recheck ownership after any host callback.
      const prepared = prepareEditor?.();
      if (this.#request !== request) return undefined;
      if (prepared && prepared !== "ready") return editorFailure(prepared);

      let dictionaries = previous;
      if (replacement || !dictionaries || dictionaries.failed) {
        try {
          dictionaries = await this.#load(request.ids, request.controller.signal);
        } catch {
          return this.#request === request ? { status: "dictionary-failed" } : undefined;
        }
        if (this.#request !== request) {
          if (dictionaries !== previous) dictionaries.dispose();
          return undefined;
        }
        if (dictionaries !== previous) request.candidate = dictionaries;
      }

      let wordListUnreadable = false;
      try {
        await this.#personal.reloadSaved();
      } catch {
        wordListUnreadable = true;
      }
      if (this.#request !== request) return undefined;

      if (dictionaries.failed) return { status: "dictionary-failed" };
      const attachment = checkEditor();
      if (this.#request !== request) return undefined;
      if (attachment !== "ready") return editorFailure(attachment);
      request.candidate = undefined; // Transfer ownership to the session.
      this.#dictionaries = dictionaries;
      if (dictionaries !== previous) {
        this.#activationVersion++;
        const published = dictionaries;
        published.onFailure?.(() => this.#checkerFailed(published));
        previous?.dispose();
      }
      return { status: "on", wordListUnreadable };
    } finally {
      if (this.#request === request) this.#cancelRequest();
    }
  }

  async editWord(
    action: PersonalWordEdit, word: string, temporary: boolean,
  ): Promise<({ changed: boolean; redraw: boolean } & LockReleaseNotice) | undefined> {
    if (this.closed) return undefined;
    const before = this.#personal.revision;
    const outcome = temporary ? { changed: this.#personal.editSession(word, action) } : await this.#personal.editSaved(word, action);
    if (this.closed) return undefined;
    return { ...outcome, redraw: this.active && this.#personal.revision !== before };
  }

  async close(): Promise<void> {
    this.#closed = true;
    try { this.#deactivate(); } finally { await this.#personal.waitForSavedEdits(); }
  }
}
