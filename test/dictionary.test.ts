import assert from "node:assert/strict";
import { test } from "node:test";
import { loadDictionaries, loadDictionary } from "../src/dictionary.ts";
import { scanMisspellings } from "../src/scan.ts";

test("checks real English inflections and contractions and can generate suggestions", async (t) => {
  const engine = await loadDictionary("en-US");
  t.after(() => engine.dispose());
  const draft = "Please chekc that the children don’t misspell `myFn`. The colur is changing.";
  const ranges = scanMisspellings(draft, (word) => engine.correct(word));
  assert.deepEqual(ranges.map(({ start, end }) => draft.slice(start, end)), ["chekc", "colur"]);
  assert.ok(engine.suggest("chekc").includes("check"));
});

test("the built-in set accepts both dialects and removes only the selected pack", async (t) => {
  const dictionaries = await loadDictionaries();
  t.after(() => dictionaries.dispose());
  assert.deepEqual(dictionaries.ids, ["en-US", "en-GB"]);
  for (const word of ["color", "colour", "favorite", "favourite"]) assert.equal(dictionaries.correct(word), true, word);
  assert.equal(dictionaries.correct("colur"), false);
  assert.deepEqual(dictionaries.suggest("colour"), []);

  assert.equal(dictionaries.remove("en-US"), true);
  assert.equal(dictionaries.correct("color"), false);
  assert.equal(dictionaries.correct("colour"), true);
  dictionaries.add("en-US", await loadDictionary("en-US"));
  assert.equal(dictionaries.remove("en-GB"), true);
  assert.equal(dictionaries.correct("color"), true);
  assert.equal(dictionaries.correct("colour"), false);
});

test("the loader activates only the requested dialect, including British -ise forms", async (t) => {
  const [us, gb] = await Promise.all([loadDictionaries(["en-US"]), loadDictionaries(["en-GB"])]);
  t.after(() => { us.dispose(); gb.dispose(); });
  assert.deepEqual(us.ids, ["en-US"]);
  assert.deepEqual(gb.ids, ["en-GB"]);
  for (const [american, british] of [["color", "colour"], ["organize", "organise"], ["analyzed", "analysed"]] as const) {
    assert.equal(us.correct(american), true, american);
    assert.equal(us.correct(british), false, british);
    assert.equal(gb.correct(american), false, american);
    assert.equal(gb.correct(british), true, british);
  }
  assert.ok(us.suggest("colur").includes("color"));
  assert.ok(gb.suggest("colur").includes("colour"));
});

test("both ESDB packs retain affixes and curly apostrophe conversion and add newer words", async (t) => {
  const packs = await Promise.all([loadDictionary("en-US"), loadDictionary("en-GB")]);
  t.after(() => { for (const engine of packs) engine.dispose(); });
  for (const engine of packs) {
    for (const word of ["rechecking", "bookshops", "teacher's", "teacher’s", "don’t", "autocorrect", "livestream"]) {
      assert.equal(engine.correct(word), true, word);
    }
    for (const word of ["recheckinging", "bookshopss", "teachers'ss"]) assert.equal(engine.correct(word), false, word);
  }
});

test("partial loading failure disposes earlier handles; duplicates fail before loading", async () => {
  const first = await loadDictionary("en-US");
  await assert.rejects(loadDictionaries(["en-US", "en-GB"], async (id) => {
    if (id === "en-GB") throw new Error("second pack failed");
    return first;
  }), /second pack failed/);
  assert.throws(() => first.correct("check"), /disposed/);
  await assert.rejects(loadDictionaries(["en-US", "en-US"], () => assert.fail("Unexpected load")), /Duplicate/);
});
