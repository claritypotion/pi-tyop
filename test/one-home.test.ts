import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";

// A rule copied into a second file goes stale when the first one changes.
const homes: [rule: string, pattern: RegExp, files: string[]][] = [
  ["Pi's paste marker", /\[paste /i, ["scan.ts"]],
  ["Curly apostrophes", /’|\\u\{?2019/i, ["scan.ts", "word.ts"]],
  ["Markdown fences", /[`~]\{3,\}/, ["scan.ts"]],
];

test("each text rule is written in one module", async () => {
  const src = new URL("../src/", import.meta.url);
  for (const file of await readdir(src, { recursive: true })) {
    if (!/\.(?:ts|mjs)$/.test(file)) continue;
    // eslint-disable-next-line no-await-in-loop -- A handful of small files.
    const text = await readFile(new URL(file, src), "utf8");
    for (const [rule, pattern, files] of homes) {
      if (!files.includes(file)) assert.doesNotMatch(text, pattern, `${rule}: keep this in src/${files.join(" or src/")}, not src/${file}`);
    }
  }
});
