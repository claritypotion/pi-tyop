import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createPiEditorHost } from "../src/pi-editor-host.ts";
import type { Range } from "../src/scan.ts";

const color = "\x1b[31m";
const underline = "\x1b[4:3m";
type UI = ExtensionContext["ui"];
type Factory = NonNullable<ReturnType<UI["getEditorComponent"]>>;

function fixture() {
  let scans = 0;
  let draftReads = 0;
  let layouts = 0;
  let redraws = 0;
  let swaps = 0;
  let addGutter = false;
  let onLayoutRead: (() => void) | undefined;
  let complete: ((ranges: readonly Range[]) => void) | undefined;
  const host = createPiEditorHost({ active: true, checkerVersion: 0, checker: () => {
    scans++;
    assert.equal(complete, undefined);
    return new Promise((resolve) => { complete = resolve; });
  } });

  // A prior extension adds color without changing the logical geometry.
  function priorEditor() {
    let draft = "";
    return {
      getText: () => draft,
      setText: (value: string) => { draft = value; },
      handleInput() {}, invalidate() {},
      get lastWidth() { onLayoutRead?.(); return 20; },
      scrollOffset: 0, renderedVisibleLineCount: 1,
      getLines: () => { draftReads++; return [draft]; },
      getPaddingX: () => 0,
      buildVisualLineMap() { layouts++; return [{ logicalLine: 0, startCol: 0, length: draft.length }]; },
      render: (_width: number) => ["top", `${color}${addGutter ? "> " : ""}${draft}\x1b[0m`, "bottom"],
    };
  }
  let editor: ReturnType<Factory> = priorEditor();
  let factory: Factory | undefined = priorEditor;
  const tui = { requestRender: () => { redraws++; } };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only model the Pi UI members Tyop calls.
  const ui = {
    getEditorText: () => editor.getExpandedText?.() ?? editor.getText(),
    getEditorComponent: () => factory,
    setEditorComponent(next: Factory | undefined) {
      swaps++;
      // Like pinned Pi, publish the new factory before invoking it and then
      // transfer the text into the returned component.
      factory = next;
      const draft = editor.getExpandedText?.() ?? editor.getText();
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion, typescript/no-unsafe-class-instance-assignment -- The fixture factories use no Pi internals.
      editor = next ? next(tui as Parameters<Factory>[0], {} as Parameters<Factory>[1], {} as Parameters<Factory>[2]) : priorEditor();
      editor.setText(draft);
    },
    notify() {},
  } as unknown as UI;
  return {
    host, ui, priorEditor,
    get editor() { return editor; },
    get work() { return { scans, draftReads, layouts, redraws }; },
    get swaps() { return swaps; },
    addGutter() { addGutter = true; },
    onNextLayoutRead(fn: () => void) {
      onLayoutRead = () => { onLayoutRead = undefined; fn(); };
    },
    async finishScan() {
      assert.ok(complete);
      complete([{ start: 0, end: 5 }]);
      complete = undefined;
      await setImmediate();
    },
  };
}

test("a composed editor keeps its color and fails closed when its render adds a gutter", async () => {
  const app = fixture();
  assert.equal(app.host.attach(app.ui), "ready");
  app.editor.setText("chekc");
  app.editor.render(20);
  await app.finishScan();
  assert.ok(app.editor.render(20)[1]?.startsWith(color + underline));
  app.addGutter();
  assert.deepEqual(app.editor.render(20), ["top", `${color}> chekc\x1b[0m`, "bottom"]);
  assert.equal(app.editor.getText(), "chekc");
  assert.equal(app.work.scans, 1);
  assert.equal(app.work.layouts, 1);
  app.host.close();
});

test("a later factory delegating to Tyop keeps its render and draft without another factory swap", async () => {
  const app = fixture();
  assert.equal(app.host.attach(app.ui), "ready");
  const captured = app.ui.getEditorComponent();
  assert.ok(captured);
  const later: Factory = (...args) => {
    const base = captured(...args);
    const render = base.render.bind(base);
    base.render = (width) => [...render(width), "later"];
    return base;
  };
  app.editor.setText("chekc");
  app.ui.setEditorComponent(later);
  const newer = app.editor;
  const render = Object.getOwnPropertyDescriptor(newer, "render");
  assert.equal(app.host.checkAttachment(app.ui), "ready");
  assert.equal(app.host.attach(app.ui), "ready", "an explicit enable must not recreate a composed editor");
  assert.equal(app.ui.getEditorComponent(), later);
  assert.equal(app.editor, newer);
  assert.deepEqual(Object.getOwnPropertyDescriptor(newer, "render"), render);
  assert.equal(newer.getText(), "chekc");
  assert.equal(app.swaps, 2);

  newer.render(20);
  await app.finishScan();
  const rows = newer.render(20);
  assert.ok(rows[1]?.startsWith(color + underline));
  assert.equal(rows.at(-1), "later");

  app.host.close();
  assert.equal(app.swaps, 2);
  assert.equal(app.ui.getEditorComponent(), later);
  assert.equal(app.editor, newer);
  assert.deepEqual(Object.getOwnPropertyDescriptor(newer, "render"), render);
  assert.equal(newer.getText(), "chekc");
  const before = app.work;
  const undecorated = ["top", `${color}chekc\x1b[0m`, "bottom", "later"];
  assert.deepEqual(newer.render(20), undecorated);
  app.ui.setEditorComponent(later);
  assert.deepEqual(app.editor.render(20), undecorated, "the captured factory stays inert after shutdown");
  assert.deepEqual(app.work, before);
});

for (const first of ["scan completion", "old editor render"] as const) {
  test(`a direct takeover stops Tyop work on ${first} without a lifecycle event`, async () => {
    const app = fixture();
    assert.equal(app.host.attach(app.ui), "ready");
    const old = app.editor;
    old.setText("chekc");
    old.render(20);
    const before = app.work;
    assert.equal(before.scans, 1);
    app.ui.setEditorComponent(app.priorEditor);
    // The old result may still finish. Neither path should read the old draft,
    // refresh layout, or queue another scan/redraw before an activation check.
    if (first === "scan completion") await app.finishScan();
    old.setText("erorr");
    assert.deepEqual(old.render(20), ["top", `${color}erorr\x1b[0m`, "bottom"]);
    assert.deepEqual(app.work, before);
    if (first === "old editor render") await app.finishScan();
    app.host.redraw();
    app.host.reset();
    assert.equal(app.host.checkAttachment(app.ui), "editor-replaced");
    assert.equal(app.host.attach(app.ui), "draft-present");
    assert.deepEqual(app.work, before);
    app.host.close();
    assert.equal(app.ui.getEditorComponent(), app.priorEditor);
    assert.equal(app.editor.getText(), "chekc");
    assert.equal(app.swaps, 2);
  });
}

test("a layout getter that replaces the editor cannot submit a stale scan", () => {
  const app = fixture();
  assert.equal(app.host.attach(app.ui), "ready");
  const old = app.editor;
  old.setText("chekc");
  app.onNextLayoutRead(() => app.ui.setEditorComponent(app.priorEditor));
  assert.deepEqual(old.render(20), ["top", `${color}chekc\x1b[0m`, "bottom"]);
  assert.equal(app.work.scans, 0);
  assert.equal(app.host.checkAttachment(app.ui), "editor-replaced");
  assert.equal(app.editor.getText(), "chekc");
  app.host.close();
});
