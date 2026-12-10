import assert from "node:assert/strict";
import { test } from "node:test";
import { DictionarySet } from "../src/dictionary-set.ts";
import type { Dictionary } from "../src/dictionary.ts";

function pack(accepted: readonly string[] = [], suggestions: ReadonlyMap<string, readonly string[]> = new Map()): Dictionary {
  return {
    correct: (word) => accepted.includes(word),
    suggest: (word) => [...(suggestions.get(word) ?? [])],
  };
}

test("an empty dictionary set accepts words and has no suggestions", () => {
  const dictionaries = new DictionarySet();
  assert.equal(dictionaries.revision, 0);
  assert.deepEqual(dictionaries.ids, []);
  assert.equal(dictionaries.correct("mispeld"), true);
  assert.deepEqual(dictionaries.suggest("mispeld"), []);
});

test("ids are insertion-ordered snapshots and revision tracks successful changes", () => {
  const dictionaries = new DictionarySet();
  const dictionary = pack();

  dictionaries.add("zeta", dictionary);
  assert.equal(dictionaries.revision, 1);
  dictionaries.add("alpha", dictionary);
  assert.equal(dictionaries.revision, 2);
  const ids = dictionaries.ids;
  assert.deepEqual(ids, ["zeta", "alpha"]);
  assert.notStrictEqual(ids, dictionaries.ids);

  assert.equal(dictionaries.remove("missing"), false);
  assert.equal(dictionaries.revision, 2);
  assert.deepEqual(dictionaries.ids, ["zeta", "alpha"]);
  assert.equal(dictionaries.remove("zeta"), true);
  assert.equal(dictionaries.revision, 3);
  assert.deepEqual(dictionaries.ids, ["alpha"]);
  assert.equal(dictionaries.remove("zeta"), false);
  assert.equal(dictionaries.revision, 3);

  dictionaries.add("zeta", dictionary);
  assert.equal(dictionaries.revision, 4);
  assert.deepEqual(dictionaries.ids, ["alpha", "zeta"]);
  assert.deepEqual(ids, ["zeta", "alpha"]);
});

test("invalid and duplicate ids leave the set unchanged", () => {
  const dictionaries = new DictionarySet();
  dictionaries.add("original", pack(["colour"]));
  const replacement = pack(["color"]);

  for (const id of ["", " \t\n", "original"]) {
    assert.throws(() => dictionaries.add(id, replacement));
    assert.equal(dictionaries.revision, 1);
    assert.deepEqual(dictionaries.ids, ["original"]);
    assert.equal(dictionaries.correct("colour"), true);
    assert.equal(dictionaries.correct("color"), false);
  }
});

test("only active packs can accept a word, unless no packs remain", () => {
  const dictionaries = new DictionarySet();
  dictionaries.add("us", pack(["color"]));
  dictionaries.add("uk", pack(["colour"]));

  assert.equal(dictionaries.correct("color"), true);
  assert.equal(dictionaries.correct("colour"), true);
  assert.equal(dictionaries.correct("colur"), false);
  assert.equal(dictionaries.remove("uk"), true);
  assert.equal(dictionaries.correct("colour"), false);
  assert.equal(dictionaries.correct("color"), true);
  assert.equal(dictionaries.remove("us"), true);
  assert.equal(dictionaries.correct("colur"), true);
});

test("suggestions are suppressed by any accepting pack, otherwise deduplicated in first-seen order", () => {
  const dictionaries = new DictionarySet();
  const first = pack([], new Map([["colur", ["colour", "color", "colour", "collar"]]]));
  const second = pack(["colur"], new Map([["colur", ["accepted-pack suggestion"]]]));
  const third = pack([], new Map([["colur", ["color", "column", "collar", "colors"]]]));
  dictionaries.add("zeta", first);
  dictionaries.add("accepting", second);
  dictionaries.add("alpha", third);

  assert.deepEqual(dictionaries.suggest("colur"), []);
  assert.equal(dictionaries.remove("accepting"), true);
  assert.deepEqual(dictionaries.suggest("colur"), ["colour", "color", "collar", "column", "colors"]);
  assert.deepEqual(dictionaries.suggest("other"), []);
  assert.equal(dictionaries.remove("zeta"), true);
  assert.deepEqual(dictionaries.suggest("colur"), ["color", "column", "collar", "colors"]);
});
