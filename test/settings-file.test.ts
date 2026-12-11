import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { readSettingsFile, updateSettingsFile } from "../src/settings-file.ts";
import { DEFAULT_TYOP_SETTINGS } from "../src/settings.ts";

const enable = { kind: "enabled", enabled: true } as const;
const disableGb = { kind: "dictionary", id: "en-GB", enabled: false } as const;
const exec = promisify(execFile);

async function fixture(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "tyop-settings-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("absent storage uses defaults; writes contain only Tyop settings", async (t) => {
  const root = await fixture(t);
  const path = join(root, "nested", "settings.json");
  assert.deepEqual(await readSettingsFile(path), DEFAULT_TYOP_SETTINGS);
  assert.deepEqual(await readdir(root), []);

  assert.deepEqual(await updateSettingsFile(path, disableGb), {
    settings: { ...DEFAULT_TYOP_SETTINGS, dictionaries: ["en-US"] }, status: "saved",
  });
  const expected = { ...DEFAULT_TYOP_SETTINGS, enabled: true, dictionaries: ["en-US"] };
  assert.deepEqual(await updateSettingsFile(path, enable), { settings: expected, status: "saved" });
  assert.deepEqual(await updateSettingsFile(path, enable), { settings: expected, status: "unchanged" });
  assert.deepEqual(await readSettingsFile(path), expected);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), expected);
  assert.equal((await lstat(path)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(dirname(path)), ["settings.json"]);
});

test("reads settings with a UTF-8 BOM and writes JSON without it", async (t) => {
  const path = join(await fixture(t), "settings.json");
  const initial = { ...DEFAULT_TYOP_SETTINGS, dictionaries: ["en-US"] };
  const original = `\uFEFF${JSON.stringify(initial)}\n`;
  await writeFile(path, original);

  assert.deepEqual(await readSettingsFile(path), initial);
  assert.equal((await updateSettingsFile(path, disableGb)).status, "unchanged");
  assert.equal(await readFile(path, "utf8"), original);

  const expected = { ...initial, enabled: true };
  assert.deepEqual(await updateSettingsFile(path, enable), { settings: expected, status: "saved" });
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), expected);
});

test("independent processes update different preferences without losing either edit", async (t) => {
  const root = await fixture(t);
  const path = join(root, "tyop.json");
  const moduleUrl = new URL("../src/settings-file.ts", import.meta.url).href;
  const script = `
    import { updateSettingsFile } from ${JSON.stringify(moduleUrl)};
    await updateSettingsFile(process.argv[1], JSON.parse(process.argv[2]));
  `;
  await Promise.all([enable, disableGb].map((change) =>
    exec(process.execPath, ["--input-type=module", "--eval", script, path, JSON.stringify(change)])));
  assert.deepEqual(await readSettingsFile(path), { ...DEFAULT_TYOP_SETTINGS, enabled: true, dictionaries: ["en-US"] });
  assert.deepEqual(await readdir(root), ["tyop.json"]);
});

test("concurrent dictionary toggles cannot remove the last pack", async (t) => {
  const path = join(await fixture(t), "tyop.json");
  const results = await Promise.all([
    updateSettingsFile(path, { kind: "dictionary", id: "en-US", enabled: false }),
    updateSettingsFile(path, disableGb),
  ]);
  const rejected = results.find(({ status }) => status === "last-dictionary");
  const saved = results.find(({ status }) => status === "saved");
  assert.ok(saved && rejected);
  assert.equal(saved.settings.dictionaries.length, 1);
  assert.deepEqual(rejected.settings, saved.settings);
  assert.deepEqual(await readSettingsFile(path), saved.settings);
});

test("refuses malformed and oversized files without replacing them", async (t) => {
  const cases = [
    [Buffer.from('{"enabled":'), /invalid JSON/],
    [Buffer.from('{"enabled":true,"dictionaries":[]}'), /tyop\.dictionaries/],
    [Buffer.from("null"), /tyop must be an object/],
    [Buffer.from([0xff]), /encoded data|encoding/i],
    [Buffer.alloc(64 * 1024 + 1, " "), /exceeds/],
  ] as const;
  await Promise.all(cases.map(([original, reason]) => t.test(String(reason), async (subtest) => {
    const root = await fixture(subtest);
    const path = join(root, "settings.json");
    await writeFile(path, original);
    await assert.rejects(readSettingsFile(path), reason);
    await assert.rejects(updateSettingsFile(path, enable), reason);
    assert.deepEqual(await readFile(path), original);
    assert.deepEqual(await readdir(root), ["settings.json"]);
  })));
});

test("refuses symbolic links (including dangling links) and FIFOs", async (t) => {
  const root = await fixture(t);
  const path = join(root, "settings.json");
  const target = join(root, "target.json");
  await writeFile(target, "{}\n");
  await symlink(target, path);
  const assertRejects = async (reason: RegExp) => {
    await assert.rejects(readSettingsFile(path), reason);
    await assert.rejects(updateSettingsFile(path, enable), reason);
  };
  await assertRejects(/symbolic link/);
  assert.equal(await readFile(target, "utf8"), "{}\n");
  await rm(target);
  await assertRejects(/symbolic link/);
  assert.ok((await lstat(path)).isSymbolicLink());
  await rm(path);

  await exec("mkfifo", [path]);
  await assertRejects(/not a regular file/);
  assert.ok((await lstat(path)).isFIFO());
  assert.deepEqual(await readdir(root), ["settings.json"]);
});

test("system dictionaries are saved after the bundled packs, by name", async (t) => {
  const path = join(await fixture(t), "tyop.json");
  await updateSettingsFile(path, { kind: "dictionary", id: "pl_PL", enabled: true });
  await updateSettingsFile(path, { kind: "dictionary", id: "en-US", enabled: false });
  const { settings } = await updateSettingsFile(path, { kind: "dictionary", id: "de_DE", enabled: true });
  assert.deepEqual(settings.dictionaries, ["en-GB", "de_DE", "pl_PL"]);
  assert.deepEqual(await readSettingsFile(path), settings);
});
