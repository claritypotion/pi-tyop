import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readBuiltinDictionaryFiles } from "../src/dictionary.ts";
import { loadHunspellWasm, type DictionaryFiles } from "../src/hunspell-wasm.ts";

const artifactDir = process.env.PI_SPELL_WASM_DIR ?? fileURLToPath(new URL("../assets/hunspell-wasm/", import.meta.url));
const cyrillicAff = Buffer.from("SET UTF-8\nSFX A Y 1\nSFX A а ами а\n");
const cyrillicDic = Buffer.from("1\nкнига/A\n");

async function compareWithNative(dir: string, files: DictionaryFiles, words: string[]) {
  const scratch = await mkdtemp(join(tmpdir(), "hunspell-parity-"));
  try {
    const aff = join(scratch, "test.aff");
    const dic = join(scratch, "test.dic");
    await Promise.all([writeFile(aff, files.aff), writeFile(dic, files.dic)]);
    const result = execFileSync(process.env.PI_SPELL_NATIVE_PROBE ?? join(dir, "hunspell-native-probe"),
      [aff, dic, ...words], { encoding: "utf8", timeout: 15000 });
    const native = result.trimEnd().split("\n").map((line) => line.split("\t"));
    const checker = await loadHunspellWasm(dir, files);
    try {
      const compiled = words.map((word) => checker.correct(word) ? ["1"] : ["0", ...checker.suggest(word)]);
      assert.deepEqual(compiled, native);
    } finally {
      checker.dispose();
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

test("Hunspell WASM checks English, suggests corrections and releases the handle", async () => {
  const checker = await loadHunspellWasm(artifactDir, await readBuiltinDictionaryFiles("en-US"));
  try {
    assert.equal(checker.correct("children"), true);
    assert.equal(checker.correct("chekc"), false);
    for (let i = 0; i < 10; i++) assert.ok(checker.suggest("chekc").includes("check"));
    assert.equal(checker.correct("check\0chekc"), false);
    assert.deepEqual(checker.suggest("check\0chekc"), []);
  } finally {
    checker.dispose();
  }
  checker.dispose();
  assert.throws(() => checker.correct("check"), /disposed/);
  assert.throws(() => checker.suggest("chekc"), /disposed/);
});

test("separate WASM instances own UTF-8 dictionaries independently", async (t) => {
  const first = await loadHunspellWasm(artifactDir, { aff: cyrillicAff, dic: cyrillicDic });
  t.after(() => first.dispose());
  const second = await loadHunspellWasm(artifactDir, { aff: cyrillicAff, dic: Buffer.from("1\nхмара/A\n") });
  t.after(() => second.dispose());
  assert.equal(first.correct("книгами"), true);
  assert.equal(first.correct("хмарами"), false);
  first.dispose();
  assert.equal(second.correct("хмарами"), true);
  assert.equal(second.correct("книгами"), false);
});

if (process.env.PI_SPELL_COMPARE_NATIVE === "1") {
  test("shipped WASM and native Hunspell agree on both ESDB packs and a UTF-8 affix fixture", async () => {
    const words = ["check", "chekc", "children", "colour", "color", "organise", "organize", "analysed", "analyzed",
      "don't", "don’t", "spellign", "autocorrect", "teh", "wrod", "résumé", "eclaire"];
    await compareWithNative(artifactDir, await readBuiltinDictionaryFiles("en-US"), words);
    await compareWithNative(artifactDir, await readBuiltinDictionaryFiles("en-GB"), words);
    await compareWithNative(artifactDir, { aff: cyrillicAff, dic: cyrillicDic }, ["книга", "книгами", "книгамиами"]);
  });
}

test("Hunspell WASM rejects non-UTF-8 dictionary input before loading the module", async () => {
  await assert.rejects(loadHunspellWasm("unneeded", {
    aff: Buffer.from("SET ISO8859-1\n"), dic: Buffer.from("0\n"),
  }), /UTF-8 dictionary/);
  await assert.rejects(loadHunspellWasm("unneeded", {
    aff: Buffer.from("SET UTF-8\n"), dic: Uint8Array.of(0xff),
  }), TypeError);
});
