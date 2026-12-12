import assert from "node:assert/strict";
import fs, { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { Worker } from "node:worker_threads";
import { initTheme, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings } from "@earendil-works/pi-tui";
import tyopExtension from "../src/extension.ts";
import { readSettingsFile } from "../src/settings-file.ts";
import { showSettingsPanel } from "../src/settings-panel.ts";
import type { TyopSettings } from "../src/settings.ts";

type UI = ExtensionContext["ui"];
type Factory = Parameters<UI["custom"]>[0];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

for (const state of ["disposed before success", "disposed before failure", "still open", "startup loading"] as const) {
  test(`inline settings panel defers Esc during an action: ${state}`, async () => {
    initTheme("dark");
    const action = deferred<void>();
    const closed = deferred<void>();
    let panel: Awaited<ReturnType<Factory>> | undefined;
    let draft = "";
    let changes = 0;
    let closes = 0;
    let renders = 0;
    const errors: string[] = [];
    /* oxlint-disable typescript/no-unsafe-type-assertion, typescript/no-unsafe-class-instance-assignment -- Only model the Pi UI members the panel actually calls. */
    const ui = {
      getEditorText: () => draft,
      notify: (message: string) => errors.push(message),
      async custom(factory: Factory, options: Parameters<UI["custom"]>[1]) {
        assert.equal(options?.overlay, false);
        const savedDraft = draft;
        panel = await factory(
          { requestRender: () => renders++ } as unknown as Parameters<Factory>[0],
          { fg: (_color: string, text: string) => text } as Parameters<Factory>[1], getKeybindings() as Parameters<Factory>[2],
          () => { closes++; draft = savedDraft; closed.resolve(); },
        );
        return closed.promise; // Pi doesn't settle custom() on session switch.
      },
    } as unknown as UI;
    /* oxlint-enable typescript/no-unsafe-type-assertion, typescript/no-unsafe-class-instance-assignment */
    const loading = state === "startup loading";
    const open = showSettingsPanel(ui, () => loading ? "loading" : "off", undefined, (enabled) => {
      assert.equal(enabled, !loading, "toggling during startup loading cancels enablement");
      changes++;
      return action.promise;
    }, async () => undefined, [], "ctrl+.");
    await Promise.resolve();
    assert.ok(panel?.handleInput && panel.dispose);
    if (loading) assert.ok(panel.render(80).map(stripVTControlCharacters).some((line) => /Session spell checking\s+loading$/.test(line)));
    panel.handleInput(" ");
    panel.handleInput("\u001B");
    assert.equal(changes, 1);
    assert.equal(closes, 0, "Esc is deferred while the action is pending");
    const disposed = state === "disposed before success" || state === "disposed before failure";
    if (disposed) {
      panel.dispose();
      draft = "new session's draft";
    }
    const previousRenders = renders;
    if (state === "disposed before failure") action.reject(new Error("late settings failure"));
    else action.resolve();
    assert.equal(await Promise.race([open.then(() => "closed"), setImmediate("pending")]), disposed ? "pending" : "closed");
    assert.equal(closes, disposed ? 0 : 1);
    assert.equal(draft, disposed ? "new session's draft" : "");
    assert.equal(renders, previousRenders);
    assert.deepEqual(errors, []);
  });
}

test("committed settings and saved words are reported as successes with lock release warnings", { timeout: 5_000 }, async (t) => {
  const agentDir = await mkdtemp(join(tmpdir(), "tyop-release-panel-"));
  const settingsPath = join(agentDir, "tyop.json");
  const wordPath = join(agentDir, "pi-spell", "words", "en.txt");
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;

  // Make real rmdir fail only for these locks, after the corresponding write completes.
  const rmdir = fs.rmdir.bind(fs);
  const release = t.mock.method(fs, "rmdir", async (path: Parameters<typeof rmdir>[0], options?: Parameters<typeof rmdir>[1]) => {
    if (path === `${settingsPath}.lock` || path === `${wordPath}.lock`) await writeFile(join(path, "blocker"), "");
    await rmdir(path, options);
  });
  syncBuiltinESMExports();
  t.after(async () => {
    release.mock.restore();
    syncBuiltinESMExports();
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
    await rm(agentDir, { recursive: true, force: true });
  });

  initTheme("dark");
  type CommandHandler = Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];
  let command: CommandHandler | undefined;
  const closed = deferred<void>();
  const panelReady = deferred<Awaited<ReturnType<Factory>>>();
  const settingsSettled = deferred<void>();
  const notices: { message: string; level: string }[] = [];
  /* oxlint-disable typescript/no-unsafe-type-assertion, typescript/no-unsafe-class-instance-assignment -- Only model the Pi UI members exercised in this test. */
  const ui = {
    getEditorText: () => "",
    notify(message: string, level: string) { notices.push({ message, level }); },
    async custom(factory: Factory) {
      panelReady.resolve(await factory(
        { requestRender: () => {
          if (notices.some(({ level }) => level !== "info")) settingsSettled.resolve();
        } } as unknown as Parameters<Factory>[0],
        { fg: (_color: string, text: string) => text } as Parameters<Factory>[1],
        getKeybindings() as Parameters<Factory>[2], () => closed.resolve(),
      ));
      return closed.promise;
    },
  } as unknown as UI;
  await tyopExtension({
    on() {},
    registerCommand(_name: string, { handler }: { handler: CommandHandler }) { command = handler; },
    registerShortcut() {},
  } as unknown as ExtensionAPI);
  const context = { ui, mode: "tui", hasUI: true } as Parameters<CommandHandler>[1];
  /* oxlint-enable typescript/no-unsafe-type-assertion, typescript/no-unsafe-class-instance-assignment */
  assert.ok(command);
  const open = command("", context);
  const panel = await panelReady.promise;
  assert.ok(typeof panel.handleInput === "function");
  const row = (label: string) => panel.render(80).map(stripVTControlCharacters).find((line) => line.includes(label)) ?? "";
  assert.match(row("Global spell checking"), /\boff$/);
  assert.match(row("Dictionaries"), /US and British English/);
  // Another Pi changes the selection while this panel is open. The dictionary
  // row can only reflect that change if the panel applies the committed result.
  await writeFile(settingsPath, JSON.stringify({ enabled: false, dictionaries: ["en-US"] }));
  panel.handleInput("\u001B[B"); // Select global defaults, not the session switch.
  panel.handleInput(" ");
  await settingsSettled.promise;
  assert.match(row("Global spell checking"), /\bon$/);
  assert.match(row("Dictionaries"), /US English/);
  assert.deepEqual(await readSettingsFile(settingsPath), { enabled: true, dictionaries: ["en-US"], suggestionKey: "ctrl+.", suggestionPlace: "top-border" });
  panel.handleInput("\u001B");
  await open;

  await command("add tyop", context);
  assert.equal(await readFile(wordPath, "utf8"), "tyop\n");
  assert.deepEqual(notices.map(({ level }) => level), ["info", "warning", "info", "warning"]);
  assert.equal(notices[0]?.message, "Global defaults saved");
  assert.ok(notices[1]?.message.includes(`could not release lock ${settingsPath}.lock`));
  assert.equal(notices[2]?.message, "Added tyop to your personal word list");
  assert.ok(notices[3]?.message.includes(`could not release lock ${wordPath}.lock`));
});

test("an open settings panel reflects worker exit and editor takeover and retries safely", { timeout: 20_000 }, async (t) => {
  const agentDir = await mkdtemp(join(tmpdir(), "tyop-worker-panel-"));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  type EditorFactory = NonNullable<ReturnType<UI["getEditorComponent"]>>;
  type CommandHandler = Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];
  let command: CommandHandler | undefined;
  let shutdown: (() => Promise<void>) | undefined;
  t.after(async () => {
    try { await shutdown?.(); } finally {
      if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousDir;
      await rm(agentDir, { recursive: true, force: true });
    }
  });

  // Capture the real workers at the point they finish loading and become idle.
  const workers = new Set<Worker>();
  // oxlint-disable-next-line typescript/unbound-method -- The mock calls this with the original receiver.
  const unref = Worker.prototype.unref;
  t.mock.method(Worker.prototype, "unref", function (this: Worker) {
    workers.add(this);
    unref.call(this);
  });
  initTheme("dark");
  const closed = deferred<void>();
  const panelReady = deferred<Awaited<ReturnType<Factory>>>();
  let enabled = deferred<void>();
  const draftRefused = deferred<void>();
  let draft = "";
  let editorSwaps = 0;
  let redraws = 0;
  const notices: { message: string; level: string }[] = [];
  const component = {
    lastWidth: 80, scrollOffset: 0, renderedVisibleLineCount: 1,
    getLines: () => [draft], getPaddingX: () => 0,
    buildVisualLineMap: () => [{ logicalLine: 0, startCol: 0, length: draft.length }],
    render: () => ["top", draft, "bottom"],
  };
  /* oxlint-disable typescript/no-unsafe-type-assertion, typescript/no-unsafe-class-instance-assignment -- Headless Pi host implementing only the exercised members. */
  let editorFactory = (() => component) as unknown as EditorFactory;
  const replacement = { ...component };
  const replacementFactory = (() => replacement) as unknown as EditorFactory;
  const renderer = { requestRender: () => redraws++ } as unknown as Parameters<Factory>[0];
  const theme = { fg: (_color: string, text: string) => text } as Parameters<Factory>[1];
  const keys = getKeybindings() as Parameters<Factory>[2];
  const ui = {
    getEditorText: () => draft,
    getEditorComponent: () => editorFactory,
    setEditorComponent(next: EditorFactory) {
      editorSwaps++;
      editorFactory = next;
      next(renderer, {} as Parameters<EditorFactory>[1], keys);
    },
    notify(message: string, level: string) {
      notices.push({ message, level });
      if (message.startsWith("Spell underlines on")) enabled.resolve();
      if (message.startsWith("Enable spell underlines before composing a draft")) draftRefused.resolve();
    },
    async custom(factory: Factory, options: Parameters<UI["custom"]>[1]) {
      assert.equal(options?.overlay, true);
      panelReady.resolve(await factory(renderer, theme, keys, () => closed.resolve()));
      return closed.promise;
    },
  } as unknown as UI;
  await tyopExtension({
    on(event: string, handler: () => Promise<void>) { if (event === "session_shutdown") shutdown = handler; },
    registerShortcut() {},
    registerCommand(name: string, { handler }: { handler: CommandHandler }) {
      assert.equal(name, "tyop");
      command = handler;
    },
  } as unknown as ExtensionAPI);
  const context = { ui, mode: "tui", hasUI: true } as Parameters<CommandHandler>[1];
  /* oxlint-enable typescript/no-unsafe-type-assertion, typescript/no-unsafe-class-instance-assignment */
  assert.ok(command);
  await command("on", context);
  const [idle] = workers;
  assert.ok(idle);
  draft = "an unsent drafft";
  const open = command("", context);
  const activePanel = await panelReady.promise;
  assert.ok(typeof activePanel.handleInput === "function");
  const sessionRow = () => activePanel.render(80).map(stripVTControlCharacters).find((line) => line.includes("Session spell checking"));
  assert.match(sessionRow() ?? "", /\bon$/);

  const beforeExit = redraws;
  await idle.terminate();
  assert.ok(redraws > beforeExit);
  assert.match(sessionRow() ?? "", /\boff$/);
  const warnings = () => notices.filter(({ level }) => level === "warning").map(({ message }) => message);
  assert.deepEqual(warnings(), ["Tyop's spell checker stopped. Spell underlines are off; retry with /tyop on or in Tyop settings."]);
  assert.equal(workers.size, 1);

  enabled = deferred<void>();
  activePanel.handleInput(" ");
  await enabled.promise;
  await setImmediate();
  assert.match(sessionRow() ?? "", /\bon$/);
  assert.equal(workers.size, 2);
  assert.equal(editorSwaps, 1);
  assert.equal(draft, "an unsent drafft");

  ui.setEditorComponent(replacementFactory);
  assert.match(sessionRow() ?? "", /\boff$/, "a retained checker cannot underline the replacement editor");
  activePanel.handleInput(" ");
  await draftRefused.promise;
  await setImmediate();
  assert.match(sessionRow() ?? "", /\boff$/);
  assert.equal(ui.getEditorComponent(), replacementFactory);
  assert.equal(editorSwaps, 2, "retry refuses to recreate the current editor over a draft");
  assert.equal(draft, "an unsent drafft");

  const replacementRender = replacement.render;
  draft = "";
  enabled = deferred<void>();
  activePanel.handleInput(" ");
  await enabled.promise;
  await setImmediate();
  assert.match(sessionRow() ?? "", /\bon$/);
  assert.equal(editorSwaps, 3);
  assert.notEqual(replacement.render, replacementRender, "retry wraps the current factory");
  activePanel.handleInput("\u001B");
  await open;
  const beforeShutdown = warnings();
  await shutdown?.();
  assert.deepEqual(warnings(), beforeShutdown, "intentional shutdown is not a worker failure");
});

test("the dictionary list offers system dictionaries by name after the bundled packs; the key and list rows cycle their values", async () => {
  initTheme("dark");
  const closed = deferred<void>();
  let panel: Awaited<ReturnType<Factory>> | undefined;
  const changes: unknown[] = [];
  /* oxlint-disable typescript/no-unsafe-type-assertion, typescript/no-unsafe-class-instance-assignment -- Only model the Pi UI members the panel actually calls. */
  const ui = {
    getEditorText: () => "",
    notify: (message: string) => assert.fail(message),
    async custom(factory: Factory) {
      panel = await factory(
        { requestRender() {} } as unknown as Parameters<Factory>[0],
        { fg: (_color: string, text: string) => text } as Parameters<Factory>[1], getKeybindings() as Parameters<Factory>[2],
        () => closed.resolve(),
      );
      return closed.promise;
    },
  } as unknown as UI;
  /* oxlint-enable typescript/no-unsafe-type-assertion, typescript/no-unsafe-class-instance-assignment */
  let settings: TyopSettings = { enabled: false, dictionaries: ["en-US", "xx_GONE"], suggestionKey: "ctrl+.", suggestionPlace: "top-border" };
  const open = showSettingsPanel(ui, () => "off", settings, async () => {}, async (change) => {
    changes.push(change);
    if (change.kind === "dictionary") settings = { ...settings, dictionaries: [...settings.dictionaries, change.id] };
    if (change.kind === "suggestion-key") settings = { ...settings, suggestionKey: change.key };
    if (change.kind === "suggestion-place") settings = { ...settings, suggestionPlace: change.place };
    return { settings, status: "saved" };
  }, [{ id: "xx_GONE", note: "Not installed. Turn off to remove it." }, { id: "nb_NO_extra1", note: "~/dicts" }, { id: "de_DE", note: "/usr/share/hunspell" }], "ctrl+.");
  await Promise.resolve();
  const shown = panel;
  assert.ok(typeof shown?.handleInput === "function");
  const lines = () => shown.render(80).map(stripVTControlCharacters).map((line) => line.trimEnd());
  const rows = () => lines().map((line) => line.trim());
  assert.ok(rows().includes("Tyop settings"));
  for (const key of ["\u001B[B", "\u001B[B", "\r", "\u001B[B", "\u001B[B"]) shown.handleInput(key);
  assert.ok(rows().includes("Tyop settings › Dictionaries"));
  assert.deepEqual(rows().filter((line) => /\b(on|off)$/.test(line)).map((line) => line.replace(/^\S\s+/, "").replaceAll(/\s{2,}/g, " | ")), [
    "US English (en-US) | on", "British English (en-GB) | off", "German (Germany) (de_DE) | off",
    "Norwegian Bokmål (No… (nb_NO_extra1) | off", "xx_GONE | on",
  ]);
  const valueColumns = lines().filter((line) => /\b(on|off)$/.test(line)).map((line) => line.search(/\b(on|off)$/));
  assert.deepEqual(new Set(valueColumns).size, 1, "values share one column");
  assert.ok(rows().some((line) => line.includes("/usr/share/hunspell")));
  shown.handleInput(" ");
  await setImmediate();
  assert.deepEqual(changes, [{ kind: "dictionary", id: "de_DE", enabled: true }]);
  assert.ok(rows().some((line) => /German \(Germany\) \(de_DE\)\s+on$/.test(line)));
  shown.handleInput("\u001B");
  assert.ok(rows().includes("Tyop settings"));

  const keyRow = () => rows().find((line) => line.includes("Suggestion key")) ?? "";
  assert.match(keyRow(), /ctrl\+\.$/);
  shown.handleInput("\u001B[B");
  assert.ok(rows().some((line) => line.endsWith("Kitty keyboard protocol.")), "the key in use needs no reload");
  shown.handleInput(" ");
  await setImmediate();
  assert.deepEqual(changes.at(-1), { kind: "suggestion-key", key: "alt+." });
  assert.match(keyRow(), /alt\+\.$/);
  assert.ok(rows().some((line) => line.endsWith("Run /reload to apply.")));
  for (const key of ["ctrl+q", "off", "ctrl+."]) {
    shown.handleInput(" ");
    // eslint-disable-next-line no-await-in-loop -- Each press is saved before the next.
    await setImmediate();
    assert.deepEqual(changes.at(-1), { kind: "suggestion-key", key });
  }

  const placeRow = () => rows().find((line) => line.includes("Suggestion list")) ?? "";
  assert.match(placeRow(), /top-border$/);
  shown.handleInput("\u001B[B");
  assert.ok(rows().some((line) => line.endsWith("In the editor's top border. Adds no row.")));
  for (const place of ["bottom-border", "row-above", "row-below", "top-border"]) {
    shown.handleInput(" ");
    // eslint-disable-next-line no-await-in-loop -- Each press is saved before the next.
    await setImmediate();
    assert.deepEqual(changes.at(-1), { kind: "suggestion-place", place });
    assert.match(placeRow(), new RegExp(`${place}$`));
  }
  shown.handleInput("\u001B");
  await open;
});
