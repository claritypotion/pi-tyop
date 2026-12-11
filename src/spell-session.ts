import { DEFAULT_DICTIONARY_IDS, type BuiltinDictionaryId } from "./dictionary.ts";
import type { LockReleaseNotice } from "./file-lock.ts";
import type { PersonalWordEdit } from "./personal-word-file.ts";
import type { PersonalWords } from "./personal-words.ts";
import type { Range } from "./scan.ts";
import type { AsyncDictionary } from "./spell-worker-client.ts";

type WordLists = Pick<PersonalWords, "snapshot" | "revision" | "reloadSaved" | "editSession" | "editSaved" | "waitForSavedEdits">;
type Activation = {
  action: "on" | "off" | "sync-selection";
  ids?: readonly BuiltinDictionaryId[];
  checkEditor: () => AttachResult;
  prepareEditor?: ((isRequested: () => boolean) => AttachResult) | undefined;
  retryReplacedEditor?: boolean;
};
type DictionaryLoader = (ids: readonly BuiltinDictionaryId[], signal: AbortSignal) => Promise<AsyncDictionary>;
type AttachResult = "ready" | "draft-present" | "unsupported-editor" | "editor-replaced";
type ActivationResult =
  | { status: "on"; wordListUnreadable: boolean }
  | { status: "off" | "dictionary-failed" | Exclude<AttachResult, "ready"> }
  | { status: "coalesced" | "selection-unchanged" | "no-active-checker" | "closed" | "superseded" };

// A request owns only its new candidate, never a borrowed active checker.
type Request = {
  ids: readonly BuiltinDictionaryId[];
  controller: AbortController;
  candidate: AsyncDictionary | undefined;
  requiresActive: boolean;
  canProbeEditor: boolean;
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

  get checker(): ((sample: string) => Promise<readonly Range[]>) | undefined {
    return this.active ? this.#scan : undefined;
  }

  get checkerVersion(): number {
    // Reserve the low bit to invalidate cached scans as soon as the worker fails.
    return 2 * (this.#activationVersion + this.#personal.revision) + Number(this.#dictionaries?.failed === true);
  }

  #scan = async (sample: string): Promise<readonly Range[]> => {
    const dictionaries = this.#dictionaries;
    if (!dictionaries || dictionaries.failed) return [];
    return (await dictionaries.scan(sample, this.#personal.snapshot())).ranges;
  };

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
      if (previous?.failed || (!previous && !this.#request)) return { status: "no-active-checker" };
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
      if (replacement || !dictionaries || dictionaries.failed) {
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

      if (dictionaries.failed) return { status: "dictionary-failed" };
      const attachment = checkEditor();
      if (this.#request !== request) return { status: "superseded" };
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
