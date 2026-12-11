import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { CustomEditor, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createPiEditorHost } from "../src/pi-editor-host.ts";
import type { Range } from "../src/scan.ts";

const color = "\x1b[31m";
const underline = "\x1b[4:3m";
const plain = (text: string) => text;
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
  const host = createPiEditorHost({ active: true, checkerVersion: 0, suggester: undefined, checker: () => {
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

test("a fix is written in a real Pi editor: in place, cycling on repeat, and undone by Pi's undo", async () => {
  type Args = ConstructorParameters<typeof CustomEditor>;
  const theme: Args[1] = {
    borderColor: plain,
    selectList: { selectedPrefix: plain, selectedText: plain, description: plain, scrollInfo: plain, noMatch: plain },
  };
  const tui = { terminal: { rows: 30 }, requestRender() {} };
  const keys = { matches: () => false };
  /* oxlint-disable typescript/no-unsafe-type-assertion -- Narrow headless fixtures for Pi's nominal classes. */
  const editor = new CustomEditor(tui as Args[0], theme, keys as unknown as Args[2], { paddingX: 0 });
  let factory: Factory | undefined = () => editor;
  const notices: string[] = [];
  const fileCompletions: string[] = [];
  const ui = {
    getEditorText: () => editor.getText(),
    getEditorComponent: () => factory,
    setEditorComponent(next: Factory | undefined) {
      factory = next;
      next?.(tui as Parameters<Factory>[0], theme, keys as unknown as Parameters<Factory>[2]);
    },
    notify(message: string) { notices.push(message); },
  } as unknown as UI;
  let completions: { items: { value: string; label: string }[]; prefix: string } | null = null;
  editor.setAutocompleteProvider({
    getSuggestions: async (lines) => { fileCompletions.push(lines.join("\n")); return completions; },
    applyCompletion: (lines, cursorLine, cursorCol) => ({ lines, cursorLine, cursorCol }),
  });
  /* oxlint-enable typescript/no-unsafe-type-assertion */
  const suggestions: Record<string, string[]> = { chekc: ["check", "cheek"], xqzvk: [] };
  let lookup: Promise<void> | undefined;
  const host = createPiEditorHost({
    active: true, checkerVersion: 0, checker: async () => [],
    async suggester(sample, offset) {
      await lookup;
      for (const match of sample.matchAll(/[a-z]+/g)) {
        const words = suggestions[match[0]];
        if (words && match.index <= offset && offset <= match.index + match[0].length) {
          return { start: match.index, end: match.index + match[0].length, words };
        }
      }
      return undefined;
    },
  });
  assert.equal(host.attach(ui), "ready");
  const fix = () => host.fix(ui);

  editor.setText("Please chekc");
  const border = () => editor.render(40)[0] ?? "";
  assert.equal(border(), "─".repeat(40));
  await fix();
  assert.equal(editor.getText(), "Please chekc", "the first request only lists the suggestions");
  assert.equal(border(), `── \x1b[39mcheck  cheek ${"─".repeat(24)}`);
  await fix();
  assert.equal(editor.getText(), "Please check");
  assert.equal(border(), `── \x1b[39m\x1b[7mcheck\x1b[27m  cheek ${"─".repeat(24)}`);
  assert.deepEqual(editor.getCursor(), { line: 0, col: 12 });
  assert.equal(editor.isShowingAutocomplete(), false);
  await fix();
  assert.equal(editor.getText(), "Please cheek");
  await fix();
  assert.equal(editor.getText(), "Please chekc");
  editor.handleInput("\x1f"); // ctrl+-: Pi's undo
  assert.equal(editor.getText(), "Please cheek");
  editor.handleInput("\x1f");
  editor.handleInput("\x1f");
  assert.equal(editor.getText(), "Please chekc");
  editor.handleInput(" ");
  assert.equal(border(), "─".repeat(40), "typing on takes the list away");

  editor.setText("Please check xqzvk");
  await fix();
  assert.deepEqual(notices, ["No spelling suggestions for xqzvk"]);
  editor.setText("Please check");
  await fix();
  assert.equal(editor.getText(), "Please check", "an accepted word is left alone");
  assert.equal(border(), "─".repeat(40));
  assert.deepEqual(fileCompletions, [], "a fix does not go through Pi's completion");
  editor.handleInput("\t");
  await setImmediate();
  assert.deepEqual(fileCompletions, ["Please check"], "Tab is Pi's");

  // An open completion list belongs to the text as it is: no fix is listed or written under it.
  editor.setText("Please chekc");
  completions = { items: [{ value: "checkout", label: "checkout" }, { value: "checks", label: "checks" }], prefix: "chekc" };
  editor.handleInput("\t");
  await setImmediate();
  assert.equal(editor.isShowingAutocomplete(), true);
  await fix();
  assert.equal(border(), "─".repeat(40), "nothing is listed");
  await fix();
  assert.equal(editor.getText(), "Please chekc", "and nothing is written");
  editor.handleInput("\x1b");
  completions = null;
  assert.equal(editor.isShowingAutocomplete(), false);

  // A fix is an edit like typing: it tells Pi about the new text and ends a run of yanks.
  const changes: string[] = [];
  editor.onChange = (text) => changes.push(text);
  editor.setText("gone Please chekc");
  editor.handleInput("\x01"); // ctrl+a
  editor.handleInput("\x1bd"); // alt+d: kill "gone"
  editor.handleInput("\x05"); // ctrl+e
  editor.handleInput("\x17"); // ctrl+w: kill "chekc"
  editor.handleInput("\x19"); // ctrl+y: yank it back
  await fix();
  await fix();
  assert.equal(editor.getText(), " Please check");
  assert.equal(changes.at(-1), " Please check");
  editor.handleInput("\x1by"); // alt+y: yank-pop only follows a yank
  assert.equal(editor.getText(), " Please check");

  // A fix in a recalled history entry ends the recall, as typing would: Down must not load the old draft over it.
  editor.setText("");
  editor.addToHistory("Recall chekc");
  editor.handleInput("\x1b[A");
  assert.equal(editor.getText(), "Recall chekc");
  editor.handleInput("\x05"); // ctrl+e: to the end of the line
  await fix();
  await fix();
  assert.equal(editor.getText(), "Recall check");
  editor.handleInput("\x1b[B");
  editor.handleInput("\x1b[A");
  assert.equal(editor.getText(), "Recall check");

  // A border that cannot show the list (too narrow here; a working status in Pi) must not lead to a
  // word written unseen: the suggestions come as a notice first.
  assert.deepEqual(notices, ["No spelling suggestions for xqzvk"], "a list the border shows needs no notice");
  editor.setText("Tiny chekc");
  editor.render(9);
  await fix();
  assert.deepEqual(notices.slice(1), ["Suggestions: check, cheek"]);
  assert.equal(editor.getText(), "Tiny chekc");
  await fix();
  assert.equal(editor.getText(), "Tiny check");
  assert.equal(notices.length, 2);

  // The cursor left the word while its suggestions were looked up, so nothing was shown: the next press starts over.
  editor.setText("Wee chekc");
  editor.render(9);
  let answer: (() => void) | undefined;
  lookup = new Promise<void>((resolve) => { answer = resolve; });
  const pending = host.fix(ui);
  editor.handleInput("\x01"); // ctrl+a
  answer?.();
  await pending;
  lookup = undefined;
  assert.equal(notices.length, 2);
  editor.handleInput("\x05"); // ctrl+e: back on the word
  await fix();
  assert.equal(editor.getText(), "Wee chekc");
  assert.deepEqual(notices.slice(2), ["Suggestions: check, cheek"]);
  await fix();
  assert.equal(editor.getText(), "Wee check");
  editor.render(40);

  // A modal editor outside Insert mode, as pi-vim in Normal mode, keeps its cursor on a character.
  Object.assign(editor, { getMode: () => "normal" });
  editor.setText("Kindly chekc");
  await fix();
  await fix();
  assert.equal(editor.getText(), "Kindly check");
  assert.deepEqual(editor.getCursor(), { line: 0, col: 11 });

  // An editor without the members a write needs is left alone, and says so.
  Object.assign(editor, { pushUndoSnapshot: undefined });
  await fix();
  assert.equal(editor.getText(), "Kindly check");
  assert.equal(notices.at(-1), "This Pi editor does not expose a compatible draft for spelling suggestions.");
  host.close();
});
