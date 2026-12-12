import assert from "node:assert/strict";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import { installUnderline } from "../src/editor.ts";
import { paintBorderList, paintListRow, paintRow } from "../src/paint.ts";
import { createPiLineWrapper } from "../src/pi-editor-host.ts";
import { scanMisspellings, MAX_DRAFT_UNITS } from "../src/scan.ts";
import { createLatestScan } from "../src/spell-render-state.ts";

const u = (text: string) => `\x1b[4:3m\x1b[58:2::255:85:85m${text}\x1b[59m\x1b[24m`;
const plain = (text: string) => text;
const fixedRevision = () => 0;
const noRedraw = { requestRender() {} };

function manualWorker() {
  let pending: (() => void) | undefined;
  return {
    checker(this: void, correct: (word: string) => boolean) {
      return (sample: string) => new Promise<ReturnType<typeof scanMisspellings>>((resolve, reject) => {
        assert.equal(pending, undefined, "only one scan may be in flight");
        pending = () => {
          try { resolve(scanMisspellings(sample, correct)); } catch (error) { reject(error); }
        };
      });
    },
    async idle(this: void) {
      const job = pending;
      pending = undefined;
      job?.();
      await Promise.resolve();
    },
  };
}

test("underlines source coordinates despite emoji, color and contiguous cursor metadata", () => {
  const cursor = "\x1b_pi:c\x07\x1b_pi:fc\x07";
  const cursorEnd = "\x1b_pi:/fc\x07";
  const prefix = "🧪 chekc";
  const rendered = `\x1b[31m🧪 che${cursor}k${cursorEnd}\x1b[0mc  `;
  assert.equal(paintRow(rendered, prefix, [{ start: 3, end: 8 }]),
    `\x1b[31m🧪 ${u("che")}${cursor}${u("k")}${cursorEnd}\x1b[0m${u("c")}  `);
});

test("does not guess offsets for transformed or unsupported rows", () => {
  for (const row of ["xxalpha", "alpha beta", "al\x1b[2Dpha", "alpha\x1b_pi:c", "alpha\x1b[0mX"]) {
    assert.equal(paintRow(row, "alpha", [{ start: 0, end: 5 }]), row);
  }
});

test("does not reset an existing underline, but permits other decorators' colors", () => {
  const ranges = [{ start: 0, end: 5 }];
  for (const sgr of ["4", "4:5", "31;4", "21", "58:2::1:2:3"]) {
    const row = `\x1b[${sgr}mchekc next\x1b[0m`;
    assert.equal(paintRow(row, "chekc next", ranges), row);
  }
  const foreground = "\x1b[38;2;4;21;58m";
  assert.equal(paintRow(`${foreground}chekc next`, "chekc next", ranges), `${foreground}${u("chekc")} next`);
});

test("wraps and scrolls without changing borders, completion rows, editor object or base output", async () => {
  const { idle, checker } = manualWorker();
  const rows = ["top", " kc ", " chekc ", "bottom", " completion"];
  const editor = {
    scrollOffset: 1,
    renderedVisibleLineCount: 2,
    lastWidth: 5,
    getPaddingX: () => 1,
    getLines: () => ["chekc", "chekc"],
    buildVisualLineMap: () => [
      { logicalLine: 0, startCol: 0, length: 3 },
      { logicalLine: 0, startCol: 3, length: 2 },
      { logicalLine: 1, startCol: 0, length: 5 },
    ],
    render(_width: number) { assert.equal(this, editor); return rows; },
  };
  let on = true;
  assert.ok(installUnderline(editor, () => on ? checker(() => false) : undefined, fixedRevision, noRedraw));
  assert.equal(editor.render(7), rows);
  await idle();
  assert.deepEqual(editor.render(7), ["top", ` ${u("kc")} `, ` ${u("chekc")} `, "bottom", " completion"]);
  assert.equal(rows[1], " kc ");
  on = false;
  assert.equal(editor.render(7), rows);
});

test("defers only the word touching the insert cursor and repaints on mode or cursor changes", async () => {
  const { idle, checker } = manualWorker();
  let mode: string | undefined;
  let col = 11; // end of the second word, just before its delimiter
  const editor = {
    scrollOffset: 0,
    renderedVisibleLineCount: 1,
    lastWidth: 20,
    getPaddingX: () => 0,
    getLines: () => ["chekc erorr "],
    getMode: () => mode,
    getCursor: () => ({ line: 0, col }),
    buildVisualLineMap: () => [{ logicalLine: 0, startCol: 0, length: 12 }],
    render(_width: number) { return ["top", "chekc erorr ", "bottom"]; },
  };
  let lookups = 0;
  let layouts = 0;
  const map = editor.buildVisualLineMap;
  editor.buildVisualLineMap = () => { layouts++; return map(); };
  assert.ok(installUnderline(editor, () => checker(() => { lookups++; return false; }), fixedRevision, noRedraw));
  const row = () => editor.render(20)[1];
  assert.equal(row(), "chekc erorr ");
  await idle();
  assert.equal(row(), `${u("chekc")} erorr `); // stock Pi acts like Insert
  col = 12;
  assert.equal(row(), `${u("chekc")} ${u("erorr")} `);
  col = 2; // stock Pi: a word the cursor moved into keeps its mark
  assert.equal(row(), `${u("chekc")} ${u("erorr")} `);
  col = 5;
  assert.equal(row(), `chekc ${u("erorr")} `);
  mode = "insert";
  col = 2;
  assert.equal(row(), `chekc ${u("erorr")} `);
  col = 0;
  assert.equal(row(), `chekc ${u("erorr")} `);
  mode = "normal";
  assert.equal(row(), `${u("chekc")} ${u("erorr")} `);
  assert.equal(lookups, 2);
  assert.equal(layouts, 1);
  editor.lastWidth = 18;
  row();
  assert.equal(layouts, 2);
});

test("an insert cursor at a wrap boundary suppresses both fragments of the active word", async () => {
  const { idle, checker } = manualWorker();
  let col = 3;
  const editor = {
    scrollOffset: 0,
    renderedVisibleLineCount: 3,
    lastWidth: 3,
    getPaddingX: () => 0,
    getLines: () => ["chekc ", "teh"],
    getMode: () => "insert",
    getCursor: () => ({ line: 0, col }),
    buildVisualLineMap: () => [
      { logicalLine: 0, startCol: 0, length: 3 },
      { logicalLine: 0, startCol: 3, length: 3 },
      { logicalLine: 1, startCol: 0, length: 3 },
    ],
    render(_width: number) { return ["top", "che", "kc ", "teh", "bottom"]; },
  };
  assert.ok(installUnderline(editor, () => checker(() => false), fixedRevision, noRedraw));
  editor.render(3);
  await idle();
  assert.deepEqual(editor.render(3), ["top", "che", "kc ", u("teh"), "bottom"]);
  col = 6; // after the trailing space, outside the active misspelling
  assert.deepEqual(editor.render(3), ["top", u("che"), `${u("kc")} `, u("teh"), "bottom"]);
});

test("a tail edit outside the scan prefix reuses the prefix layout and scan", async () => {
  const { idle, checker } = manualWorker();
  const tail = ".".repeat(MAX_DRAFT_UNITS);
  const lines = ["chekc", tail];
  let lookups = 0;
  let layouts = 0;
  const editor = {
    scrollOffset: 0,
    renderedVisibleLineCount: 0,
    lastWidth: MAX_DRAFT_UNITS + 1,
    getPaddingX: () => 0,
    getLines: () => lines,
    buildVisualLineMap: () => {
      layouts++;
      return lines.map((line, logicalLine) => ({ logicalLine, startCol: 0, length: line.length }));
    },
    render(_width: number) {
      this.renderedVisibleLineCount = lines.length;
      return ["top", ...lines, "bottom"];
    },
  };
  assert.ok(installUnderline(editor, () => checker(() => { lookups++; return false; }), fixedRevision, noRedraw));
  editor.render(editor.lastWidth);
  await idle();
  assert.deepEqual(editor.render(editor.lastWidth), ["top", u("chekc"), tail, "bottom"]);
  assert.equal(layouts, 1);
  assert.equal(lookups, 1);

  // The extra row lies beyond even the scanner's one-unit lookahead.
  lines.push("tyop");
  assert.deepEqual(editor.render(editor.lastWidth), ["top", u("chekc"), tail, "tyop", "bottom"]);
  assert.equal(layouts, 1);
  assert.equal(lookups, 1);

  // A change to a logical line that crosses the scan boundary can still affect wrapping.
  lines[1] = `${tail} changed`;
  assert.deepEqual(editor.render(editor.lastWidth), ["top", u("chekc"), `${tail} changed`, "tyop", "bottom"]);
  assert.equal(layouts, 2);
  assert.equal(lookups, 1);
});

function realEditor() {
  type Args = ConstructorParameters<typeof CustomEditor>;
  const theme: Args[1] = {
    borderColor: plain,
    selectList: { selectedPrefix: plain, selectedText: plain, description: plain, scrollInfo: plain, noMatch: plain },
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only the terminal height and redraw hook are used.
  const tui = { terminal: { rows: 30 }, requestRender() {} } as Args[0];
  const keys = { matches: () => false };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow headless fixtures for Pi's nominal classes.
  const editor = new CustomEditor(tui, theme, keys as unknown as Args[2], { paddingX: 0 });
  return { editor, wrap: createPiLineWrapper(tui, theme) };
}

const markChekc = async (sample: string) => scanMisspellings(sample, word => word !== "chekc");

test("rewrapping one edited line matches Pi's full map through scrolling and changes in row count", async () => {
  const { editor, wrap } = realEditor();
  const { editor: reference } = realEditor();
  const edits: string[] = [];
  assert.ok(installUnderline(editor, () => markChekc, fixedRevision, {
    ...noRedraw, scheduler: createLatestScan(0),
    wrapLine(line, width) {
      edits.push(line);
      return wrap(line, width);
    },
  }));
  assert.ok(installUnderline(reference, () => markChekc, fixedRevision, { ...noRedraw, scheduler: createLatestScan(0) }));
  async function compare(text: string, width: number) {
    editor.setText(text);
    reference.setText(text);
    assert.deepEqual(editor.render(width), reference.render(width));
    await Promise.resolve();
    const rows = editor.render(width);
    assert.deepEqual(rows, reference.render(width));
    assert.ok(rows.some(row => row.includes(u("chekc"))));
  }

  const long = "correct ".repeat(400);
  const middle = "🙂 e\u0301 言語 chekc ".repeat(3);
  await compare(`${long}\n\nchekc `, 25);
  await compare(`${long}\n${middle}\nchekc `, 25);
  await compare(`${long}\n\nchekc `, 25);
  assert.deepEqual(edits, [middle, ""]);

  await compare(`${long}\nnew width\nchekc `, 30);
  await compare(`${long}\ntwo\nchekc lines `, 30);
  await compare(`${long}\ntwo\nextra\nchekc lines `, 30);
  await compare(`${long}\ntwo\n[paste #1 1001 chars]\nchekc lines `, 30);
  await compare(`${long}\ntwo\nextra\nchekc lines `, 30);
  const short = "correct ".repeat(8);
  await compare(`${short}\nchekc `, 30);
  await compare(`${short}\nchekc again `, 30);
  assert.deepEqual(edits, [middle, ""], "ambiguous changes and short drafts use the full map");
  assert.equal(wrap("a\tb", 30), undefined, "a scratch editor must preserve the source exactly");
});

test("real Pi rewraps a collapsed paste made literal without changing the raw text", async () => {
  const { idle, checker } = manualWorker();
  const { editor } = realEditor();
  const paste = "x".repeat(1001);
  editor.setText("chekc ");
  editor.handleInput(`\x1b[200~${paste}\x1b[201~`);
  const raw = editor.getText();
  assert.equal(raw, "chekc [paste #1 1001 chars]");
  assert.equal(editor.getExpandedText(), `chekc ${paste}`);

  let scans = 0;
  const scan = checker((word) => word !== "chekc");
  const check = (sample: string) => { scans++; return scan(sample); };
  assert.ok(installUnderline(editor, () => check, fixedRevision, noRedraw));
  editor.render(25);
  await idle();
  assert.ok(editor.render(25)[1]?.includes(u("chekc")));

  editor.setText(raw); // Clears Pi's paste registry, changing wrap geometry only.
  assert.equal(editor.getText(), raw);
  assert.equal(editor.getExpandedText(), raw);
  assert.ok(editor.render(25)[1]?.includes(u("chekc")));
  assert.equal(scans, 1);
});

test("an incompatible rendered row does not prevent painting valid neighbors", async () => {
  const { idle, checker } = manualWorker();
  const lines = ["chekc", "mispell", "erorr"];
  const rows = ["top", "chekc", "Mispell", "erorr", "bottom"];
  const editor = {
    scrollOffset: 0,
    renderedVisibleLineCount: lines.length,
    lastWidth: 20,
    getPaddingX: () => 0,
    getLines: () => lines,
    buildVisualLineMap: () => lines.map((line, logicalLine) => ({ logicalLine, startCol: 0, length: line.length })),
    render(_width: number) { return rows; },
  };
  const issues: string[] = [];
  assert.ok(installUnderline(editor, () => checker(() => false), fixedRevision,
    { requestRender() {}, onDiagnostic: (issue) => issues.push(issue) }));
  assert.equal(editor.render(20), rows);
  await idle();
  assert.deepEqual(editor.render(20), ["top", u("chekc"), "Mispell", u("erorr"), "bottom"]);
  editor.render(20);
  assert.deepEqual(issues, ["unpaintable-row"]);
});

test("a checker revision repaints an unchanged draft without rebuilding its layout", async () => {
  const { idle, checker } = manualWorker();
  let correct = true;
  let revision = 0;
  const updateChecker = (accepts: boolean) => { correct = accepts; revision++; };
  let layouts = 0;
  const editor = {
    scrollOffset: 0,
    renderedVisibleLineCount: 1,
    lastWidth: 20,
    getPaddingX: () => 0,
    getLines: () => ["colour"],
    buildVisualLineMap: () => {
      layouts++;
      return [{ logicalLine: 0, startCol: 0, length: 6 }];
    },
    render(_width: number) { return ["top", "colour", "bottom"]; },
  };
  assert.ok(installUnderline(editor, () => checker(() => correct), () => revision, noRedraw));
  const row = () => editor.render(20)[1];
  const settle = async () => { assert.equal(row(), "colour"); await idle(); return row(); };
  assert.equal(await settle(), "colour");
  updateChecker(false);
  assert.equal(await settle(), u("colour"));
  updateChecker(true);
  assert.equal(await settle(), "colour");
  assert.equal(layouts, 1);
});


test("keeps certified marks during scan pacing and redraws only if visible marks change", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let time = 0;
  const scheduler = createLatestScan(undefined, () => time);
  const tick = (ms: number) => { time += ms; t.mock.timers.tick(ms); };
  const { idle, checker } = manualWorker();
  let draft = "chekc before erorr";
  let col = draft.length;
  let redraws = 0;
  let scans = 0;
  const editor = {
    scrollOffset: 0,
    renderedVisibleLineCount: 1,
    lastWidth: 80,
    getPaddingX: () => 0,
    getLines: () => [draft],
    getCursor: () => ({ line: 0, col }),
    buildVisualLineMap: () => [{ logicalLine: 0, startCol: 0, length: draft.length }],
    render(_width: number) { return ["top", draft, "bottom"]; },
  };
  const scan = checker((word) => word !== "chekc" && word !== "erorr" && word !== "tyop");
  assert.ok(installUnderline(editor, () => (text) => { scans++; return scan(text); }, fixedRevision,
    { scheduler, requestRender: () => { redraws++; } }));
  const row = () => editor.render(80)[1];
  assert.equal(row(), draft);
  await idle();
  assert.equal(redraws, 1);
  assert.equal(row(), `${u("chekc")} before erorr`);
  col = 6;
  assert.equal(row(), `${u("chekc")} before ${u("erorr")}`);
  assert.equal(scans, 1);

  draft = "chekc after erorr";
  assert.equal(row(), `${u("chekc")} after ${u("erorr")}`);
  tick(29);
  assert.equal(scans, 1);
  tick(1);
  await idle();
  assert.equal(redraws, 1); // exact reply paints the same marks as the provisional frame
  draft = "chekc tyop erorr";
  col = 10; // inside the new miss, hidden by the insert cursor
  assert.equal(row(), `${u("chekc")} tyop ${u("erorr")}`);
  tick(30);
  await idle();
  assert.equal(redraws, 1); // reply changed ranges, but not visible marks
  col = 5;
  assert.equal(row(), `chekc ${u("tyop")} ${u("erorr")}`);
  assert.equal(scans, 3);
});

function editorFixture() {
  const rows = ["top", "chekc", "bottom"];
  class Editor {
    scrollOffset = 0;
    renderedVisibleLineCount = 1;
    lastWidth = 20;
    getPaddingX(this: void) { return 0; }
    getLines(this: void) { return [rows[1] ?? ""]; }
    buildVisualLineMap(this: void) { return [{ logicalLine: 0, startCol: 0, length: 5 }]; }
    render(this: void, _width: number) { return rows; }
  }
  return { editor: new Editor(), rows };
}

test("inline completion requests a redraw only if it changes the returned frame", () => {
  const exact = [{ start: 0, end: 5 }];
  for (const alreadyExact of [true, false]) {
    const { editor } = editorFixture();
    const issues: string[] = [];
    let redraws = 0;
    let done = false;
    const scheduler: ReturnType<typeof createLatestScan> = {
      reset() { done = false; },
      rangesFor(target, view) {
        if (done) return exact;
        done = true;
        view.complete(target, exact, false);
        return alreadyExact ? exact : [];
      },
    };
    assert.ok(installUnderline(editor, () => () => Promise.resolve(exact), fixedRevision,
      { scheduler, requestRender: () => { redraws++; }, onDiagnostic: (issue) => issues.push(issue) }));
    assert.equal(editor.render(20)[1], alreadyExact ? u("chekc") : "chekc");
    assert.equal(redraws, alreadyExact ? 0 : 1);
    assert.equal(editor.render(20)[1], u("chekc"));
    assert.deepEqual(issues, []);
  }
});

test("a scanner throwing before returning a promise fails closed without a host diagnostic", () => {
  const { editor, rows } = editorFixture();
  const issues: string[] = [];
  let redraws = 0;
  let attempts = 0;
  const check = () => { attempts++; throw new Error("checker failed"); };
  assert.ok(installUnderline(editor, () => check, fixedRevision,
    { requestRender: () => { redraws++; }, onDiagnostic: (issue) => issues.push(issue) }));
  assert.equal(editor.render(20), rows);
  assert.equal(editor.render(20), rows);
  assert.equal(attempts, 1);
  assert.equal(redraws, 0);
  assert.deepEqual(issues, ["scanner-failure"]);
});

test("rejects unsupported or unpatchable hosts and fails closed if geometry breaks", async () => {
  const { idle, checker } = manualWorker();
  const { editor, rows } = editorFixture();
  const issues: string[] = [];
  const options = { requestRender() {}, onDiagnostic: (issue: string) => issues.push(issue) };
  const render = editor.render;
  const incomplete = { render, getLines: editor.getLines, getPaddingX: editor.getPaddingX,
    buildVisualLineMap: editor.buildVisualLineMap };
  assert.equal(installUnderline(incomplete, () => checker(() => false), fixedRevision, options), undefined);
  assert.equal(incomplete.render, render);
  assert.equal(installUnderline(Object.freeze(editorFixture().editor), () => checker(() => false), fixedRevision, options), undefined);
  assert.ok(installUnderline(editor, () => checker(() => false), fixedRevision, options));
  assert.equal(editor.render(20), rows);
  await idle();
  assert.equal(editor.render(20)[1], u("chekc"));
  editor.scrollOffset = -1;
  assert.equal(editor.render(20), rows);
  assert.deepEqual(issues, ["unsupported-host", "unsupported-host", "unsupported-host"]);
});

test("a failing scanner reports once and retries only on a new key", async () => {
  const { idle, checker } = manualWorker();
  const { editor, rows } = editorFixture();
  const issues: string[] = [];
  let fail = true;
  let revision = 0;
  let redraws = 0;
  assert.ok(installUnderline(editor, () => checker(() => {
    if (fail) throw new Error("checker failed");
    return false;
  }), () => revision, { requestRender: () => { redraws++; }, onDiagnostic: (issue) => issues.push(issue) }));
  assert.equal(editor.render(20), rows);
  await idle();
  assert.deepEqual(issues, ["scanner-failure"]);
  assert.equal(redraws, 0);
  fail = false;
  assert.equal(editor.render(20), rows);
  await idle();
  assert.equal(redraws, 0);
  revision++;
  assert.equal(editor.render(20), rows);
  await idle();
  assert.equal(redraws, 1);
  assert.equal(editor.render(20)[1], u("chekc"));
});

test("detach restores the original render and its property ownership", () => {
  const { checker } = manualWorker();
  const { editor } = editorFixture();
  const inherited = editor.render;
  const attachment = installUnderline(editor, () => checker(() => false), fixedRevision, noRedraw);
  assert.ok(attachment);
  assert.ok(Object.hasOwn(editor, "render"));
  attachment.detach();
  attachment.detach();
  assert.equal(editor.render, inherited);
  assert.ok(!Object.hasOwn(editor, "render"));

  Object.defineProperty(editor, "render", { value: inherited, configurable: true });
  const own = Object.getOwnPropertyDescriptor(editor, "render");
  const next = installUnderline(editor, () => checker(() => false), fixedRevision, noRedraw);
  assert.ok(next);
  next.detach();
  assert.deepEqual(Object.getOwnPropertyDescriptor(editor, "render"), own);
});

test("detach cancels pending work and is inert inside a later wrapper", async () => {
  const { idle, checker } = manualWorker();
  const { editor, rows } = editorFixture();
  let checkerReads = 0;
  let redraws = 0;
  const attachment = installUnderline(editor, () => { checkerReads++; return checker(() => false); }, fixedRevision,
    { requestRender: () => { redraws++; } });
  assert.ok(attachment);
  const captured = editor.render;
  const later = (width: number) => [...captured(width), "later"];
  editor.render = later;
  assert.deepEqual(editor.render(20), [...rows, "later"]);
  assert.equal(checkerReads, 1);
  attachment.detach();
  await idle();
  assert.equal(redraws, 0);
  assert.equal(editor.render, later);
  assert.deepEqual(editor.render(20), [...rows, "later"]);
  await idle();
  assert.equal(checkerReads, 1);
});

test("oversized uncollapsed drafts do not trigger additional wrapping or checks", async () => {
  const { idle, checker } = manualWorker();
  const rows = ["top", "chekc", "bottom"];
  let lookups = 0;
  let layouts = 0;
  const editor = {
    scrollOffset: 0,
    renderedVisibleLineCount: 1,
    lastWidth: 20,
    getPaddingX: () => 0,
    getLines: () => ["chekc", "word ".repeat(7000)],
    buildVisualLineMap: () => { layouts++; return []; },
    render(_width: number) { return rows; },
  };
  assert.ok(installUnderline(editor, () => checker(() => { lookups++; return false; }), fixedRevision, noRedraw));
  assert.equal(editor.render(20), rows);
  await idle();
  assert.equal(layouts, 0);
  assert.equal(lookups, 0);
});


test("a list is written into the longest free stretch of a border, keeping its width and colors, and never over other content", () => {
  const items = ["check", "cheek", "chalk"].map((text) => ({ text, width: text.length }));
  const dim = "\x1b[38;5;240m";
  const row = (width: number) => `${dim}${"─".repeat(width)}\x1b[39m`;

  const painted = paintBorderList(row(30), items, 1);
  assert.equal(painted, `${dim}── \x1b[39mcheck  \x1b[7mcheek\x1b[27m  chalk${dim} ${"─".repeat(7)}\x1b[39m`);
  assert.equal(stripVTControlCharacters(painted).length, 30);
  assert.equal(stripVTControlCharacters(paintBorderList(row(19), items, -1)), "── check  cheek ───");
  assert.equal(stripVTControlCharacters(paintBorderList(row(19), items, 2)), "── cheek  chalk ───", "the selected item stays in view");
  assert.equal(stripVTControlCharacters(paintBorderList(row(11), items, 2)), "── chalk ──");
  assert.equal(stripVTControlCharacters(paintBorderList(row(10), items, 0)), "── check ─");
  assert.equal(paintBorderList(row(9), items, 0), row(9), "no room");
  assert.equal(paintBorderList(row(30), [], -1), row(30));
  const wide = [{ text: "日本", width: 4 }, { text: "語", width: 2 }];
  assert.equal(stripVTControlCharacters(paintBorderList("─".repeat(14), wide, -1)), "── 日本  語 ──");
  // An item too wide to show is passed over for the selected one, but never for an unseen one.
  const long = [{ text: "checkerboards", width: 13 }, { text: "chalk", width: 5 }];
  assert.equal(stripVTControlCharacters(paintBorderList(row(14), long, 1)), "── chalk ─────");
  assert.equal(paintBorderList(row(14), long, -1), row(14));
  assert.equal(paintBorderList(row(14), long, 0), row(14));

  // What a border already says stays: Pi's scroll count, pi-vim's mode, Pi's working status.
  const scroll = `${dim}─── ↑ 3 more ${"─".repeat(17)}\x1b[39m`;
  assert.equal(paintBorderList(scroll, items, 0), `${dim}─── ↑ 3 more ── \x1b[39m\x1b[7mcheck\x1b[27m  cheek${dim} ─\x1b[39m`);
  const mode = `${dim}${"─".repeat(22)}\x1b[0m\x1b[1m INSERT \x1b[0m${dim}─\x1b[39m`;
  assert.equal(paintBorderList(mode, items, -1), `${dim}── \x1b[39mcheck  cheek${dim} ${"─".repeat(6)}\x1b[0m\x1b[1m INSERT \x1b[0m${dim}─\x1b[39m`);
  const status = `${dim}── \x1b[39m\x1b[36m⠋ Working\x1b[39m${dim} ${"─".repeat(18)}\x1b[39m`;
  const working = paintBorderList(status, items, -1);
  assert.equal(stripVTControlCharacters(working), "── ⠋ Working ── check  cheek ──");
  assert.ok(working.endsWith(`cheek${dim}\x1b[39m\x1b[36m\x1b[39m${dim} ──\x1b[39m`), "the border's color comes back after the list");
  // After a full reset there is nothing to put back.
  const reset = `${dim}───\x1b[0m label ${"─".repeat(20)}`;
  assert.equal(paintBorderList(reset, items, -1), `${dim}───\x1b[0m label ── \x1b[39mcheck  cheek ${"─".repeat(4)}`);
  for (const taken of [`${dim}─── ↑ 3 more ${"─".repeat(9)}\x1b[39m`, "plain text", `\x1b]0;title\x07${"─".repeat(30)}`, `${"─".repeat(30)}\x1b[2K`]) {
    assert.equal(paintBorderList(taken, items, 0), taken);
  }
});

test("a list on a row of its own is indented like the draft and never wider than the row", () => {
  const items = ["check", "cheek", "chalk"].map((text) => ({ text, width: text.length }));
  assert.equal(paintListRow(items, 1, 30, 1), " check  \x1b[7mcheek\x1b[27m  chalk");
  assert.equal(paintListRow(items, -1, 19, 0), "check  cheek  chalk");
  assert.equal(paintListRow(items, -1, 18, 0), "check  cheek");
  assert.equal(paintListRow(items, 2, 14, 1), " cheek  \x1b[7mchalk\x1b[27m", "the selected item stays in view");
  assert.equal(paintListRow(items, 0, 6, 1), undefined, "no room");
  assert.equal(paintListRow([], -1, 30, 0), undefined);
});
