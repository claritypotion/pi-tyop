import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { CustomEditor, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createPiEditorHost } from "../src/pi-editor-host.ts";
import { scanMisspellings, type Range } from "../src/scan.ts";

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

/** A real Pi editor behind the parts of Pi's UI the host calls, with the widgets it registers. */
function piEditor() {
  type Args = ConstructorParameters<typeof CustomEditor>;
  type Widget = Parameters<UI["setWidget"]>[1];
  const theme: Args[1] = {
    borderColor: plain,
    selectList: { selectedPrefix: plain, selectedText: plain, description: plain, scrollInfo: plain, noMatch: plain },
  };
  const tui = { terminal: { rows: 30 }, requestRender() {} };
  const keys = { matches: () => false };
  /* oxlint-disable typescript/no-unsafe-type-assertion -- Narrow headless fixtures for Pi's nominal classes. */
  let editor = new CustomEditor(tui as Args[0], theme, keys as unknown as Args[2], { paddingX: 0 });
  let factory: Factory | undefined = () => editor;
  const notices: string[] = [];
  const widgets = new Map<string, { placement: string | undefined; render(width: number): readonly string[] }>();
  const ui = {
    getEditorText: () => editor.getText(),
    getEditorComponent: () => factory,
    setEditorComponent(next: Factory | undefined) {
      factory = next;
      if (!next) return;
      const created = next(tui as Parameters<Factory>[0], theme, keys as unknown as Parameters<Factory>[2]);
      assert.ok(created instanceof CustomEditor);
      editor = created;
    },
    notify(message: string) { notices.push(message); },
    setWidget(key: string, content: Widget, options?: { placement?: string }) {
      widgets.delete(key);
      if (typeof content !== "function") return;
      const component = content(tui as Parameters<typeof content>[0], undefined as unknown as Parameters<typeof content>[1]);
      widgets.set(key, { placement: options?.placement, render: (width) => component.render(width) });
    },
  } as unknown as UI;
  /* oxlint-enable typescript/no-unsafe-type-assertion */
  return { get editor() { return editor; }, ui, notices, widgets };
}

test("a later factory that wraps mentions as units keeps underlines outside code fences", async () => {
  const app = piEditor();
  app.ui.setEditorComponent(undefined); // Tyop creates the stock editor first.
  const session = {
    active: true, checkerVersion: 0, suggester: undefined,
    checker: async (sample: string) => scanMisspellings(sample, word => word !== "chekc"),
  };
  const host = createPiEditorHost(session);
  assert.equal(host.attach(app.ui), "ready");
  const tyop = app.ui.getEditorComponent();
  assert.ok(tyop);
  const mention = "@abcdef";
  const count = 5;
  const mentions = mention.repeat(count);
  app.ui.setEditorComponent((...args) => {
    const base = tyop(...args);
    // Pi 1.8 uses the editor's segment method for both rendering and its visual map.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Model a wrapper customizing Pi's private segmentation.
    const layout = base as unknown as { segment(text: string, mode: string): Iterable<Intl.SegmentData> };
    const original = layout.segment.bind(layout);
    layout.segment = (text, mode) => {
      if (mode !== "grapheme" || !text.endsWith(mentions)) return original(text, mode);
      const prefix = text.slice(0, -mentions.length);
      return [...original(prefix, mode), ...Array.from({ length: count }, (_, i) =>
        ({ segment: mention, index: prefix.length + i * mention.length, input: text }))];
    };
    return base;
  });
  const { editor } = app;
  // At ten content columns the live editor needs six rows here, while stock Pi needs four.
  const text = ["correct ".repeat(280), "```", "xxxx" + mentions, "chekc ", "```", "chekc "].join("\n");
  const marks = () => editor.render(11).filter(row => row.includes("chekc")).map(row => row.includes(underline));
  editor.setText(text);
  editor.render(11);
  await setImmediate();
  assert.deepEqual(marks(), [false, true]);
  editor.setText(text.replace("xxxx", "xxxxx"));
  session.checkerVersion++; // Start the next scan immediately, keeping the cached layout.
  editor.render(11);
  await setImmediate();
  assert.deepEqual(marks(), [false, true]);
  host.close();
});

test("a fix is written in a real Pi editor: in place, cycling on repeat, and undone by Pi's undo", async () => {
  const { editor, ui, notices } = piEditor();
  const fileCompletions: string[] = [];
  let completions: { items: { value: string; label: string }[]; prefix: string } | null = null;
  editor.setAutocompleteProvider({
    getSuggestions: async (lines) => { fileCompletions.push(lines.join("\n")); return completions; },
    applyCompletion: (lines, cursorLine, cursorCol) => ({ lines, cursorLine, cursorCol }),
  });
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

test("the suggestion list goes where the setting says, and to a notice when that place cannot show it", async () => {
  const { editor, ui, notices, widgets } = piEditor();
  const host = createPiEditorHost({
    active: true, checkerVersion: 0, checker: async () => [],
    async suggester(sample) {
      const start = sample.indexOf("chekc");
      if (start >= 0) return { start, end: start + 5, words: ["check", "cheek"] };
      const long = sample.indexOf("lnog");
      return long < 0 ? undefined : { start: long, end: long + 4, words: ["long", "longitudinally"] };
    },
  });
  const fix = () => host.fix(ui);
  const border = "─".repeat(40);
  const listed = `── \x1b[39mcheck  cheek ${"─".repeat(24)}`;
  const row = () => widgets.get("tyop-suggestions")?.render(40);

  // A row of its own exists only while an editor is attached, and only for a row place.
  host.setPlace(ui, "row-below");
  assert.equal(widgets.size, 0);
  assert.equal(host.attach(ui), "ready");
  assert.deepEqual([...widgets.values()].map(({ placement }) => placement), ["belowEditor"]);
  host.setPlace(ui, "bottom-border");
  assert.equal(widgets.size, 0, "a border needs no row");

  editor.setText("Please chekc");
  assert.deepEqual([editor.render(40)[0], editor.render(40)[2]], [border, border]);
  await fix();
  assert.deepEqual([editor.render(40)[0], editor.render(40)[2]], [border, listed]);
  // Pi draws its completion list under the bottom border: the list stays in the border.
  editor.setAutocompleteProvider({
    getSuggestions: async () => ({ items: [{ value: "checkout", label: "checkout" }, { value: "checks", label: "checks" }], prefix: "chekc" }),
    applyCompletion: (lines, cursorLine, cursorCol) => ({ lines, cursorLine, cursorCol }),
  });
  editor.handleInput("\t");
  await setImmediate();
  assert.equal(editor.isShowingAutocomplete(), true);
  assert.equal(editor.render(40).length, 5);
  assert.equal(editor.render(40)[2], listed);
  editor.handleInput("\x1b");

  // Moving the list applies at once and ends a fix under way: its list was only known to fit the old place.
  host.setPlace(ui, "row-above");
  assert.deepEqual([...widgets.values()].map(({ placement }) => placement), ["aboveEditor"]);
  assert.deepEqual(row(), []);
  assert.deepEqual([editor.render(40)[0], editor.render(40)[2]], [border, border]);
  await fix();
  assert.equal(editor.getText(), "Please chekc", "the next press lists again, in the new place");
  assert.deepEqual(row(), ["check  cheek"]);
  await fix();
  assert.equal(editor.getText(), "Please check");
  assert.deepEqual(row(), ["\x1b[7mcheck\x1b[27m  cheek"]);
  editor.setPaddingX(2);
  assert.deepEqual(row(), ["  \x1b[7mcheck\x1b[27m  cheek"], "lined up with the draft");
  editor.setPaddingX(0);
  editor.handleInput(" ");
  assert.deepEqual(row(), [], "typing on takes the list, and its row, away");
  assert.deepEqual(notices, []);

  // With no fix under way the row costs a frame nothing: it does not read the draft.
  let reads = 0;
  const getLines = editor.getLines.bind(editor);
  editor.getLines = () => { reads++; return getLines(); };
  assert.deepEqual(row(), []);
  assert.equal(reads, 0);

  // A row too narrow for the list, or one Pi has not drawn yet, must not lead to a word written unseen.
  editor.setText("Tiny chekc");
  assert.deepEqual(widgets.get("tyop-suggestions")?.render(4), []);
  await fix();
  assert.deepEqual(notices, ["Suggestions: check, cheek"]);
  assert.deepEqual(widgets.get("tyop-suggestions")?.render(4), [], "nothing wider than the row is drawn");
  host.setPlace(ui, "row-below");
  assert.deepEqual([...widgets.values()].map(({ placement }) => placement), ["belowEditor"], "one row, moved");
  editor.setText("Wee chekc");
  await fix();
  assert.deepEqual(notices.slice(1), ["Suggestions: check, cheek"]);
  assert.deepEqual(row(), ["check  cheek"]);

  host.setPlace(ui, "top-border");
  assert.equal(widgets.size, 0);
  assert.equal(editor.render(40)[0], border);
  await fix();
  assert.equal(editor.render(40)[0], listed);
  assert.equal(notices.length, 2);
  // Every word is shown before it is written: one that can never fit sends the whole list to a notice.
  editor.setText("So lnog");
  assert.equal(editor.render(18)[0], "─".repeat(18));
  await fix();
  assert.equal(editor.render(18)[0], `── \x1b[39mlong ${"─".repeat(10)}`);
  assert.deepEqual(notices.slice(2), ["Suggestions: long, longitudinally"]);

  // A press already on its way when the list moves writes nothing: its list was only known to fit the old place.
  editor.setText("Late chekc");
  editor.render(40);
  await fix();
  assert.equal(editor.render(40)[0], listed);
  const late = host.fix(ui);
  host.setPlace(ui, "row-below");
  await late;
  assert.equal(editor.getText(), "Late chekc");
  await fix();
  assert.equal(editor.getText(), "Late chekc", "the next press lists again");
  assert.deepEqual(notices.slice(3), ["Suggestions: check, cheek"], "in a row Pi has not drawn yet, so as a notice");

  // The row goes when the editor it lists for does: on a replacement by another extension, and on close.
  host.setPlace(ui, "row-above");
  assert.equal(widgets.size, 1);
  ui.setEditorComponent(() => editor);
  assert.equal(host.checkAttachment(ui), "editor-replaced");
  assert.equal(widgets.size, 0);
  editor.setText("");
  assert.equal(host.attach(ui), "ready");
  assert.equal(widgets.size, 1);
  host.close();
  assert.equal(widgets.size, 0, "closing takes the row away");
});
