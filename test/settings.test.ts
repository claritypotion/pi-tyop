import assert from "node:assert/strict";
import { test } from "node:test";
import { BUILTIN_DICTIONARY_IDS } from "../src/dictionary.ts";
import { applySettingsChange, dictionaryLabel, parseTyopSettings, type TyopSettings, type TyopSettingsChange } from "../src/settings.ts";

const defaults = { enabled: false, dictionaries: ["en-US", "en-GB"] };

test("Tyop is opt-in; missing dictionary selection means both bundled dialects", () => {
  assert.deepEqual(parseTyopSettings(undefined), defaults);
  assert.deepEqual(parseTyopSettings({ enabled: true }), { ...defaults, enabled: true });
  assert.deepEqual(parseTyopSettings({ dictionaries: ["en-GB"] }), { enabled: false, dictionaries: ["en-GB"] });
});

test("copies a valid ordered dictionary selection and ignores unrelated keys", () => {
  const raw = { enabled: true, dictionaries: ["en-GB", "en-US"], extra: 123 };
  const settings = parseTyopSettings(raw);
  raw.dictionaries.reverse();
  assert.deepEqual(settings, { enabled: true, dictionaries: ["en-GB", "en-US"] });
  assert.equal(dictionaryLabel(settings.dictionaries), "US and British English");
  assert.equal(dictionaryLabel(["en-US"]), "US English");
  assert.equal(dictionaryLabel(["en-GB"]), "British English");
});

test("accepts system dictionary names, labels them by language and saves them after the bundled packs", () => {
  const dictionaries = ["en-US", "de_DE", "sr_RS@latin"];
  assert.deepEqual(parseTyopSettings({ dictionaries }), { enabled: false, dictionaries });
  assert.equal(dictionaryLabel(dictionaries), "3 dictionaries");
  assert.equal(dictionaryLabel(["en-GB", "sr_RS@latin"]), "British English, sr_RS@latin");
  assert.equal(dictionaryLabel(["en-US", "en-GB", "de_DE_frami"]), "US and British English, German (Germany)");
  assert.equal(dictionaryLabel(["en-US", "en-GB", "de_DE", "pl_PL"]), "4 dictionaries");
  const saved = applySettingsChange({ enabled: false, dictionaries: ["en-GB", "pl_PL"] }, { kind: "dictionary", id: "de_DE", enabled: true });
  assert.deepEqual(saved.settings.dictionaries, ["en-GB", "de_DE", "pl_PL"]);
});

test("rejects invalid settings", () => {
  for (const invalid of [null, [], true, { enabled: "true" }, { enabled: true, dictionaries: [] },
    { enabled: true, dictionaries: "en-US" }, { enabled: true, dictionaries: ["en-US", "en-US"] },
    { enabled: true, dictionaries: ["en-GB", "../de_DE"] }, { enabled: true, dictionaries: ["de DE"] },
    { enabled: true, dictionaries: [".hidden"] }, { enabled: true, dictionaries: ["en-US", 7] }]) {
    assert.throws(() => parseTyopSettings(invalid), /^Error: tyop/);
  }
});

test("rejects sparse selections", () => {
  const sparse: string[] = [];
  sparse[1] = "en-US";
  assert.throws(() => parseTyopSettings({ dictionaries: sparse }), /tyop\.dictionaries/);
});

test("every reachable settings change saves settings that load again", () => {
  const changes: TyopSettingsChange[] = [];
  for (const enabled of [true, false]) {
    changes.push({ kind: "enabled", enabled });
    for (const id of BUILTIN_DICTIONARY_IDS) changes.push({ kind: "dictionary", id, enabled });
  }
  const seen = new Set<string>();
  const queue: TyopSettings[] = [parseTyopSettings(undefined)];
  for (const settings of queue) {
    const saved = JSON.stringify(settings);
    if (seen.has(saved)) continue;
    seen.add(saved);
    assert.deepEqual(parseTyopSettings(JSON.parse(saved)), settings);
    for (const change of changes) queue.push(applySettingsChange(settings, change).settings);
  }
  assert.equal(seen.size, 2 * (2 ** BUILTIN_DICTIONARY_IDS.length - 1));
});
