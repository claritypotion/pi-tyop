import assert from "node:assert/strict";
import { test } from "node:test";
import { createSpellFixes } from "../src/spell-fix.ts";
import type { Suggestion } from "../src/spell-worker-client.ts";

const lookup = async () => ({ start: 4, end: 10, words: ["address"] });

/** A stand-in for the editor and the hotkey that drives it. */
function draft(text: string, line: number, col: number) {
  const fixes = createSpellFixes();
  let lines = text.split("\n");
  let cursor = { line, col };
  let lookups = 0;
  let known: Record<string, readonly string[]> = {};
  async function suggest(sample: string, offset: number): Promise<Suggestion | undefined> {
    lookups++;
    for (const match of sample.matchAll(/[a-z']+/gi)) {
      const words = known[match[0]];
      if (words && match.index <= offset && offset <= match.index + match[0].length) {
        return { start: match.index, end: match.index + match[0].length, words };
      }
    }
    return undefined;
  }
  return {
    fixes,
    know(words: typeof known) { known = words; },
    move(next: typeof cursor) { cursor = next; },
    type(next: string) { lines = next.split("\n"); },
    get text() { return lines.join("\n"); },
    get cursor() { return cursor; },
    get lookups() { return lookups; },
    get list() { return fixes.list(lines, cursor); },
    /** What the hotkey does: true once a word is written. `onWord` is how a block cursor, as in pi-vim's Normal mode, asks. */
    async fix(onWord = false) {
      const found = await fixes.find(lines, cursor, suggest);
      if (!found || found === "listed" || "unknown" in found) return found;
      const next = fixes.write(found, lines, cursor, onWord);
      if (!next) return false;
      lines = next.lines;
      cursor = next.cursor;
      return true;
    },
  };
}

test("the first request lists the suggestions; repeats write each in turn and then the original again", async () => {
  const app = draft("Check\nthe adress now", 1, 7); // cursor inside "adress"
  const words = ["dress", "address", "a dress"];
  app.know({ adress: words });
  assert.equal(app.list, undefined);
  assert.equal(await app.fix(), "listed");
  assert.equal(app.text, "Check\nthe adress now", "nothing is replaced before the list was shown");
  assert.deepEqual(app.list, { words, selected: -1 });
  assert.equal(await app.fix(), true);
  assert.equal(app.text, "Check\nthe dress now");
  assert.deepEqual(app.cursor, { line: 1, col: 9 }, "the cursor ends after the replacement");
  assert.deepEqual(app.list, { words, selected: 0 });
  assert.equal(await app.fix(), true);
  assert.equal(app.text, "Check\nthe address now");
  assert.equal(await app.fix(), true);
  assert.equal(app.text, "Check\nthe a dress now");
  assert.deepEqual(app.list, { words, selected: 2 });
  app.move({ line: 1, col: 4 }); // anywhere on the replacement continues the cycle
  assert.equal(await app.fix(), true);
  assert.equal(app.text, "Check\nthe adress now");
  assert.deepEqual(app.list, { words, selected: -1 });
  assert.equal(await app.fix(), true);
  assert.equal(app.text, "Check\nthe dress now");
  assert.equal(app.lookups, 1, "repeats reuse the first answer");
});

test("a block cursor stays on the last character of each replacement", async () => {
  const app = draft("the adress", 0, 9); // on the last "s"
  app.know({ adress: ["dress", "address"] });
  assert.equal(await app.fix(true), "listed");
  assert.equal(await app.fix(true), true);
  assert.equal(app.text, "the dress");
  assert.deepEqual(app.cursor, { line: 0, col: 8 }, "never past the end of the line");
  assert.equal(await app.fix(true), true);
  assert.equal(app.text, "the address");
  assert.deepEqual(app.cursor, { line: 0, col: 10 });
  assert.deepEqual(app.list, { words: ["dress", "address"], selected: 1 });
});

test("an edit ends the cycle; a move off the word only hides the list", async () => {
  const app = draft("the adress now", 0, 10);
  app.know({ adress: ["dress", "address"] });
  assert.equal(await app.fix(), "listed");
  assert.equal(await app.fix(), true);
  app.move({ line: 0, col: 12 }); // on "now"
  assert.equal(app.list, undefined, "the list leaves with the cursor");
  assert.equal(await app.fix(), undefined);
  assert.equal(app.text, "the dress now");
  app.move({ line: 0, col: 9 });
  assert.ok(app.list, "and is back with it while the draft is the same");
  app.type("the dress now.");
  assert.equal(app.list, undefined);
  assert.equal(await app.fix(), undefined, "an accepted word is not replaced after the draft changed");
  assert.equal(app.lookups, 3);
  app.type("the dress now");
  assert.equal(app.list, undefined, "the same text typed again does not resume the fix");
});

test("a word with no replacement is reported, and a word that is its own only suggestion is left alone", async () => {
  const app = draft("xqzvk teh", 0, 5);
  app.know({ xqzvk: [], teh: ["teh"] });
  assert.deepEqual(await app.fix(), { unknown: "xqzvk" });
  app.move({ line: 0, col: 9 });
  assert.deepEqual(await app.fix(), { unknown: "teh" });
  assert.equal(app.text, "xqzvk teh");
});

test("a fix found for an earlier draft or cursor, or ended since, is not written", async () => {
  const fixes = createSpellFixes();
  const lines = ["the adress now"];
  const cursor = { line: 0, col: 10 };
  assert.equal(await fixes.find(lines, cursor, lookup), "listed");
  const found = await fixes.find(lines, cursor, lookup);
  assert.ok(found && found !== "listed" && !("unknown" in found));
  assert.equal(fixes.write(found, ["the adress now!"], cursor, false), undefined);
  assert.equal(fixes.write(found, lines, { line: 0, col: 9 }, false), undefined);
  assert.deepEqual(fixes.list(lines, cursor), { words: ["address"], selected: -1 }, "a refused fix leaves the list as it was");
  assert.deepEqual(fixes.write(found, lines, cursor, false), { lines: ["the address now"], cursor: { line: 0, col: 11 } });
  assert.deepEqual(lines, ["the adress now"], "the caller's lines are not changed");

  // A fix ended while it was on its way is not written, and does not bring the ended fix back.
  const ended = createSpellFixes();
  assert.equal(await ended.find(lines, cursor, lookup), "listed");
  const late = await ended.find(lines, cursor, lookup);
  assert.ok(late && late !== "listed" && !("unknown" in late));
  ended.forget();
  assert.equal(ended.write(late, lines, cursor, false), undefined);
  assert.equal(ended.listing, false);
  assert.equal(await ended.find(lines, cursor, lookup), "listed", "the next request lists again");
});

test("drafts too long to underline are not offered fixes", async () => {
  const fixes = createSpellFixes();
  let lookups = 0;
  const found = await fixes.find(["chekc " + "word ".repeat(7000)], { line: 0, col: 5 }, async () => { lookups++; return undefined; });
  assert.equal(found, undefined);
  assert.equal(lookups, 0);
});
