import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_DICTIONARY_IDS, type BuiltinDictionaryId } from "../src/dictionary.ts";
import { DictionarySet } from "../src/dictionary-set.ts";
import { PersonalWords } from "../src/personal-words.ts";
import { scanMisspellings } from "../src/scan.ts";
import type { AsyncDictionary } from "../src/spell-worker-client.ts";
import { SpellSession } from "../src/spell-session.ts";

function asAsync(dictionaries: DictionarySet, ids: readonly BuiltinDictionaryId[] = DEFAULT_DICTIONARY_IDS): AsyncDictionary {
  return {
    ids,
    async scan(sample, personal) {
      return { ranges: scanMisspellings(sample, (word) => personal.words.includes(word.toLowerCase()) || dictionaries.correct(word)),
        dictionaryChecks: 0 };
    },
    dispose: () => dictionaries.dispose(),
  };
}

async function accepts(session: SpellSession, word: string) {
  assert.ok(session.checker);
  return (await session.checker(word)).length === 0;
}

function english(dispose = () => {}) {
  const dictionaries = new DictionarySet();
  dictionaries.add("test", { correct: (word) => word === "hello", suggest: () => [], dispose });
  return asAsync(dictionaries);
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

test("toggle tracks activation intent even while dictionaries are loading", async () => {
  const loading = deferred<AsyncDictionary>();
  const session = new SpellSession(words(), () => loading.promise);
  const first = session.activate("toggle", unexpectedAttach);
  assert.equal(session.checker, undefined);
  assert.deepEqual(await session.activate("toggle", unexpectedAttach), { status: "off" });
  let disposed = 0;
  loading.resolve(english(() => disposed++));
  assert.equal(await first, undefined);
  assert.equal(session.active, false);
  assert.equal(disposed, 1);
});

test("repeated on coalesces; a cancelled load cannot overwrite a newer activation", async () => {
  const stale = deferred<AsyncDictionary>();
  let loads = 0;
  const session = new SpellSession(words(), () => ++loads === 1 ? stale.promise : Promise.resolve(english()));
  const first = session.activate("on", unexpectedAttach);
  assert.equal(await session.activate("on", unexpectedAttach), undefined);
  assert.equal(loads, 1);
  assert.deepEqual(await session.activate("off", unexpectedAttach), { status: "off" });
  assert.deepEqual(await session.activate("on", ready), { status: "on", wordListUnreadable: false });
  stale.reject(new Error("late stale error"));
  assert.equal(await first, undefined);
  assert.equal(await accepts(session, "hello"), true);
  assert.equal(await accepts(session, "helo"), false);
});

test("a settings save supersedes the first worker even before there is an active checker", async () => {
  const older = deferred<AsyncDictionary>();
  const newer = deferred<AsyncDictionary>();
  const loads: { ids: readonly BuiltinDictionaryId[]; signal: AbortSignal }[] = [];
  const session = new SpellSession(words(), (ids, signal) => {
    loads.push({ ids, signal });
    return ids[0] === "en-US" ? older.promise : newer.promise;
  });
  const first = session.activate("on", unexpectedAttach, ["en-US"]);
  assert.equal(session.active, false);
  assert.equal(await session.activate("sync-selection", unexpectedAttach, ["en-US"]), undefined);
  const saved = session.activate("sync-selection", ready, ["en-GB"]);
  assert.deepEqual(loads.map(({ ids }) => ids), [["en-US"], ["en-GB"]]);
  assert.equal(loads[0]?.signal.aborted, true);
  newer.resolve({ ...english(), ids: ["en-GB"] });
  assert.deepEqual(await saved, { status: "on", wordListUnreadable: false });
  let disposed = 0;
  older.resolve({ ...english(() => disposed++), ids: ["en-US"] });
  assert.equal(await first, undefined);
  assert.equal(disposed, 1);
  assert.deepEqual(session.activeDictionaryIds, ["en-GB"]);
  await session.close();
});

test("a settings save never starts checking in a session that is off", async () => {
  const load = deferred<AsyncDictionary>();
  let loads = 0;
  const session = new SpellSession(words(), () => { loads++; return load.promise; });
  assert.equal(await session.activate("sync-selection", unexpectedAttach, ["en-GB"]), undefined);
  assert.equal(loads, 0);
  const first = session.activate("on", unexpectedAttach, ["en-US"]);
  await session.activate("off", unexpectedAttach);
  assert.equal(await session.activate("sync-selection", unexpectedAttach, ["en-GB"]), undefined);
  assert.equal(loads, 1);
  load.resolve(english());
  assert.equal(await first, undefined);
  assert.equal(session.active, false);
});

test("saving the already active selection cancels a pending swap back to a different selection", async () => {
  const load = deferred<AsyncDictionary>();
  let loads = 0;
  let discarded = 0;
  const session = new SpellSession(words(), () => ++loads === 1 ? Promise.resolve(english()) : load.promise);
  await session.activate("on", ready);
  const swap = session.activate("sync-selection", unexpectedAttach, ["en-GB"]);
  assert.equal(await session.activate("sync-selection", unexpectedAttach), undefined);
  assert.equal(loads, 2);
  load.resolve({ ...english(() => discarded++), ids: ["en-GB"] });
  assert.equal(await swap, undefined);
  assert.equal(discarded, 1);
  assert.deepEqual(session.activeDictionaryIds, DEFAULT_DICTIONARY_IDS);
  await session.close();
});

test("a load failure can be retried, and refusing an editor leaves checking off", async () => {
  let loads = 0;
  const session = new SpellSession(words(), async () => {
    if (++loads === 1) throw new Error("load failed");
    return english();
  });
  assert.deepEqual(await session.activate("on", unexpectedAttach), { status: "dictionary-failed" });
  assert.deepEqual(await session.activate("on", () => "draft-present"), { status: "draft-present" });
  assert.equal(session.checker, undefined);
  assert.deepEqual(await session.activate("on", ready), { status: "on", wordListUnreadable: false });
});

test("explicit on refreshes saved words without reloading active dictionaries", async () => {
  let reads = 0;
  let loads = 0;
  const session = new SpellSession(words(async () => {
    if (++reads === 2) throw new Error("read failed");
    return new Set(["savedword"]);
  }), async () => { loads++; return english(); });
  assert.deepEqual(await session.activate("on", ready), { status: "on", wordListUnreadable: false });
  assert.deepEqual(await session.activate("on", ready), { status: "on", wordListUnreadable: true });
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
  await session.activate("on", ready);
  await session.editWord("add", "tyop", true);
  const version = session.checkerVersion;
  const switching = session.activate("sync-selection", ready, ["en-GB"]);
  assert.equal(await accepts(session, "color"), true);
  assert.equal(session.checkerVersion, version);
  assert.equal(retired, 0);

  const replacement = new DictionarySet();
  replacement.add("en-GB", { correct: (word) => word === "colour", suggest: () => [] });
  load.resolve(asAsync(replacement, ["en-GB"]));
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
  await session.activate("on", ready);
  const version = session.checkerVersion;
  const switching = session.activate("sync-selection", unexpectedAttach, ["en-GB"]);
  load.reject(new Error("load failed"));
  assert.deepEqual(await switching, { status: "dictionary-failed" });
  assert.equal(await accepts(session, "hello"), true);
  assert.equal(session.checkerVersion, version);
});

test("a crashed checker invalidates its version and explicit on can replace it", async () => {
  let loads = 0;
  let retired = 0;
  let failed = false;
  const original = {
    ...english(() => retired++),
    get failed() { return failed; },
  };
  const session = new SpellSession(words(), async () => ++loads === 1 ? original : english());
  await session.activate("on", ready);
  const version = session.checkerVersion;
  failed = true;
  assert.ok(session.checkerVersion > version);
  const failedVersion = session.checkerVersion;
  assert.deepEqual(await session.activate("on", ready), { status: "on", wordListUnreadable: false });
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
  await session.activate("on", ready);
  const swap = session.activate("sync-selection", unexpectedAttach, ["en-GB"]);
  assert.ok(fail);
  fail();
  fail();
  assert.equal(warnings, 1);
  assert.equal(swapSignal?.aborted, true);
  assert.equal(session.active, false);
  assert.equal(session.activeDictionaryIds, undefined);
  assert.equal(await session.activate("sync-selection", unexpectedAttach, ["en-US"]), undefined);
  assert.equal(loads, 2);
  candidate.resolve(english(() => discarded++));
  assert.equal(await swap, undefined);
  assert.equal(discarded, 1);
  await session.close();
});

test("an editor swap refused over a draft releases the candidate and keeps the previous checker", async () => {
  let retired = 0;
  let discarded = 0;
  const session = new SpellSession(words(), async (ids) => english(ids.length === 2 ? () => retired++ : () => discarded++));
  await session.activate("on", ready);
  const version = session.checkerVersion;
  assert.deepEqual(await session.activate("sync-selection", () => "draft-present", ["en-GB"]), { status: "draft-present" });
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
  await session.activate("on", ready);
  const oldChecker = session.checker;
  const switching = session.activate("sync-selection", unexpectedAttach, ["en-GB"]);
  assert.deepEqual(await session.activate("off", unexpectedAttach), { status: "off" });
  assert.equal(retired, 1);
  assert.deepEqual(await oldChecker?.("helo"), []); // A borrowed callback must never access a disposed checker.
  load.resolve(english(() => discarded++));
  assert.equal(await switching, undefined);
  assert.equal(session.checker, undefined);
  assert.equal(discarded, 1);
});

test("a reentrant activation from attach releases only the superseded candidate", async () => {
  const disposed: string[] = [];
  const tracked = (name: string) => english(() => disposed.push(name));
  const session = new SpellSession(words(), async (ids) => tracked(ids.length === 2 ? "active" : ids[0] === "en-US" ? "older" : "newer"));
  await session.activate("on", ready);
  let newer: ReturnType<SpellSession["activate"]> | undefined;
  const older = session.activate("on", () => {
    newer = session.activate("sync-selection", ready, ["en-GB"]);
    assert.deepEqual(disposed, ["older"]);
    assert.equal(session.active, true);
    return "ready";
  }, ["en-US"]);
  assert.equal(await older, undefined);
  assert.deepEqual(await newer, { status: "on", wordListUnreadable: false });
  assert.deepEqual(disposed, ["older", "active"]);
  await session.close();
  assert.deepEqual(disposed, ["older", "active", "newer"]);
});

test("shutdown from attach never publishes the checker and disposes it once", async () => {
  let disposed = 0;
  const session = new SpellSession(words(), async () => english(() => disposed++));
  let closed: Promise<void> | undefined;
  assert.equal(await session.activate("on", () => {
    closed = session.close();
    assert.equal(disposed, 1);
    return "ready";
  }), undefined);
  await closed;
  assert.equal(session.closed, true);
  assert.equal(disposed, 1);
});

test("throwing attachment releases the candidate, preserving the old active set", async () => {
  let disposed = 0;
  const session = new SpellSession(words(), async (ids) => english(ids.length === 2 ? undefined : () => disposed++));
  await session.activate("on", ready);
  await assert.rejects(session.activate("sync-selection", () => { throw new Error("attach failed"); }, ["en-GB"]), /attach failed/);
  assert.equal(disposed, 1);
  assert.equal(await accepts(session, "helo"), false);
});

test("personal-word changes version the checker; no-ops do not invalidate it", async () => {
  const session = new SpellSession(words(), async () => english());
  await session.activate("on", ready);
  const originalVersion = session.checkerVersion;
  assert.deepEqual(await session.editWord("add", "tyop", true), { changed: true, redraw: true });
  assert.equal(await accepts(session, "tyop"), true);
  const revised = session.checkerVersion;
  assert.ok(revised > originalVersion);
  assert.deepEqual(await session.editWord("add", "tyop", true), { changed: false, redraw: false });
  assert.equal(session.checkerVersion, revised);
  await session.activate("off", unexpectedAttach);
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
  const activating = session.activate("on", unexpectedAttach);
  await readStarted.promise;
  const editing = session.editWord("add", "tyop", false);
  const closed = session.close();
  assert.equal(session.closed, true);
  assert.equal(disposed, 1);
  assert.equal(await session.activate("on", unexpectedAttach), undefined);
  reading.resolve(new Set());
  assert.equal(await activating, undefined);
  writing.resolve({ words: new Set(["tyop"]), changed: true });
  assert.equal(await editing, undefined);
  await closed;
});
