import assert from "node:assert/strict";
import { test } from "node:test";
import { projectRanges } from "../src/project-ranges.ts";

const lines = ["🧪 chekc erorr", "mispell"];
const starts = [0, 15];
const ranges = [{ start: 3, end: 8 }, { start: 9, end: 14 }, { start: 15, end: 22 }];
const layout = [
  { logicalLine: 0, startCol: 0, length: 6 },
  { logicalLine: 0, startCol: 6, length: 8 },
  { logicalLine: 1, startCol: 0, length: 7 },
];

test("projects clipped UTF-16 ranges onto wrapped rows in the viewport", () => {
  assert.deepEqual(projectRanges(lines, starts, ranges, layout, { offset: 1, count: 2 }, 1, undefined), [
    { visibleIndex: 0, text: "kc erorr", spans: [{ start: 1, end: 3 }, { start: 4, end: 9 }] },
    { visibleIndex: 1, text: "mispell", spans: [{ start: 1, end: 8 }] },
  ]);
});

const project = (offset: number, inside: boolean) =>
  projectRanges(lines, starts, ranges, layout, { offset: 0, count: 2 }, 0, { offset, inside });

test("suppresses the active range across wrap fragments", () => {
  const rest = [{ visibleIndex: 1, text: "kc erorr", spans: [{ start: 3, end: 8 }] }];
  assert.deepEqual(project(6, true), rest);
  assert.deepEqual(project(8, false), rest);
  assert.deepEqual(project(6, false), [
    { visibleIndex: 0, text: "🧪 che", spans: [{ start: 3, end: 6 }] },
    { visibleIndex: 1, text: "kc erorr", spans: [{ start: 0, end: 2 }, { start: 3, end: 8 }] },
  ]);
});

test("rejects invalid geometry instead of returning a partial projection", () => {
  const invalid = [...layout, { logicalLine: 1, startCol: 0, length: 8 }];
  assert.equal(projectRanges(lines, starts, ranges, invalid, { offset: 1, count: 3 }, 0, undefined), undefined);
});
