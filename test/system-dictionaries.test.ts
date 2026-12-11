import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { readDictionary } from "../src/dictionary-encoding.ts";
import { loadDictionaries } from "../src/dictionary.ts";
import { loadHunspellWasm } from "../src/hunspell-wasm.ts";
import { scanMisspellings } from "../src/scan.ts";
import { loadSpellWorker } from "../src/spell-worker-client.ts";
import { findSystemDictionary, listSystemDictionaries, systemDictionaryDirectories } from "../src/system-dictionaries.ts";

// A Polish-like pack in ISO 8859-2. Its flags (ą, ć) are bytes above ASCII that share a UTF-8 lead byte.
const latin2 = (text: string) => Buffer.from(text, "latin1");
const polish = {
  aff: latin2("# \xbf\xf3\xb3w\nSET ISO8859-2\r\nSFX \xb1 Y 1\nSFX \xb1 0 y .\nSFX \xe6 Y 1\nSFX \xe6 0 em .\n"),
  dic: latin2("2\n\xbf\xf3\xb3w/\xb1\nkot/\xe6\n"),
};

async function install(t: TestContext, files: Record<string, Uint8Array | string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "tyop-dicts-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await Promise.all(Object.entries(files).map(([name, data]) => writeFile(join(dir, name), data)));
  return dir;
}

function useDicPath(t: TestContext, ...dirs: string[]) {
  const previous = process.env.DICPATH;
  process.env.DICPATH = dirs.join(delimiter);
  t.after(() => {
    if (previous === undefined) delete process.env.DICPATH;
    else process.env.DICPATH = previous;
  });
}

test("searches the folders the hunspell command does, in its order", () => {
  const env = { DICPATH: `/opt/dicts${delimiter}relative`, XDG_DATA_HOME: "/xdg", XDG_DATA_DIRS: "/usr/share" };
  assert.deepEqual(systemDictionaryDirectories(env, "linux", "/home/u"), [
    "/opt/dicts", "/xdg/hunspell", "/usr/share/hunspell", "/usr/share/myspell", "/usr/share/myspell/dicts",
  ]);
  assert.deepEqual(systemDictionaryDirectories({}, "darwin", "/Users/u"), [
    "/Users/u/.local/share/hunspell", "/usr/local/share/hunspell", "/usr/share/hunspell",
    "/usr/share/myspell", "/usr/share/myspell/dicts", "/Library/Spelling", "/Users/u/Library/Spelling",
  ]);
});

test("lists complete pairs once, by name; earlier folders win and linked regional names are hidden", async (t) => {
  const first = await install(t, { "de_DE.aff": "", "de_DE.dic": "", "hyph_de_DE.dic": "", "half.aff": "", "bad name.aff": "", "bad name.dic": "" });
  const second = await install(t, { "de_DE.aff": "", "de_DE.dic": "", "pl_PL.aff": "", "pl_PL.dic": "" });
  await mkdir(join(second, "dir.aff"));
  await writeFile(join(second, "dir.dic"), "");
  await Promise.all(["aff", "dic"].map((ext) => symlink(join(first, `de_DE.${ext}`), join(first, `de_AT.${ext}`))));
  await symlink(join(second, "pl_PL.aff"), join(second, "pl_OWN.aff")); // Shares affixes, has its own words.
  await writeFile(join(second, "pl_OWN.dic"), "");
  const dirs = [join(first, "absent"), first, second];
  assert.deepEqual(await listSystemDictionaries(dirs), [
    { id: "de_DE", aff: join(first, "de_DE.aff"), dic: join(first, "de_DE.dic") },
    { id: "pl_OWN", aff: join(second, "pl_OWN.aff"), dic: join(second, "pl_OWN.dic") },
    { id: "pl_PL", aff: join(second, "pl_PL.aff"), dic: join(second, "pl_PL.dic") },
  ]);
  assert.equal((await findSystemDictionary("de_AT", dirs))?.aff, join(first, "de_AT.aff"));
  const absent = ["half", "dir", "../de_DE", "missing"];
  assert.deepEqual(await Promise.all(absent.map((id) => findSystemDictionary(id, dirs))), absent.map(() => undefined));
});

test("reads a legacy-encoded pack as it is, with the encoding for its words, and records its letters", async (t) => {
  const { files, encoding, letters } = readDictionary(polish);
  assert.equal(files, polish);
  assert.deepEqual(encoding?.encode("żółw's"), Uint8Array.of(0xbf, 0xf3, 0xb3, 0x77, 0x27, 0x73));
  assert.deepEqual([encoding?.encode("Привет"), encoding?.encode("😀"), encoding?.decode(latin2("\xbf\xf3\xb3w"))], [undefined, undefined, "żółw"]);
  assert.deepEqual(["ż", "Ż", "ó", "ł", "w", "ą", "Ą", "é"].map((letter) => letters[letter.charCodeAt(0)]), [1, 1, 1, 1, 0, 1, 1, 0]);

  // No SET line means Latin-1; stray bytes in a UTF-8 pack become U+FFFD.
  assert.deepEqual(readDictionary({ aff: latin2("TRY \xe9\n"), dic: latin2("0\n") }).encoding?.encode("é"), Uint8Array.of(0xe9));
  const stray = readDictionary({ aff: latin2("# \xe9\nSET UTF-8\n"), dic: latin2("0\n") });
  assert.equal(new TextDecoder("utf-8", { fatal: true }).decode(stray.files.aff), "# �\nSET UTF-8\n");
  assert.equal(stray.encoding, undefined);
  // Names Hunspell would read as Latin-1, or whose case tables it has wrong.
  for (const name of ["ISCII-DEVANAGARI", "ISO8859-16", "utf8", "KOI8-U", "ISO8859-10"]) {
    assert.throws(() => readDictionary({ aff: latin2(`SET ${name}\n`), dic: latin2("0\n") }), new RegExp(`Unsupported dictionary encoding: ${name}`));
  }

  useDicPath(t, await install(t, { "pl_TEST.aff": polish.aff, "pl_TEST.dic": polish.dic }));
  const { dictionaries: set } = await loadDictionaries(["en-US", "pl_TEST"]);
  t.after(() => set.dispose());
  const draft = "The żółwy and ŻÓŁW chekc kotem koty żółwie Żółwie ŻÓŁWIE café Привет";
  const flagged = scanMisspellings(draft, (word) => set.correct(word), set.letters).map(({ start, end }) => draft.slice(start, end));
  assert.deepEqual(flagged, ["chekc", "koty", "żółwie", "Żółwie", "ŻÓŁWIE"]);
});

test("a legacy-encoded pack keeps its own flag format, and its suggestions are decoded", async (t) => {
  // Two-byte flags that share a first byte (ą), on an indented alias line and on an affix.
  const aff = latin2("SET ISO8859-2\nFLAG long\nAF 2\n\tAF \xb1a\nAF \xb1b\nSFX \xb1a Y 1\nSFX \xb1a 0 y .\nSFX \xb1b Y 1\nSFX \xb1b 0 em .\n");
  useDicPath(t, await install(t, { "pl_LONG.aff": aff, "pl_LONG.dic": latin2("2\nkot/1\n\xbf\xf3\xb3w/2\n") }));
  const { dictionaries: set } = await loadDictionaries(["pl_LONG"]);
  t.after(() => set.dispose());
  assert.deepEqual(["koty", "kotem", "żółwem", "Żółwem", "żółwy"].map((word) => set.correct(word)), [true, false, true, true, false]);

  const { files, encoding } = readDictionary({ aff, dic: latin2("1\n\xbf\xf3\xb3w\n") });
  const checker = await loadHunspellWasm(fileURLToPath(new URL("../assets/hunspell-wasm/", import.meta.url)), files, encoding);
  t.after(() => checker.dispose());
  assert.ok(checker.suggest("żółv").includes("żółw"));
  assert.deepEqual(checker.suggest("Привет"), []);
});

test("the worker checks the dictionaries it can load and says why it skipped the others", async (t) => {
  useDicPath(t, await install(t, { "pl_TEST.aff": polish.aff, "pl_TEST.dic": polish.dic, "hi_TEST.aff": "SET ISCII-DEVANAGARI\n", "hi_TEST.dic": "0\n" }));
  const worker = await loadSpellWorker(["en-US", "pl_TEST", "xx_MISSING", "hi_TEST"]);
  t.after(() => worker.dispose());
  assert.deepEqual(worker.skipped, [
    { id: "xx_MISSING", reason: "Not installed" },
    { id: "hi_TEST", reason: "Unsupported dictionary encoding: ISCII-DEVANAGARI" },
  ]);
  assert.deepEqual((await worker.scan("chekc", { words: [] })).ranges, [{ start: 0, end: 5 }]);
  assert.deepEqual((await worker.scan("żółwy żółwie", { words: [] })).ranges, [{ start: 6, end: 12 }]);
  assert.deepEqual((await worker.scan("żółwy żółwie", { words: ["żółwie"] })).ranges, []);
  await assert.rejects(loadSpellWorker(["xx_MISSING", "hi_TEST"]), /dictionary load failed/);
});
