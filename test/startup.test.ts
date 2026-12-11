import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { ExtensionAPI, ExtensionContext, ResourcesDiscoverEvent, SessionShutdownEvent } from "@earendil-works/pi-coding-agent";
import { registerTyop } from "../src/extension.ts";
import type { AsyncDictionary } from "../src/spell-worker-client.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function fixture(t: TestContext, initialDraft = "") {
  let draft = initialDraft;
  const agentDir = await mkdtemp(join(tmpdir(), "tyop-startup-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  await writeFile(join(agentDir, "tyop.json"), JSON.stringify({ enabled: true, dictionaries: ["en-US", "en-GB"] }));

  type UI = ExtensionContext["ui"];
  type EditorFactory = NonNullable<ReturnType<UI["getEditorComponent"]>>;
  type Command = Parameters<ExtensionAPI["registerCommand"]>[1]["handler"];
  let discovery: ((event: ResourcesDiscoverEvent, ctx: ExtensionContext) => Promise<void>) | undefined;
  let shutdown: ((event: SessionShutdownEvent) => Promise<void>) | undefined;
  let command: Command | undefined;
  let swaps = 0;
  let publications = 0;
  let onDraftRead: (() => void) | undefined;
  const loadSignals: AbortSignal[] = [];
  const loadStarted = deferred<void>();
  const loads = [0, 1].map(() => ({ worker: deferred<AsyncDictionary>(), disposed: deferred<void>() }));
  const [first, replacement] = loads;
  assert.ok(first && replacement);
  const redrawn = deferred<number>();
  const notified = deferred<void>();
  const notices: string[] = [];
  const originalRender = () => ["top", draft, "bottom"];
  const component = {
    lastWidth: 80, scrollOffset: 0, renderedVisibleLineCount: 1,
    getLines: () => [draft], getPaddingX: () => 0, buildVisualLineMap: () => [], render: originalRender,
  };
  /* oxlint-disable typescript/no-unsafe-type-assertion, typescript/no-unsafe-class-instance-assignment -- Model only the Pi UI members Tyop calls. */
  const upstreamFactory = (() => component) as unknown as EditorFactory;
  const displacedComponent = { ...component };
  const displacedFactory = (() => displacedComponent) as unknown as EditorFactory;
  let editorFactory = upstreamFactory;
  const ui = {
    getEditorText: () => { onDraftRead?.(); return draft; },
    getEditorComponent: () => editorFactory,
    setEditorComponent(next: EditorFactory) {
      swaps++;
      editorFactory = next; // Pi publishes the outer factory before calling it.
      next({ requestRender: () => redrawn.resolve(publications) } as unknown as Parameters<EditorFactory>[0],
        {} as Parameters<EditorFactory>[1], {} as Parameters<EditorFactory>[2]);
    },
    notify(message: string) { notices.push(message); notified.resolve(); },
  } as unknown as UI;
  const pi = {
    on(event: string, handler: unknown) {
      if (event === "resources_discover") discovery = handler as typeof discovery;
      if (event === "session_shutdown") shutdown = handler as typeof shutdown;
    },
    registerCommand(_name: string, entry: { handler: Command }) { command = entry.handler; },
    registerShortcut() {},
  } as unknown as ExtensionAPI;
  const context = { ui, mode: "tui", hasUI: true } as Parameters<Command>[1];
  /* oxlint-enable typescript/no-unsafe-type-assertion, typescript/no-unsafe-class-instance-assignment */
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  try {
    await registerTyop(pi, (_ids, signal) => {
      const pending = loads[loadSignals.length];
      loadSignals.push(signal);
      assert.ok(pending, "unexpected extra load");
      loadStarted.resolve();
      // Intentionally ignore abort: the session must also reject and dispose of a late candidate.
      return pending.worker.promise;
    });
  } finally {
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
  }
  const close = (reason: SessionShutdownEvent["reason"]) => shutdown?.({ type: "session_shutdown", reason });
  t.after(() => close("quit"));

  async function discover() {
    assert.ok(discovery);
    await discovery({ type: "resources_discover", reason: "startup", cwd: agentDir }, context);
  }
  return {
    discover, close, redrawn: redrawn.promise, disposed: first.disposed.promise, notified: notified.promise, notices,
    async startLoading() {
      const discoveryDone = discover();
      await loadStarted.promise;
      // The mocked worker cannot resolve yet. Allow only the discovery continuation to drain.
      assert.equal(await Promise.race([discoveryDone.then(() => "returned"), setImmediate("blocked")]), "returned");
      assert.equal(swaps, 1, "wrap the editor installed by session_start before returning");
    },
    ready(which: "first" | "replacement" = "first", skipped: AsyncDictionary["skipped"] = []) {
      const pending = which === "first" ? first : replacement;
      pending.worker.resolve({
        ids: ["en-US", "en-GB"], skipped, scan: async () => ({ ranges: [], dictionaryChecks: 0 }), suggest: async () => undefined,
        failed: false, onFailure() { publications++; }, dispose: () => pending.disposed.resolve(),
      });
    },
    fail() { first.worker.reject(new Error("fixture load failure")); },
    async run(args: string) { assert.ok(command); await command(args, context); },
    onDraftRead(callback: () => void) { onDraftRead = callback; },
    displaceFactory() { editorFactory = displacedFactory; return displacedFactory; },
    publishOuterFactory() {
      const inner = editorFactory;
      const outer: EditorFactory = (...args) => inner(...args);
      ui.setEditorComponent(outer);
      return outer;
    },
    get editorFactory() { return editorFactory; },
    set draft(text: string) { draft = text; },
    get draft() { return draft; },
    get swaps() { return swaps; },
    get publications() { return publications; },
    get loadSignal() { return loadSignals.at(-1); },
    get loadCount() { return loadSignals.length; },
    get patched() { return component.render !== originalRender; },
    get displacedPatched() { return displacedComponent.render !== originalRender; },
  };
}

const options = { timeout: 5000 };

test("discovery returns before the worker; readiness only redraws the editor the user began typing into", options, async (t) => {
  const app = await fixture(t);
  await app.startLoading();
  assert.ok(app.patched);
  assert.equal(app.publications, 0);
  assert.deepEqual(app.notices, []);
  app.draft = "a new drafft";
  app.ready();
  await app.redrawn;
  assert.equal(app.publications, 1);
  assert.equal(app.swaps, 1);
  assert.equal(app.draft, "a new drafft");
  assert.deepEqual(app.notices, []);
});

test("startup readiness preserves a cooperative outer factory published while the worker is pending", options, async (t) => {
  const app = await fixture(t);
  await app.startLoading();
  app.draft = "a new drafft";
  const outer = app.publishOuterFactory();
  assert.equal(app.editorFactory, outer);
  assert.ok(app.patched, "the outer factory delegates to Tyop's wrapper");
  await app.run("on");
  assert.equal(app.loadCount, 1, "a cooperative wrapper still owns the live attachment");
  assert.equal(app.loadSignal?.aborted, false);
  assert.equal(app.publications, 0);
  app.ready();
  assert.equal(await app.redrawn, 1, "activation redraws after publishing the checker");
  assert.deepEqual(app.notices, ["Spell dictionaries are still loading."]);
  assert.equal(app.publications, 1);
  assert.equal(app.editorFactory, outer);
  assert.equal(app.swaps, 2, "readiness must not recreate the editor");
  assert.equal(app.draft, "a new drafft");
});

test("explicit on reports that the pending startup load is still running", options, async (t) => {
  const app = await fixture(t);
  await app.startLoading();
  const signal = app.loadSignal;
  await app.run("on");
  assert.deepEqual(app.notices, ["Spell dictionaries are still loading."]);
  assert.equal(app.loadSignal, signal);
  assert.equal(app.swaps, 1);
  assert.equal(app.publications, 0);
  app.ready();
  await app.redrawn;
  assert.equal(app.publications, 1);
});

test("a superseded on command does not announce a newer initial load", options, async (t) => {
  const app = await fixture(t);
  const stale = app.run("on");
  assert.equal(app.loadSignal?.aborted, false);
  await app.run("off");
  assert.equal(app.loadSignal?.aborted, true);
  const current = app.run("on");
  assert.equal(app.loadSignal?.aborted, false);

  app.ready();
  await stale;
  await app.disposed;
  assert.deepEqual(app.notices, ["Spell underlines off"]);
  assert.equal(app.publications, 0);

  app.ready("replacement");
  await current;
  assert.equal(app.publications, 1);
});

test("a newer editor factory is not replaced on readiness, even with an empty draft", options, async (t) => {
  const app = await fixture(t);
  await app.startLoading();
  app.displaceFactory();
  app.ready();
  await app.disposed;
  await app.notified;
  assert.equal(app.publications, 0);
  assert.equal(app.swaps, 1);
  assert.deepEqual(app.notices, ["Pi's editor was replaced. Retry /tyop on before composing a draft."]);
});

test("explicit on retries the pending load on a replacement editor with an empty draft", options, async (t) => {
  const app = await fixture(t);
  await app.startLoading();
  const originalSignal = app.loadSignal;
  const displaced = app.displaceFactory();
  const retry = app.run("on");
  assert.equal(app.loadCount, 2);
  assert.equal(originalSignal?.aborted, true);
  assert.equal(app.loadSignal?.aborted, false);
  assert.equal(app.swaps, 2);
  assert.notEqual(app.editorFactory, displaced);
  assert.equal(app.patched, false, "retire the old editor patch");
  assert.equal(app.displacedPatched, true, "the new wrapper delegates to the replacement factory");

  app.ready();
  await app.disposed;
  await setImmediate();
  assert.equal(app.publications, 0);
  assert.deepEqual(app.notices, []);

  app.ready("replacement");
  await retry;
  assert.equal(await app.redrawn, 1);
  assert.equal(app.publications, 1);
  assert.equal(app.swaps, 2);
  assert.match(app.notices[0] ?? "", /^Spell underlines on/);
  assert.equal(app.notices.length, 1);
});

for (const stop of ["shutdown", "off"] as const) {
  test(`${stop} during a retry's draft check prevents a stale editor swap`, options, async (t) => {
    const app = await fixture(t);
    await app.startLoading();
    const displaced = app.displaceFactory();
    let stopping: Promise<void> | undefined;
    app.onDraftRead(() => { stopping = stop === "shutdown" ? app.close("quit") : app.run("off"); });
    await app.run("on");
    assert.ok(stopping, "the retry reached the host's draft check");
    await stopping;
    assert.equal(app.loadSignal?.aborted, true);
    assert.equal(app.loadCount, 1);
    assert.equal(app.swaps, 1);
    assert.equal(app.editorFactory, displaced);
    assert.equal(app.displacedPatched, false);

    app.ready();
    await app.disposed;
    assert.equal(app.publications, 0);
    assert.deepEqual(app.notices, stop === "shutdown" ? [] : ["Spell underlines off"]);
  });
}

test("explicit on never recreates a displaced editor with a nonempty draft", options, async (t) => {
  const app = await fixture(t);
  await app.startLoading();
  const originalSignal = app.loadSignal;
  const current = app.displaceFactory();
  app.draft = "a new drafft";
  await app.run("on");
  assert.equal(app.loadCount, 1);
  assert.equal(originalSignal?.aborted, true);
  assert.equal(app.swaps, 1);
  assert.equal(app.editorFactory, current);
  assert.equal(app.displacedPatched, false);
  assert.equal(app.draft, "a new drafft");
  assert.match(app.notices[0] ?? "", /before composing a draft/);

  app.ready();
  await app.disposed;
  await setImmediate();
  assert.equal(app.publications, 0);
  assert.equal(app.notices.length, 1);
});

test("discovery refuses to replace an editor with a restored draft", options, async (t) => {
  const app = await fixture(t, "a restored drafft");
  await app.discover();
  await app.notified;
  assert.match(app.notices[0] ?? "", /before composing a draft/);
  assert.equal(app.swaps, 0);
  assert.equal(app.draft, "a restored drafft");
  assert.equal(app.loadSignal, undefined);
});

test("a background load failure reports the dictionary error without publishing a checker", options, async (t) => {
  const app = await fixture(t);
  await app.startLoading();
  app.fail();
  await app.notified;
  assert.equal(app.publications, 0);
  assert.match(app.notices[0] ?? "", /Could not load the bundled spell dictionary/);
});

test("a skipped dictionary is reported once per session and left out of the on notice", options, async (t) => {
  const app = await fixture(t);
  const skipped = [{ id: "en-GB", reason: "Not installed" }];
  await app.startLoading();
  app.ready("first", skipped);
  await app.notified;
  await app.run("off");
  const on = app.run("on");
  app.ready("replacement", skipped);
  await on;
  assert.deepEqual(app.notices, [
    "Could not load en-GB (Not installed). Other dictionaries are still checked.",
    "Spell underlines off",
    "Spell underlines on (US English)",
  ]);
});

for (const stop of ["off", "new", "reload", "quit"] as const) {
  test(`${stop} cancels discovery's pending worker and discards a late candidate`, options, async (t) => {
    const app = await fixture(t);
    await app.startLoading();
    assert.equal(app.loadSignal?.aborted, false);
    if (stop === "off") await app.run("off");
    else {
      await app.close(stop);
      assert.equal(app.patched, false);
      app.displaceFactory();
    }
    assert.equal(app.loadSignal?.aborted, true);
    app.ready();
    await app.disposed;
    await setImmediate();
    assert.equal(app.publications, 0);
    assert.equal(app.swaps, 1);
    assert.deepEqual(app.notices, stop === "off" ? ["Spell underlines off"] : []);
  });
}

test("the suggestion key comes from tyop.json when the extension loads", async (t) => {
  const agentDir = await mkdtemp(join(tmpdir(), "tyop-key-"));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => {
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousDir;
  });
  async function registered(file: string | undefined) {
    const keys: string[] = [];
    if (file === undefined) await rm(join(agentDir, "tyop.json"), { force: true });
    else await writeFile(join(agentDir, "tyop.json"), file);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Only the registration calls matter here.
    await registerTyop({ on() {}, registerCommand() {}, registerShortcut(key: string) { keys.push(key); } } as unknown as ExtensionAPI,
      () => assert.fail("no dictionary load is expected"));
    return keys;
  }
  assert.deepEqual(await registered(undefined), ["ctrl+."]);
  assert.deepEqual(await registered('{"suggestionKey":"alt+c"}'), ["alt+c"]);
  assert.deepEqual(await registered('{"suggestionKey":"off"}'), []);
  assert.deepEqual(await registered("not json"), ["ctrl+."], "an unreadable file falls back to the default key");
});
