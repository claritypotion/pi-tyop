import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_DICTIONARY_IDS } from "../src/dictionary.ts";
import { DictionarySet } from "../src/dictionary-set.ts";
import { PersonalWords } from "../src/personal-words.ts";
import { misspellingAt, scanMisspellings } from "../src/scan.ts";
import type { AsyncDictionary } from "../src/spell-worker-client.ts";
import { SpellSession } from "../src/spell-session.ts";

function asAsync(dictionaries: DictionarySet, ids: readonly string[] = DEFAULT_DICTIONARY_IDS): AsyncDictionary {
  return {
    ids,
    async scan(sample, personal) {
      return { ranges: scanMisspellings(sample, (word) => personal.words.includes(word.toLowerCase()) || dictionaries.correct(word)),
        dictionaryChecks: 0 };
    },
    async suggest(sample, offset, personal) {
      const found = misspellingAt(sample, offset, (word) => personal.words.includes(word.toLowerCase()) || dictionaries.correct(word), undefined);
      return found && { start: found.start, end: found.end, words: dictionaries.suggest(found.word) };
    },
    dispose: () => dictionaries.dispose(),
    failed: false,
    onFailure() {},
  };
}

async function accepts(session: SpellSession, word: string) {
  assert.ok(session.checker);
  return (await session.checker(word)).length === 0;
}

function english(dispose = () => {}, accepted = "hello", ids: readonly string[] = DEFAULT_DICTIONARY_IDS) {
  const dictionaries = new DictionarySet();
  dictionaries.add("test", { correct: (word) => word === accepted, suggest: () => [], dispose });
  return asAsync(dictionaries, ids);
}

function words(read = async () => new Set<string>()) {
  return new PersonalWords({ read, edit: () => assert.fail("Unexpected disk edit") });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const ready = () => "ready" as const;
const unexpectedAttach = () => assert.fail("Unexpected editor attachment");

test("off cancels an initial load, disposing a late candidate", async () => {
  const loading = deferred<AsyncDictionary>();
  const session = new SpellSession(words(), () => loading.promise);
  const first = session.activate({ action: "on", checkEditor: unexpectedAttach });
  assert.equal(session.checker, undefined);
  assert.deepEqual(await session.activate({ action: "off", checkEditor: unexpectedAttach }), { status: "off" });
  let disposed = 0;
  loading.resolve(english(() => disposed++));
  assert.equal((await first).status, "superseded");
  assert.equal(session.active, false);
  assert.equal(disposed, 1);
});

test("repeated on coalesces; a cancelled load cannot overwrite a newer activation", async () => {
  const stale = deferred<AsyncDictionary>();
  let loads = 0;
  const session = new SpellSession(words(), () => ++loads === 1 ? stale.promise : Promise.resolve(english()));
  const first = session.activate({ action: "on", checkEditor: unexpectedAttach });
  assert.equal((await session.activate({ action: "on", checkEditor: unexpectedAttach })).status, "coalesced");
  assert.equal(loads, 1);
  assert.deepEqual(await session.activate({ action: "off", checkEditor: unexpectedAttach }), { status: "off" });
  assert.deepEqual(await session.activate({ action: "on", checkEditor: ready }), { status: "on", wordListUnreadable: false });
  stale.reject(new Error("late stale error"));
  assert.equal((await first).status, "superseded");
  assert.equal(await accepts(session, "hello"), true);
  assert.equal(await accepts(session, "helo"), false);
});

test("a settings save supersedes the first worker even before there is an active checker", async () => {
  const older = deferred<AsyncDictionary>();
  const newer = deferred<AsyncDictionary>();
  const loads: { ids: readonly string[]; signal: AbortSignal }[] = [];
  const session = new SpellSession(words(), (ids, signal) => {
    loads.push({ ids, signal });
    return ids[0] === "en-US" ? older.promise : newer.promise;
  });
  const first = session.activate({ action: "on", checkEditor: unexpectedAttach, ids: ["en-US"] });
  assert.equal(session.active, false);
  const sameSelection = await session.activate({ action: "sync-selection", checkEditor: unexpectedAttach, ids: ["en-US"] });
  assert.equal(sameSelection.status, "coalesced");
  const saved = session.activate({ action: "sync-selection", checkEditor: ready, ids: ["en-GB"] });
  assert.deepEqual(loads.map(({ ids }) => ids), [["en-US"], ["en-GB"]]);
  assert.equal(loads[0]?.signal.aborted, true);
  newer.resolve(english(undefined, "colour", ["en-GB"]));
  assert.deepEqual(await saved, { status: "on", wordListUnreadable: false });
  let disposed = 0;
  older.resolve(english(() => disposed++, "color", ["en-US"]));
  assert.equal((await first).status, "superseded");
  assert.equal(disposed, 1);
  assert.equal(await accepts(session, "colour"), true);
  assert.equal(await accepts(session, "color"), false);
  await session.close();
});

test("a settings save never starts checking in a session that is off", async () => {
  const load = deferred<AsyncDictionary>();
  let loads = 0;
  const session = new SpellSession(words(), () => { loads++; return load.promise; });
  const sync = () => session.activate({ action: "sync-selection", checkEditor: unexpectedAttach, ids: ["en-GB"] });
  assert.equal((await sync()).status, "no-active-checker");
  assert.equal(loads, 0);
  const first = session.activate({ action: "on", checkEditor: unexpectedAttach, ids: ["en-US"] });
  await session.activate({ action: "off", checkEditor: unexpectedAttach });
  assert.equal((await sync()).status, "no-active-checker");
  assert.equal(loads, 1);
  load.resolve(english());
  assert.equal((await first).status, "superseded");
  assert.equal(session.active, false);
});

test("saving the already active selection cancels a pending swap back to a different selection", async () => {
  const load = deferred<AsyncDictionary>();
  let loads = 0;
  let discarded = 0;
  const session = new SpellSession(words(), () => ++loads === 1 ? Promise.resolve(english()) : load.promise);
  await session.activate({ action: "on", checkEditor: ready });
  const syncDefault = () => session.activate({ action: "sync-selection", checkEditor: unexpectedAttach });
  assert.equal((await syncDefault()).status, "selection-unchanged");
  assert.equal(loads, 1);
  const swap = session.activate({ action: "sync-selection", checkEditor: unexpectedAttach, ids: ["en-GB"] });
  assert.equal((await syncDefault()).status, "selection-unchanged");
  assert.equal(loads, 2);
  load.resolve(english(() => discarded++, "colour", ["en-GB"]));
  assert.equal((await swap).status, "superseded");
  assert.equal(discarded, 1);
  assert.equal(await accepts(session, "hello"), true);
  assert.equal(await accepts(session, "colour"), false);
  await session.close();
});

test("a load failure can be retried, and refusing an editor leaves checking off", async () => {
  let loads = 0;
  const session = new SpellSession(words(), async () => {
    if (++loads === 1) throw new Error("load failed");
    return english();
  });
  assert.deepEqual(await session.activate({ action: "on", checkEditor: unexpectedAttach }), { status: "dictionary-failed" });
  const refused = await session.activate({ action: "on", checkEditor: () => "draft-present" });
  assert.equal(refused.status, "draft-present");
  assert.equal(session.checker, undefined);
  assert.deepEqual(await session.activate({ action: "on", checkEditor: ready }), { status: "on", wordListUnreadable: false });
});

test("explicit on refreshes saved words without reloading active dictionaries", async () => {
  let reads = 0;
  let loads = 0;
  const session = new SpellSession(words(async () => {
    if (++reads === 2) throw new Error("read failed");
    return new Set(["savedword"]);
  }), async () => { loads++; return english(); });
  const enable = () => session.activate({ action: "on", checkEditor: ready });
  assert.deepEqual(await enable(), { status: "on", wordListUnreadable: false });
  assert.deepEqual(await enable(), { status: "on", wordListUnreadable: true });
  assert.equal(loads, 1);
  assert.equal(await accepts(session, "savedword"), true);
});

test("changing active dictionaries keeps the old checker until the new set is ready", async () => {
  let retired = 0;
  const original = new DictionarySet();
  original.add("test", { correct: (word) => word === "hello", suggest: () => [], dispose: () => retired++ });
  original.add("extra", { correct: (word) => word === "color", suggest: () => [] });
  const load = deferred<AsyncDictionary>();
  const session = new SpellSession(words(), (ids) => ids.length === 2 ? Promise.resolve(asAsync(original)) : load.promise);
  await session.activate({ action: "on", checkEditor: ready });
  await session.editWord("add", "tyop", true);
  const version = session.checkerVersion;
  const switching = session.activate({ action: "sync-selection", checkEditor: ready, ids: ["en-GB"] });
  const duplicate = await session.activate({
    action: "on", retryReplacedEditor: true, checkEditor: unexpectedAttach, prepareEditor: unexpectedAttach, ids: ["en-GB"],
  });
  assert.equal(duplicate.status, "coalesced");
  assert.equal(session.activationState, "on");
  assert.equal(await accepts(session, "color"), true);
  assert.equal(session.checkerVersion, version);
  assert.equal(retired, 0);

  load.resolve(english(undefined, "colour", ["en-GB"]));
  assert.deepEqual(await switching, { status: "on", wordListUnreadable: false });
  assert.equal(await accepts(session, "color"), false);
  assert.equal(await accepts(session, "colour"), true);
  assert.equal(await accepts(session, "tyop"), true);
  assert.ok(session.checkerVersion > version);
  assert.equal(retired, 1);
});

test("failed dictionary replacement preserves active checking", async () => {
  const load = deferred<AsyncDictionary>();
  const session = new SpellSession(words(), (ids) => ids.length === 2 ? Promise.resolve(english()) : load.promise);
  await session.activate({ action: "on", checkEditor: ready });
  const version = session.checkerVersion;
  const switching = session.activate({ action: "sync-selection", checkEditor: unexpectedAttach, ids: ["en-GB"] });
  load.reject(new Error("load failed"));
  assert.deepEqual(await switching, { status: "dictionary-failed" });
  assert.equal(await accepts(session, "hello"), true);
  assert.equal(session.checkerVersion, version);
});

test("a crashed checker invalidates its version and explicit on can replace it", async () => {
  let loads = 0;
  let retired = 0;
  let fail: (() => void) | undefined;
  const original = { ...english(() => retired++), onFailure(listener: () => void) { fail = listener; } };
  const session = new SpellSession(words(), async () => ++loads === 1 ? original : english());
  await session.activate({ action: "on", checkEditor: ready });
  const version = session.checkerVersion;
  assert.ok(fail);
  fail();
  assert.equal(session.active, false);
  assert.ok(session.checkerVersion > version);
  const failedVersion = session.checkerVersion;
  assert.deepEqual(await session.activate({ action: "on", checkEditor: ready }), { status: "on", wordListUnreadable: false });
  assert.equal(loads, 2);
  assert.equal(retired, 1);
  assert.ok(session.checkerVersion > failedVersion);
  await session.close();
});

test("an active worker crash cancels a settings-driven swap and leaves later settings saves off", async () => {
  const candidate = deferred<AsyncDictionary>();
  let fail: (() => void) | undefined;
  let swapSignal: AbortSignal | undefined;
  let loads = 0;
  let warnings = 0;
  let discarded = 0;
  const session = new SpellSession(words(), async (_ids, signal) => {
    if (++loads === 1) return { ...english(), onFailure(listener) { fail = listener; } };
    swapSignal = signal;
    return candidate.promise;
  }, () => warnings++);
  await session.activate({ action: "on", checkEditor: ready });
  const swap = session.activate({ action: "sync-selection", checkEditor: unexpectedAttach, ids: ["en-GB"] });
  assert.ok(fail);
  fail();
  fail();
  assert.equal(warnings, 1);
  assert.equal(swapSignal?.aborted, true);
  assert.equal(session.active, false);
  assert.equal(session.checker, undefined);
  const saved = await session.activate({ action: "sync-selection", checkEditor: unexpectedAttach, ids: ["en-US"] });
  assert.equal(saved.status, "no-active-checker");
  assert.equal(loads, 2);
  candidate.resolve(english(() => discarded++));
  assert.equal((await swap).status, "superseded");
  assert.equal(discarded, 1);
  await session.close();
});

test("an editor swap refused over a draft releases the candidate and keeps the previous checker", async () => {
  let retired = 0;
  let discarded = 0;
  const session = new SpellSession(words(), async (ids) => english(ids.length === 2 ? () => retired++ : () => discarded++));
  await session.activate({ action: "on", checkEditor: ready });
  const version = session.checkerVersion;
  const refused = await session.activate({ action: "sync-selection", checkEditor: () => "draft-present", ids: ["en-GB"] });
  assert.equal(refused.status, "draft-present");
  assert.equal(await accepts(session, "helo"), false);
  assert.equal(session.checkerVersion, version);
  assert.equal(retired, 0);
  assert.equal(discarded, 1);
  await session.close();
  await session.close();
  assert.equal(retired, 1);
});

test("turning checking off disposes the active set and cancels a pending dictionary replacement", async () => {
  let retired = 0;
  let discarded = 0;
  const load = deferred<AsyncDictionary>();
  const session = new SpellSession(words(), (ids) => ids.length === 2 ? Promise.resolve(english(() => retired++)) : load.promise);
  await session.activate({ action: "on", checkEditor: ready });
  const oldChecker = session.checker;
  const switching = session.activate({ action: "sync-selection", checkEditor: unexpectedAttach, ids: ["en-GB"] });
  assert.deepEqual(await session.activate({ action: "off", checkEditor: unexpectedAttach }), { status: "off" });
  assert.equal(retired, 1);
  assert.deepEqual(await oldChecker?.("helo"), []); // A borrowed callback must never access a disposed checker.
  load.resolve(english(() => discarded++));
  assert.equal((await switching).status, "superseded");
  assert.equal(session.checker, undefined);
  assert.equal(discarded, 1);
});

for (const stopDuring of ["ownership check", "abort callback"] as const) {
  test(`turning off during the retry's ${stopDuring} prevents a new attachment and load`, async () => {
    const load = deferred<AsyncDictionary>();
    let loads = 0;
    let disposed = 0;
    let stopped: ReturnType<SpellSession["activate"]> | undefined;
    const stop = () => { stopped = session.activate({ action: "off", checkEditor: unexpectedAttach }); };
    const session = new SpellSession(words(), (_ids, signal) => {
      loads++;
      if (stopDuring === "abort callback") signal.addEventListener("abort", stop, { once: true });
      return load.promise;
    });
    const first = session.activate({ action: "on", checkEditor: unexpectedAttach, prepareEditor: ready });
    const retry = await session.activate({
      action: "on", retryReplacedEditor: true, prepareEditor: unexpectedAttach,
      checkEditor() {
        if (stopDuring === "ownership check") stop();
        return "editor-replaced";
      },
    });
    assert.deepEqual(await stopped, { status: "off" });
    assert.equal(retry.status, "superseded");
    assert.equal(loads, 1);
    load.resolve(english(() => disposed++));
    assert.equal((await first).status, "superseded");
    assert.equal(disposed, 1);
    assert.equal(session.activationState, "off");
  });
}

test("turning off during editor preparation supersedes activation before loading", async () => {
  const session = new SpellSession(words(), () => assert.fail("Unexpected worker load"));
  let stopped: ReturnType<SpellSession["activate"]> | undefined;
  const result = await session.activate({
    action: "on",
    checkEditor: unexpectedAttach,
    prepareEditor() {
      assert.equal(session.activationState, "loading");
      stopped = session.activate({ action: "off", checkEditor: unexpectedAttach });
      return "ready";
    },
  });
  assert.deepEqual(await stopped, { status: "off" });
  assert.equal(result.status, "superseded");
  assert.equal(session.activationState, "off");
});

test("a reentrant activation from attach releases only the superseded candidate", async () => {
  const disposed: string[] = [];
  const tracked = (name: string) => english(() => disposed.push(name));
  const session = new SpellSession(words(), async (ids) => tracked(ids.length === 2 ? "active" : ids[0] === "en-US" ? "older" : "newer"));
  await session.activate({ action: "on", checkEditor: ready });
  let newer: ReturnType<SpellSession["activate"]> | undefined;
  const older = session.activate({
    action: "on", ids: ["en-US"],
    checkEditor() {
      newer = session.activate({ action: "sync-selection", checkEditor: ready, ids: ["en-GB"] });
      assert.deepEqual(disposed, ["older"]);
      assert.equal(session.active, true);
      return "ready";
    },
  });
  assert.equal((await older).status, "superseded");
  assert.deepEqual(await newer, { status: "on", wordListUnreadable: false });
  assert.deepEqual(disposed, ["older", "active"]);
  await session.close();
  assert.deepEqual(disposed, ["older", "active", "newer"]);
});

test("shutdown from attach never publishes the checker and disposes it once", async () => {
  let disposed = 0;
  const session = new SpellSession(words(), async () => english(() => disposed++));
  let closed: Promise<void> | undefined;
  const result = await session.activate({
    action: "on",
    checkEditor() {
      closed = session.close();
      assert.equal(disposed, 1);
      return "ready";
    },
  });
  assert.equal(result.status, "superseded");
  await closed;
  assert.equal(session.closed, true);
  assert.equal(disposed, 1);
});

test("throwing attachment releases the candidate, preserving the old active set", async () => {
  let disposed = 0;
  const session = new SpellSession(words(), async (ids) => english(ids.length === 2 ? undefined : () => disposed++));
  await session.activate({ action: "on", checkEditor: ready });
  await assert.rejects(session.activate({
    action: "sync-selection", ids: ["en-GB"], checkEditor() { throw new Error("attach failed"); },
  }), /attach failed/);
  assert.equal(disposed, 1);
  assert.equal(await accepts(session, "helo"), false);
});

test("personal-word changes version the checker; no-ops do not invalidate it", async () => {
  const session = new SpellSession(words(), async () => english());
  await session.activate({ action: "on", checkEditor: ready });
  const originalVersion = session.checkerVersion;
  assert.deepEqual(await session.editWord("add", "tyop", true), { changed: true, redraw: true });
  assert.equal(await accepts(session, "tyop"), true);
  const revised = session.checkerVersion;
  assert.ok(revised > originalVersion);
  assert.deepEqual(await session.editWord("add", "tyop", true), { changed: false, redraw: false });
  assert.equal(session.checkerVersion, revised);
  await session.activate({ action: "off", checkEditor: unexpectedAttach });
  assert.deepEqual(await session.editWord("remove", "tyop", true), { changed: true, redraw: false });
});

test("shutdown prevents late attachment and drains already-queued personal edits", async () => {
  const reading = deferred<Set<string>>();
  const readStarted = deferred<void>();
  const writing = deferred<{ words: Set<string>; changed: boolean }>();
  let disposed = 0;
  const session = new SpellSession(new PersonalWords({
    read() { readStarted.resolve(); return reading.promise; },
    edit: () => writing.promise,
  }), async () => english(() => disposed++));
  const activating = session.activate({ action: "on", checkEditor: unexpectedAttach });
  await readStarted.promise;
  const editing = session.editWord("add", "tyop", false);
  const closed = session.close();
  assert.equal(session.closed, true);
  assert.equal(disposed, 1);
  assert.equal((await session.activate({ action: "on", checkEditor: unexpectedAttach })).status, "closed");
  reading.resolve(new Set());
  assert.equal((await activating).status, "superseded");
  writing.resolve({ words: new Set(["tyop"]), changed: true });
  assert.equal(await editing, undefined);
  await closed;
});
