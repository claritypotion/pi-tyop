import assert from "node:assert/strict";
import { test } from "node:test";
import { dictionaryLabel, parseTyopSettings } from "../src/settings.ts";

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

test("rejects invalid settings", () => {
  for (const invalid of [null, [], true, { enabled: "true" }, { enabled: true, dictionaries: [] },
    { enabled: true, dictionaries: "en-US" }, { enabled: true, dictionaries: ["en-US", "en-US"] },
    { enabled: true, dictionaries: ["en-GB", "en-UK"] }, { enabled: true, dictionaries: ["toString"] }]) {
    assert.throws(() => parseTyopSettings(invalid), /^Error: tyop/);
  }
});

test("rejects sparse selections", () => {
  const sparse: string[] = [];
  sparse[1] = "en-US";
  assert.throws(() => parseTyopSettings({ dictionaries: sparse }), /tyop\.dictionaries/);
});
