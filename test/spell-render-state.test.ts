import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { MAX_DRAFT_UNITS, MAX_RANGES, scanMisspellings, type Range } from "../src/scan.ts";
import { createLatestScan, retainRanges, type ScanKey, type ScanTarget } from "../src/spell-render-state.ts";

const scanAll = (text: string) => scanMisspellings(text, () => false);

function fixture(scheduler = createLatestScan(0)) {
  let current: ScanTarget | undefined;
  const requests: { sample: string; resolve(ranges: readonly Range[]): void; reject(error: Error): void }[] = [];
  const results: { sample: string; revision: number; failed: boolean }[] = [];
  const scan = (sample: string) => new Promise<readonly Range[]>((resolve, reject) => { requests.push({ sample, resolve, reject }); });
  const view = {
    readCurrent: () => current,
    complete: ({ sample, revision }: ScanKey, _ranges: readonly Range[], failed: boolean) => results.push({ sample, revision, failed }),
  };
  const set = (sample: string, revision = 0) => current = { sample, revision, scan };
  return {
    set, clear: () => { current = undefined; }, reset: () => scheduler.reset(), results,
    render(sample: string, revision = 0) { return scheduler.rangesFor(set(sample, revision), view); },
    queued: () => requests.map(({ sample }) => sample),
    async reply(failed = false) {
      const job = requests.shift();
      assert.ok(job);
      if (failed) job.reject(new Error("checker failed"));
      else job.resolve(scanAll(job.sample));
      await Promise.resolve();
    },
  };
}

test("first render posts immediately, coalesces duplicates, replaces the pending draft and re-reads on completion", async () => {
  const f = fixture();
  f.render("first");
  f.render("first");
  f.render("second");
  f.render("third");
  assert.deepEqual(f.queued(), ["first"]);
  await f.reply();
  assert.deepEqual(f.results, []);
  assert.deepEqual(f.queued(), ["third"]);
  f.set("unrendered"); // Input arrives before Pi's render, and no timer is required.
  await f.reply();
  assert.deepEqual(f.queued(), ["unrendered"]);
  await f.reply();
  assert.deepEqual(f.results, [{ sample: "unrendered", revision: 0, failed: false }]);
  assert.deepEqual(f.render("unrendered"), scanAll("unrendered"));
  assert.deepEqual(f.queued(), []);
});

test("revisions, reset and a stale failure cannot publish; a current failure stays settled", async () => {
  const f = fixture();
  f.render("draft");
  f.set("draft", 1);
  await f.reply(true);
  assert.deepEqual(f.results, []);
  f.reset(); // detach, disable, or clear
  f.render("draft", 2);
  assert.deepEqual(f.queued(), ["draft"]); // old revision still physically in flight
  await f.reply();
  assert.deepEqual(f.queued(), ["draft"]);
  assert.deepEqual(f.results, []);
  await f.reply(true);
  f.render("draft", 2);
  assert.deepEqual(f.queued(), []);
  assert.deepEqual(f.results, [{ sample: "draft", revision: 2, failed: true }]);
  f.render("draft", 3);
  await f.reply();
  assert.deepEqual(f.results.at(-1), { sample: "draft", revision: 3, failed: false });
});

function pacedFixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let time = 0;
  const f = fixture(createLatestScan(undefined, () => time));
  return { ...f, tick(ms: number) { time += ms; t.mock.timers.tick(ms); } };
}

test("paced scans lead, make progress during typing, and trail with the latest unrendered draft", async (t) => {
  const f = pacedFixture(t);
  f.render("first");
  assert.deepEqual(f.queued(), ["first"]);
  await f.reply();
  for (const sample of ["second", "third", "fourth"]) {
    f.tick(9);
    f.render(sample);
    assert.deepEqual(f.queued(), []);
  }
  f.tick(3);
  assert.deepEqual(f.queued(), ["fourth"]);
  f.render("fifth");
  f.set("sixth");
  await f.reply();
  f.tick(29);
  f.set("final"); // No subsequent render to drive the trailing scan.
  assert.deepEqual(f.queued(), []);
  f.tick(1);
  assert.deepEqual(f.queued(), ["final"]);
  await f.reply();
  f.tick(100);
  assert.deepEqual(f.results.map(({ sample }) => sample), ["first", "final"]);
  assert.deepEqual(f.queued(), []);
});

test("a worker exceeding the cadence keeps the physical slot, then posts the latest draft immediately", async (t) => {
  const f = pacedFixture(t);
  f.render("first");
  f.render("second");
  f.tick(100);
  f.render("third");
  assert.deepEqual(f.queued(), ["first"]);
  await f.reply();
  assert.deepEqual(f.queued(), ["third"]);
  assert.deepEqual(f.results, []);
  await f.reply();
});

test("reset and checker revisions supersede a waiting timer without resurrecting its draft", async (t) => {
  const f = pacedFixture(t);
  f.render("first");
  await f.reply();
  f.render("old trailing");
  f.tick(10);
  f.reset();
  f.render("replacement");
  assert.deepEqual(f.queued(), ["replacement"]);
  await f.reply();
  f.render("replacement edited");
  f.tick(20); // The old timer would have fired now.
  assert.deepEqual(f.queued(), []);
  assert.deepEqual(f.render("replacement edited", 1), []);
  assert.deepEqual(f.queued(), ["replacement edited"]);
  await f.reply();
  f.tick(100);
  assert.deepEqual(f.queued(), []);
  assert.deepEqual(f.results.map(({ sample, revision }) => [sample, revision]),
    [["first", 0], ["replacement", 0], ["replacement edited", 1]]);
});

test("an in-flight reply cannot settle a new draft with identical text after reset", async (t) => {
  const f = pacedFixture(t);
  f.render("same");
  f.reset();
  assert.deepEqual(f.render("same"), []);
  assert.deepEqual(f.queued(), ["same"]);
  await f.reply();
  assert.deepEqual(f.results, []);
  assert.deepEqual(f.queued(), ["same"]);
  await f.reply();
  assert.deepEqual(f.results, [{ sample: "same", revision: 0, failed: false }]);
});

test("a trailing timer revalidates the checker revision and drops cleared drafts", async (t) => {
  const f = pacedFixture(t);
  f.render("first");
  await f.reply();
  f.render("edited");
  f.set("edited", 1);
  f.tick(30);
  assert.deepEqual(f.queued(), ["edited"]);
  await f.reply();
  assert.equal(f.results.at(-1)?.revision, 1);
  f.render("new text", 1);
  f.clear();
  f.tick(30);
  assert.deepEqual(f.queued(), []);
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
