import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PersonalWords } from "../src/personal-words.ts";
import { createPiEditorHost } from "../src/pi-editor-host.ts";
import { SpellSession } from "../src/spell-session.ts";
import { connectSpellWorker, loadSpellWorker, type WorkerReply, type WorkerRequest } from "../src/spell-worker-client.ts";
import { cacheVerdicts } from "../src/verdict-cache.ts";

const noWords = { words: [] };

class ManualWorker extends EventEmitter {
  sent: WorkerRequest[] = [];
  terminations = 0;
  referenced = true;

  postMessage(request: WorkerRequest) { this.sent.push(request); }
  ref() { this.referenced = true; }
  unref() { this.referenced = false; }
  async terminate() { this.terminations++; return 0; }
  reply(reply: WorkerReply) { this.emit("message", reply); }
}

test("unanswered load RPC rejects and terminates its worker at the deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const worker = new ManualWorker();
  const failed = assert.rejects(connectSpellWorker(worker, ["en-US"]), /dictionary load timed out/);
  assert.deepEqual(worker.sent, [{ type: "load", ids: ["en-US"] }]);
  t.mock.timers.tick(14_999);
  assert.equal(worker.terminations, 0);
  t.mock.timers.tick(1);
  await failed;
  worker.reply({ type: "ready" }); // Late messages can't revive a retired worker.
  assert.equal(worker.terminations, 1);
});

test("scan RPC deadlines stop hung workers but are cleared for successful replies and disposal", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const worker = new ManualWorker();
  const loading = connectSpellWorker(worker, ["en-US"]);
  worker.reply({ type: "ready" });
  const dictionary = await loading;
  let failures = 0;
  dictionary.onFailure?.(() => failures++);
  assert.equal(worker.referenced, false);
  const scanning = dictionary.scan("hello", noWords);
  assert.equal(worker.referenced, true);
  const result = { ranges: [], dictionaryChecks: 1 };
  worker.reply({ type: "scanned", result });
  assert.deepEqual(await scanning, result);
  assert.equal(worker.referenced, false);
  t.mock.timers.tick(60_000);
  assert.equal(failures, 0, "an idle worker must not retain an RPC deadline");

  const failed = assert.rejects(dictionary.scan("chekc", noWords), /scan timed out/);
  t.mock.timers.tick(2999);
  assert.equal(worker.terminations, 0);
  t.mock.timers.tick(1);
  await failed;
  assert.equal(dictionary.failed, true);
  assert.equal(failures, 1);
  assert.equal(worker.terminations, 1);
  worker.emit("exit", 1);
  dictionary.dispose();
  assert.equal(failures, 1);
  assert.equal(worker.terminations, 1);

  const otherWorker = new ManualWorker();
  const otherLoading = connectSpellWorker(otherWorker, ["en-US"]);
  otherWorker.reply({ type: "ready" });
  const disposed = await otherLoading;
  disposed.onFailure?.(() => failures++);
  const cancelled = assert.rejects(disposed.scan("hello", noWords), /cancelled/);
  disposed.dispose();
  await cancelled;
  t.mock.timers.tick(60_000);
  assert.equal(disposed.failed, false);
  assert.equal(otherWorker.terminations, 1);
  assert.equal(failures, 1, "intentional disposal is not a failure");
});

test("idle worker exit requests a repaint that clears visible marks; explicit on retries", async () => {
  const workers: ManualWorker[] = [];
  const personal = new PersonalWords({ read: async () => new Set(), edit: () => assert.fail("Unexpected disk edit") });
  const session = new SpellSession(personal, (ids, signal) => {
    const worker = new ManualWorker();
    workers.push(worker);
    return connectSpellWorker(worker, ids, signal);
  }, () => host.reset());
  const host = createPiEditorHost(session);
  const rows = ["top", "chekc", "bottom"];
  const component = {
    lastWidth: 20, scrollOffset: 0, renderedVisibleLineCount: 1,
    getPaddingX: () => 0,
    getLines: () => ["chekc"],
    buildVisualLineMap: () => [{ logicalLine: 0, startCol: 0, length: 5 }],
    render: (_width: number) => rows,
  };
  type UI = ExtensionContext["ui"];
  type EditorFactory = NonNullable<ReturnType<UI["getEditorComponent"]>>;
  let redraws = 0;
  /* oxlint-disable typescript/no-unsafe-type-assertion, typescript/no-unsafe-class-instance-assignment -- Headless fixtures for Pi's nominal classes. */
  let factory = (() => component) as unknown as EditorFactory;
  const ui = {
    getEditorText: () => "",
    getEditorComponent: () => factory,
    setEditorComponent(next: EditorFactory) {
      factory = next;
      next({ requestRender: () => redraws++ } as unknown as Parameters<EditorFactory>[0],
        {} as Parameters<EditorFactory>[1], {} as Parameters<EditorFactory>[2]);
    },
    notify: (message: string) => assert.fail(message),
  } as unknown as UI;
  /* oxlint-enable typescript/no-unsafe-type-assertion, typescript/no-unsafe-class-instance-assignment */
  const attach = () => host.attach(ui);
  const first = session.activate({ action: "on", checkEditor: attach, ids: ["en-US"] });
  const original = workers[0];
  assert.ok(original);
  original.reply({ type: "ready" });
  assert.equal((await first).status, "on");
  assert.equal(component.render(20), rows);
  const result = { ranges: [{ start: 0, end: 5 }], dictionaryChecks: 1 };
  original.reply({ type: "scanned", result });
  await setImmediate();
  const marked = "\x1b[4:3m";
  assert.ok(component.render(20)[1]?.includes(marked));
  assert.equal(original.referenced, false);
  const beforeExit = redraws;
  original.emit("exit", 1);
  assert.equal(redraws, beforeExit + 1, "idle failure invalidates the frame without editor input");
  assert.equal(component.render(20), rows);
  assert.equal(session.checker, undefined);
  assert.equal(workers.length, 1, "no implicit respawn or scan loop");

  const retry = session.activate({ action: "on", checkEditor: attach, ids: ["en-US"] });
  const replacement = workers[1];
  assert.ok(replacement);
  replacement.reply({ type: "ready" });
  assert.equal((await retry).status, "on");
  assert.equal(component.render(20), rows);
  replacement.reply({ type: "scanned", result });
  await setImmediate();
  assert.ok(component.render(20)[1]?.includes(marked));
  host.close();
  await session.close();
});

test("verdict cache is bounded, case sensitive, apostrophe normalized and caches misses", () => {
  const checked: string[] = [];
  const correct = cacheVerdicts((word) => { checked.push(word); return word === "Can't"; }, 2);
  assert.equal(correct("Can’t"), true);
  assert.equal(correct("can't"), false);
  assert.equal(correct("Can't"), true); // promote the older entry
  assert.equal(correct("cant"), false);
  assert.equal(correct("Can’t"), true);
  assert.equal(correct("can't"), false); // evicted lowercase entry
  assert.equal(correct("can’t"), false);
  assert.deepEqual(checked, ["Can't", "can't", "cant", "can't"]);
  const huge = "a".repeat(129);
  correct(huge);
  correct(huge);
  assert.deepEqual(checked.slice(-2), [huge, huge]);
});

test("real WASM worker reuses both verdicts across scans without leaking personal membership or dictionary scope", async (t) => {
  const us = await loadSpellWorker(["en-US"]);
  t.after(() => us.dispose());
  const first = await us.scan("Don’t colour chekc hello", noWords);
  assert.deepEqual(first, { ranges: [{ start: 6, end: 12 }, { start: 13, end: 18 }], dictionaryChecks: 4 });
  assert.deepEqual(await us.scan("Don't colour chekc hello ", noWords), { ranges: first.ranges, dictionaryChecks: 0 });
  const allowed = { words: ["chekc", "colour"] };
  assert.deepEqual(await us.scan("Don't Colour Chekc hello ", allowed), { ranges: [], dictionaryChecks: 0 });
  assert.deepEqual(await us.scan("Don't Colour Chekc hello?", allowed), { ranges: [], dictionaryChecks: 0 });
  assert.deepEqual(await us.scan("Don't colour chekc hello ", noWords), { ranges: first.ranges, dictionaryChecks: 0 });
  const gb = await loadSpellWorker(["en-GB"]);
  t.after(() => gb.dispose());
  assert.deepEqual(await gb.scan("colour", noWords), { ranges: [], dictionaryChecks: 1 });
});

test("abort retires a loading worker and dispose rejects outstanding scans", async () => {
  const abort = new AbortController();
  const loading = loadSpellWorker(["en-US"], abort.signal);
  abort.abort();
  await assert.rejects(loading, /cancelled/);
  await assert.rejects(loadSpellWorker(["en-US"], abort.signal), { name: "AbortError" });

  const worker = await loadSpellWorker(["en-US"]);
  const running = worker.scan("chekc", noWords);
  await assert.rejects(worker.scan("unwanted second scan", noWords), /not available/);
  worker.dispose();
  await assert.rejects(running, /cancelled/);
  await assert.rejects(worker.scan("late scan", noWords), /not available/);
  worker.dispose();
});

test("worker load failures settle without an orphaned worker", async () => {
  await assert.rejects(loadSpellWorker(["en-US", "en-US"]), /dictionary load failed/);
});
