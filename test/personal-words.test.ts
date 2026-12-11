import assert from "node:assert/strict";
import { test } from "node:test";
import { PersonalWords } from "../src/personal-words.ts";

test("temporary personal words are scoped to the instance and never access the file", () => {
  const file = {
    read: () => assert.fail("session edit read the file"),
    edit: () => assert.fail("session edit wrote the file"),
  };
  const words = new PersonalWords(file);
  assert.equal(words.revision, 0);
  assert.equal(words.editSession("I'd’ve", "add"), true);
  assert.equal(words.editSession("I’D'VE", "add"), false);
  assert.equal(words.revision, 1);
  assert.equal(words.accepts("i'd've"), true);
  assert.equal(new PersonalWords(file).accepts("i'd've"), false);
  assert.equal(words.editSession("I'd’ve", "remove"), true);
  assert.equal(words.accepts("i'd've"), false);
  assert.equal(words.editSession("I'd’ve", "remove"), false);
  assert.equal(words.revision, 2);
});

test("saved refreshes see other writers and removals affect only the specified scope", async () => {
  let saved = new Set(["word", "other"]);
  const words = new PersonalWords({
    read: () => Promise.resolve(new Set(saved)),
    edit: (word, action) => {
      const changed = action === "remove" ? saved.delete(word) : !saved.has(word);
      if (action === "add") saved.add(word);
      return Promise.resolve({ words: new Set(saved), changed });
    },
  });
  await words.reloadSaved();
  words.editSession("word", "add");
  assert.deepEqual(await words.editSaved("word", "remove"), { changed: true });
  assert.equal(words.accepts("word"), true);
  words.editSession("word", "remove");
  assert.equal(words.accepts("word"), false);
  assert.equal(words.accepts("other"), true);

  saved = new Set(["outside"]);
  assert.deepEqual(await words.editSaved("outside", "add"), { changed: false });
  assert.equal(words.accepts("outside"), true);
  assert.equal(words.accepts("other"), false);
});

test("a saved edit refreshes the overlay even when it is a no-op with a lock warning", async () => {
  const lockReleaseWarning = "Tyop could not release lock /example/en.txt.lock";
  const words = new PersonalWords({
    read: () => Promise.resolve(new Set()),
    edit: () => Promise.resolve({ words: new Set(["outside"]), changed: false, lockReleaseWarning }),
  });
  assert.deepEqual(words.snapshot().words, []);
  assert.deepEqual(await words.editSaved("outside", "add"), { changed: false, lockReleaseWarning });
  assert.deepEqual(words.snapshot().words, ["outside"]);
  assert.equal(words.accepts("outside"), true);
  assert.equal(words.revision, 1);
});

test("a slow refresh cannot overwrite a newer saved edit, and failures leave the overlay intact", async () => {
  const reader: { finish?: (words: Set<string>) => void } = {};
  let edits = 0;
  const words = new PersonalWords({
    read: () => new Promise<Set<string>>((resolve) => { reader.finish = resolve; }),
    edit: () => {
      edits++;
      return edits === 1
        ? Promise.resolve({ words: new Set(["newword"]), changed: true })
        : Promise.reject(new Error("disk is full"));
    },
  });
  const pendingRead = words.reloadSaved();
  const pendingEdit = words.editSaved("newword", "add");
  await Promise.resolve();
  assert.equal(edits, 0);
  assert.ok(reader.finish);
  reader.finish(new Set(["oldword"]));
  await pendingRead;
  assert.deepEqual(await pendingEdit, { changed: true });
  assert.equal(words.accepts("newword"), true);
  assert.equal(words.accepts("oldword"), false);
  const revision = words.revision;
  await assert.rejects(words.editSaved("newword", "remove"), /disk is full/);
  assert.equal(words.revision, revision);
  assert.equal(words.accepts("newword"), true);
});

test("shutdown can drain a pending save, with a bounded wait for a stalled writer", async () => {
  const writer: { finish?: () => void } = {};
  const words = new PersonalWords({
    read: () => Promise.resolve(new Set()),
    edit: () => new Promise((resolve) => {
      writer.finish = () => resolve({ words: new Set(["word"]), changed: true });
    }),
  });
  const edit = words.editSaved("word", "add");
  let drained = false;
  const drain = words.waitForSavedEdits().then(() => { drained = true; });
  await words.waitForSavedEdits(1); // It must return even though the save is still held.
  assert.equal(drained, false);
  assert.ok(writer.finish);
  writer.finish();
  await drain;
  assert.deepEqual(await edit, { changed: true });
  assert.equal(drained, true);
});
