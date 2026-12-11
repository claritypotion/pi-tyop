import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_DRAFT_UNITS, MAX_RANGES, misspellingAt, retainRanges, scanMisspellings } from "../src/scan.ts";

const rejectAll = () => false;
const scanAll = (text: string) => scanMisspellings(text, rejectAll);
const words = (draft: string) => scanMisspellings(draft, rejectAll).map(({ start, end }) => draft.slice(start, end));

test("ignores fenced code, with matching markers and adequate closing widths", () => {
  const draft = [
    "befor", "  ````ts", "    nope", "```", "~~~~", "```` not a close",
    "still nope", " `````\t", "aftre", "~~~sh", "uncosed fence",
  ].join("\r\n");
  assert.deepEqual(words(draft), ["befor", "aftre"]);
});

test("ignores paired inline code including line-leading backticks, not surrounding prose", () => {
  assert.deepEqual(words("befor`nott`aftre ``code `inner`\nline`` **mispled** _anothr_ `unmatchd"),
    ["befor", "aftre", "mispled", "anothr", "unmatchd"]);
  assert.deepEqual(words("```inline code``` chekc\nothre"), ["chekc", "othre"]);
});

test("ignores common links, email addresses, paths, identifiers and paste markers", () => {
  const draft = String.raw`[Fixx](https://example.test/?q=not_a_word&param=nope) www.example.test/path?q=not
    (person+tag@example.test) <mailto:person@example.test> ./src/file.ts ../other/path ~/repo
    C:\Some\Path /usr/local/bin component/subdir @somebody $HOME --flag snake_case camelCase
    PascalCase std.version std::vector file.ts 99bottles r2d2. mis-speld [paste #3 +253 lines]`;
  assert.deepEqual(words(draft), ["Fixx", "mis", "speld"]);
});

test("inline ranges use UTF-16 offsets and exclude punctuation and emphasis", () => {
  const draft = "🐱 (__typo__) mis-speld ‘woudn’t’";
  assert.deepEqual(scanMisspellings(draft, rejectAll), [
    { start: 6, end: 10 }, { start: 14, end: 17 }, { start: 18, end: 23 }, { start: 25, end: 32 },
  ]);
  assert.deepEqual(words(draft), ["typo", "mis", "speld", "woudn’t"]);
});

test("inline ranges include duplicates and normalize apostrophes, not case, when deduplicating", () => {
  const checked: string[] = [];
  const draft = "okay taht okay taht Taht woudn’t woudn't woudn’t";
  const ranges = scanMisspellings(draft, (word) => {
    checked.push(word);
    return word === "okay";
  });
  assert.deepEqual(checked, ["okay", "taht", "Taht", "woudn't"]);
  assert.deepEqual(ranges.map(({ start }) => start), [5, 15, 20, 25, 33, 41]);
  assert.deepEqual(scanMisspellings(draft, () => true), []);
});

test("inline ranges span whole words, even those wider than a rendered line", () => {
  const word = "misspelling".repeat(20);
  const draft = `ok ${word} ok`;
  assert.deepEqual(scanMisspellings(draft, (candidate) => candidate === "ok"), [
    { start: 3, end: 3 + word.length },
  ]);
});

test("inline ranges keep absolute offsets across fences and multiline inline code", () => {
  const draft = [
    "befor ``skip", "skip`` aftre", "~~~ts", "skip 🐱", "~~~",
    "🐱 lastt /a/path camelCase café https://example.test", "```", "unclosed fence",
  ].join("\r\n");
  assert.deepEqual(scanMisspellings(draft, rejectAll), ["befor", "aftre", "lastt"].map((word) => {
    const start = draft.indexOf(word);
    return { start, end: start + word.length };
  }));
});

test("inline scanning skips commands and terminal formatting without checking words", () => {
  for (const draft of [" /help typo", "\t!echo typo", `!${"x".repeat(8192)}`,
    "\x1b[31mtypo", "typo\x9d8;;https://example.test\x07", "typo\x1b["]) {
    assert.deepEqual(scanMisspellings(draft, () => assert.fail("dictionary called for skipped draft")), []);
  }
  assert.deepEqual(words("Seach /absolute/path!"), ["Seach"]);
});

test("inline scanning respects the UTF-16 cap and the range cap", () => {
  const draft = `${"🐱 ".repeat(2729)}typos`;
  for (const suffix of ["", " other"]) {
    assert.deepEqual(scanMisspellings(draft + suffix, rejectAll), [{ start: 8187, end: 8192 }]);
  }
  assert.deepEqual(scanMisspellings(`${draft}x`, rejectAll), []);
  assert.deepEqual(scanMisspellings(`${" ".repeat(8191)}🐱 tail`, rejectAll), []);

  const ranges = scanMisspellings(`${"miss ".repeat(256)}tail`, (word) => {
    assert.equal(word, "miss");
    return false;
  });
  assert.equal(ranges.length, 256);
  assert.deepEqual(ranges.at(-1), { start: 1275, end: 1279 });
});

test("stable prose and Markdown context retain prefix and shifted suffix ranges, not edited tokens", () => {
  const before = "tyop `inline\ncode` chekc\n~~~\nerorr\n~~~\nmispell";
  const after = before.replace("chekc", "expanded");
  assert.deepEqual(retainRanges(before, after, scanAll(before)), ["tyop", "mispell"].map((word) => ({
    start: after.indexOf(word), end: after.indexOf(word) + word.length,
  })));
  assert.deepEqual(retainRanges("x", "xy", scanAll("x")), []);
});

test("ambiguous paste, Markdown, command and terminal control edits do not retain stale marks", () => {
  for (const [before, after] of [
    ["tyop `chekc\nerorr", "tyop `chekc\nerorr`"],
    ["tyop\n~~~\ncode\n~~~\nerorr", "tyop\n~~~\ncode\n~~~ nope\nerorr"],
    ["tyop\n~~~\nerorr", "tyop\n    ~~~\nerorr"],
    ["tyop [paste #42 +3 lines", "tyop [paste #42 +3 lines]"],
    [" tyop erorr", " /tyop erorr"],
    ["tyop erorr", "tyop erorr\x1b"],
  ] as const) {
    assert.deepEqual(retainRanges(before, after, scanAll(before)), [], `${before} -> ${after}`);
  }
});

test("lookahead trimming and the misspelling cap cannot preserve boundary tokens incorrectly", () => {
  const before = `${" ".repeat(MAX_DRAFT_UNITS - 5)}chekc `;
  const after = before.slice(0, MAX_DRAFT_UNITS) + "x";
  assert.deepEqual(scanAll(before), [{ start: MAX_DRAFT_UNITS - 5, end: MAX_DRAFT_UNITS }]);
  assert.deepEqual(retainRanges(before, after, scanAll(before)), []);
  const capped = "x ".repeat(MAX_RANGES);
  assert.equal(retainRanges(capped, `new ${capped}`, scanAll(capped)).length, 0);
  assert.equal(retainRanges(capped, `${capped}new`, scanAll(capped)).length, MAX_RANGES);
});

test("checks non-ASCII words only when every letter belongs to an active pack", () => {
  const letters = new Uint8Array(0x10000);
  for (const letter of "äöüßé") letters[letter.charCodeAt(0)] = 1;
  const draft = "Größe _Cafe\u0301_ l’été ÄnderungsAntrag naïve Привет größe2";
  assert.deepEqual(words(draft), []);
  const checked: string[] = [];
  const ranges = scanMisspellings(draft, (word) => { checked.push(word); return false; }, letters);
  assert.deepEqual(checked, ["Größe", "Café", "l'été"]);
  assert.deepEqual(ranges.map(({ start, end }) => draft.slice(start, end)), ["Größe", "Cafe\u0301", "l’été"]);
});

test("the misspelling at an offset follows the scanner's rules and returns the spelling that was looked up", () => {
  const draft = "teh `teh` don’t _wrng_";
  const at = (offset: number) => misspellingAt(draft, offset, (word) => word === "teh", undefined);
  assert.equal(at(0), undefined, "accepted");
  assert.equal(at(6), undefined, "inline code");
  assert.deepEqual(at(10), { word: "don't", start: 10, end: 15 });
  assert.deepEqual(at(15), { word: "don't", start: 10, end: 15 }, "the cursor just after the word");
  assert.equal(at(16), undefined, "emphasis markers are not part of the word");
  assert.deepEqual(at(17), { word: "wrng", start: 17, end: 21 });
  assert.equal(at(99), undefined);
  assert.equal(misspellingAt("/tyop add wrng", 12, rejectAll, undefined), undefined, "commands are not prose");
});
