import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { Worker } from "node:worker_threads";
import { initTheme, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings } from "@earendil-works/pi-tui";
import tyopExtension from "../src/extension.ts";
import { showSettingsPanel } from "../src/settings-panel.ts";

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
    }, async () => undefined);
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

test("an open settings panel reflects idle worker exit and can retry over a draft", { timeout: 20_000 }, async (t) => {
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
    },
    async custom(factory: Factory, options: Parameters<UI["custom"]>[1]) {
      assert.equal(options?.overlay, true);
      panelReady.resolve(await factory(renderer, theme, keys, () => closed.resolve()));
      return closed.promise;
    },
  } as unknown as UI;
  tyopExtension({
    on(event: string, handler: () => Promise<void>) { if (event === "session_shutdown") shutdown = handler; },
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
  activePanel.handleInput("\u001B");
  await open;
  await shutdown?.();
  assert.equal(warnings().length, 1, "intentional shutdown is not a second failure");
});
