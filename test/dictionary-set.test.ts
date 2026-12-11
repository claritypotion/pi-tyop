import assert from "node:assert/strict";
import { test } from "node:test";
import { DictionarySet } from "../src/dictionary-set.ts";

const none = () => [];

test("an empty dictionary set accepts words", () => {
  assert.equal(new DictionarySet().correct("mispeld"), true);
});

test("invalid and duplicate ids leave the set unchanged and do not transfer ownership", () => {
  const dictionaries = new DictionarySet();
  dictionaries.add("original", { correct: (word) => word === "colour", suggest: none });
  const replacement = { correct: (word: string) => word === "color", suggest: none, dispose: () => assert.fail("Not owned") };

  for (const id of ["", " \t\n", "original"]) {
    assert.throws(() => dictionaries.add(id, replacement));
    assert.equal(dictionaries.correct("colour"), true);
    assert.equal(dictionaries.correct("color"), false);
  }
  dictionaries.dispose();
});

test("checks packs in insertion order and stops at the first match", () => {
  const dictionaries = new DictionarySet();
  const checked: string[] = [];
  dictionaries.add("zeta", { correct(word) { checked.push("zeta"); return word === "color"; }, suggest: none });
  dictionaries.add("alpha", { correct(word) { checked.push("alpha"); return word === "colour"; }, suggest: none });

  assert.equal(dictionaries.correct("color"), true);
  assert.deepEqual(checked.splice(0), ["zeta"]);
  assert.equal(dictionaries.correct("colour"), true);
  assert.deepEqual(checked.splice(0), ["zeta", "alpha"]);
  assert.equal(dictionaries.correct("colur"), false);
  assert.deepEqual(checked, ["zeta", "alpha"]);
});

test("disposal clears the set and releases all owned packs once even if one throws", () => {
  const dictionaries = new DictionarySet();
  const failure = new Error("could not release first pack");
  let disposed = 0;
  dictionaries.add("us", { correct: () => false, suggest: none, dispose() { disposed++; throw failure; } });
  dictionaries.add("gb", { correct: () => false, suggest: none, dispose: () => disposed++ });

  assert.equal(dictionaries.correct("colur"), false);
  assert.throws(() => dictionaries.dispose(), { name: "AggregateError", errors: [failure] });
  assert.equal(dictionaries.correct("colur"), true);
  dictionaries.dispose();
  assert.equal(disposed, 2);
});

test("suggestions take turns between packs in preference order, without repeats, up to the limit", () => {
  const dictionaries = new DictionarySet();
  assert.deepEqual(dictionaries.suggest("colur"), []);
  dictionaries.add("us", { correct: () => false, suggest: () => ["color", "columnar", "cooler", "collar"] });
  dictionaries.add("gb", { correct: () => false, suggest: () => ["colour", "columnar", "colours"] });
  assert.deepEqual(dictionaries.suggest("colur"), ["color", "colour", "columnar", "cooler", "colours"]);
});
