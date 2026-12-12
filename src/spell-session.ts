import { DEFAULT_DICTIONARY_IDS, type SkippedDictionary } from "./dictionary.ts";
import type { PersonalWordEdit } from "./personal-word-file.ts";
import type { PersonalWords } from "./personal-words.ts";
import type { Range } from "./scan.ts";
import type { AsyncDictionary, Suggestion } from "./spell-worker-client.ts";

type WordLists = Pick<PersonalWords, "snapshot" | "revision" | "reloadSaved" | "editSession" | "editSaved" | "waitForSavedEdits">;
type Activation = {
  action: "on" | "off" | "sync-selection";
  ids?: readonly string[];
  checkEditor: () => AttachResult;
  prepareEditor?: ((isRequested: () => boolean) => AttachResult) | undefined;
  retryReplacedEditor?: boolean;
};
type DictionaryLoader = (ids: readonly string[], signal: AbortSignal) => Promise<AsyncDictionary>;
type AttachResult = "ready" | "draft-present" | "unsupported-editor" | "editor-replaced";
type ActivationResult =
  | { status: "on"; wordListUnreadable: boolean }
  | { status: "off" | "dictionary-failed" | Exclude<AttachResult, "ready"> }
  | { status: "coalesced" | "selection-unchanged" | "no-active-checker" | "closed" | "superseded" };

// A request owns only its new candidate, never a borrowed active checker.
type Request = {
  ids: readonly string[];
  controller: AbortController;
  candidate: AsyncDictionary | undefined;
  requiresActive: boolean;
  canProbeEditor: boolean;
};

function sameDictionaries(a: readonly string[] | undefined, b: readonly string[]): boolean {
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
    return this.#dictionaries !== undefined;
  }

  get activationState(): "on" | "loading" | "off" {
    return this.active ? "on" : this.#request ? "loading" : "off";
  }

  /** Selected dictionaries the active checker could not load. */
  get skippedDictionaries(): readonly SkippedDictionary[] {
    return (this.active ? this.#dictionaries?.skipped : undefined) ?? [];
  }

  get checker(): ((sample: string) => Promise<readonly Range[]>) | undefined {
    return this.active ? this.#scan : undefined;
  }

  /** Looks up the misspelling at an offset of the sample, with its replacements. */
  get suggester(): ((sample: string, offset: number) => Promise<Suggestion | undefined>) | undefined {
    return this.active ? this.#suggest : undefined;
  }

  get checkerVersion(): number {
    // Both counters only increase, so their sum advances whenever either changes.
    return this.#activationVersion + this.#personal.revision;
  }

  #scan = async (sample: string): Promise<readonly Range[]> => {
    const dictionaries = this.#dictionaries;
    if (!dictionaries) return [];
    return (await dictionaries.scan(sample, this.#personal.snapshot())).ranges;
  };

  #suggest = async (sample: string, offset: number): Promise<Suggestion | undefined> =>
    this.#dictionaries?.suggest(sample, offset, this.#personal.snapshot());

  #cancelRequest(next?: Request): void {
    const request = this.#request;
    this.#request = next;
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

  async activate({
    action, ids = DEFAULT_DICTIONARY_IDS, checkEditor, prepareEditor, retryReplacedEditor,
  }: Activation): Promise<ActivationResult> {
    if (this.closed) return { status: "closed" };
    if (action === "off") {
      this.#deactivate();
      return { status: "off" };
    }
    const previous = this.#dictionaries;
    const pending = this.#request;
    if (pending && sameDictionaries(pending.ids, ids)) {
      if (action !== "on" || !retryReplacedEditor || !prepareEditor || previous || !pending.canProbeEditor) {
        return { status: "coalesced" };
      }
      // A user retry may take over a displaced initial attachment. Don't
      // probe recursively or let a host callback's newer intent get clobbered.
      pending.canProbeEditor = false;
      let attachment: AttachResult;
      try { attachment = checkEditor(); } finally { pending.canProbeEditor = true; }
      if (this.#request !== pending) return { status: "superseded" };
      if (attachment !== "editor-replaced") return { status: "coalesced" };
    }
    const replacement = previous !== undefined && !sameDictionaries(previous.ids, ids);
    if (action === "sync-selection") {
      if (!previous && !this.#request) return { status: "no-active-checker" };
      if (previous && !replacement) {
        // Returning to the active selection only needs to cancel any pending swap.
        this.#cancelRequest();
        return { status: "selection-unchanged" };
      }
    }

    const request: Request = {
      ids: [...ids], controller: new AbortController(), candidate: undefined,
      requiresActive: this.active && (action === "sync-selection" || !replacement),
      canProbeEditor: false,
    };
    const editorFailure = (status: Exclude<AttachResult, "ready">): ActivationResult => {
      if (!replacement) this.#deactivate();
      return { status };
    };
    try {
      // Own the new intent before aborting the old request, whose callbacks
      // can themselves trigger another activation or turn checking off.
      this.#cancelRequest(request);
      if (this.#request !== request) return { status: "superseded" };
      // Prepare while it is still safe to install the editor wrapper, before
      // waiting for the worker. Recheck ownership after any host callback.
      const prepared = prepareEditor?.(() => this.#request === request);
      if (this.#request !== request) return { status: "superseded" };
      if (prepared && prepared !== "ready") return editorFailure(prepared);
      request.canProbeEditor = true;

      let dictionaries = previous;
      if (replacement || !dictionaries) {
        try {
          dictionaries = await this.#load(request.ids, request.controller.signal);
        } catch {
          return { status: this.#request === request ? "dictionary-failed" : "superseded" };
        }
        if (this.#request !== request) {
          if (dictionaries !== previous) dictionaries.dispose();
          return { status: "superseded" };
        }
        if (dictionaries !== previous) request.candidate = dictionaries;
      }

      let wordListUnreadable = false;
      try {
        await this.#personal.reloadSaved();
      } catch {
        wordListUnreadable = true;
      }
      if (this.#request !== request) return { status: "superseded" };

      // A worker that died before it had an owner could not report it.
      if (dictionaries.failed) return { status: "dictionary-failed" };
      const attachment = checkEditor();
      if (this.#request !== request) return { status: "superseded" };
      if (attachment !== "ready") return editorFailure(attachment);
      request.candidate = undefined; // Transfer ownership to the session.
      this.#dictionaries = dictionaries;
      if (dictionaries !== previous) {
        this.#activationVersion++;
        const published = dictionaries;
        published.onFailure(() => this.#checkerFailed(published));
        previous?.dispose();
      }
      return { status: "on", wordListUnreadable };
    } finally {
      if (this.#request === request) this.#cancelRequest();
    }
  }

  async editWord(
    action: PersonalWordEdit, word: string, temporary: boolean,
  ): Promise<(Awaited<ReturnType<WordLists["editSaved"]>> & { redraw: boolean }) | undefined> {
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
