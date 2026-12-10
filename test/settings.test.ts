import assert from "node:assert/strict";
import { test } from "node:test";
import { dictionaryLabel, parseTyopSettings } from "../src/settings.ts";

const defaults = { enabled: false, dictionaries: ["en-US", "en-GB"] };

test("Tyop is opt-in; missing dictionary selection means both bundled dialects", () => {
  assert.deepEqual(parseTyopSettings(undefined), { settings: defaults });
  assert.deepEqual(parseTyopSettings({ enabled: true }), { settings: { ...defaults, enabled: true } });
  assert.deepEqual(parseTyopSettings({ dictionaries: ["en-GB"] }), { settings: { enabled: false, dictionaries: ["en-GB"] } });
});

test("copies a valid ordered dictionary selection and ignores unrelated keys", () => {
  const raw = { enabled: true, dictionaries: ["en-GB", "en-US"], extra: 123 };
  const { settings, warning } = parseTyopSettings(raw);
  raw.dictionaries.reverse();
  assert.deepEqual(settings, { enabled: true, dictionaries: ["en-GB", "en-US"] });
  assert.equal(warning, undefined);
  assert.equal(dictionaryLabel(settings.dictionaries), "US and British English");
  assert.equal(dictionaryLabel(["en-US"]), "US English");
  assert.equal(dictionaryLabel(["en-GB"]), "British English");
});

test("invalid settings stay off, with both packs available for a manual enable", () => {
  for (const invalid of [null, [], true, { enabled: "true" }, { enabled: true, dictionaries: [] },
    { enabled: true, dictionaries: "en-US" }, { enabled: true, dictionaries: ["en-US", "en-US"] },
    { enabled: true, dictionaries: ["en-GB", "en-UK"] }, { enabled: true, dictionaries: ["toString"] }]) {
    const result = parseTyopSettings(invalid);
    assert.deepEqual(result.settings, defaults);
    assert.ok(result.warning);
  }
});

test("rejects sparse selections", () => {
  const sparse: string[] = [];
  sparse[1] = "en-US";
  assert.ok(parseTyopSettings({ dictionaries: sparse }).warning);
});
