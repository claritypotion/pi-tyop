import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { promisify } from "node:util";
import { PersonalWordFile } from "../src/personal-word-file.ts";
import { normalizePersonalWord } from "../src/word.ts";

const exec = promisify(execFile);

async function fixture(t: TestContext): Promise<{ root: string; path: string; file: PersonalWordFile }> {
  const root = await mkdtemp(join(tmpdir(), "pi-spell-words-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "en.txt");
  return { root, path, file: new PersonalWordFile(path) };
}

test("normalizes only bounded single words with internal apostrophes", () => {
  assert.equal(normalizePersonalWord("PnPM"), "pnpm");
  assert.equal(normalizePersonalWord("I'd’ve"), "i'd've");
  assert.equal(normalizePersonalWord("A".repeat(128)), "a".repeat(128));
  assert.equal(normalizePersonalWord("Cafe\u0301"), "café");
  assert.equal(normalizePersonalWord("ZÜRICH"), "zürich");
  assert.equal(normalizePersonalWord("м’ясо"), "м'ясо");
  for (const input of ["A".repeat(129), "", "--session", "foo bar", "word\n", " word", "word ", "foo2", "re-use", "'foo", "foo’", "foo'’bar"]) {
    assert.equal(normalizePersonalWord(input), undefined, JSON.stringify(input));
  }
});

test("read does not create storage, and the first add creates private storage", async (t) => {
  const { root } = await fixture(t);
  const directory = join(root, "pi-spell", "words");
  const path = join(directory, "en.txt");
  const file = new PersonalWordFile(path);
  assert.deepEqual(await file.read(), new Set());
  await assert.rejects(file.edit("two words", "add"), TypeError);
  assert.deepEqual(await readdir(root), []);
  assert.deepEqual(await file.edit("pnpm", "remove"), { words: new Set(), changed: false });
  await assert.rejects(stat(path), { code: "ENOENT" });
  assert.deepEqual(await file.edit("PnPM", "add"), { words: new Set(["pnpm"]), changed: true });
  assert.equal(await readFile(path, "utf8"), "pnpm\n");
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(directory), ["en.txt"]);
});

test("preserves unrelated bytes and removes every normalized equivalent", async (t) => {
  const { path, file } = await fixture(t);
  const original = "\uFEFF# résumé 🐈\r\nI’d\rKeep\nI'D\r\n\r\n not-a-token \nid\ri’d";
  await writeFile(path, original);
  assert.deepEqual(await file.read(), new Set(["i'd", "keep", "id"]));

  assert.deepEqual(await file.edit("I’D", "remove"), { words: new Set(["keep", "id"]), changed: true });
  const remaining = "\uFEFF# résumé 🐈\r\nKeep\n\r\n not-a-token \nid\r";
  assert.deepEqual(await readFile(path), Buffer.from(remaining));
  assert.deepEqual(await file.edit("We’Re", "add"), { words: new Set(["keep", "id", "we're"]), changed: true });
  assert.deepEqual(await readFile(path), Buffer.from(`${remaining}we're\r\n`));

  await writeFile(path, "\uFEFF# no newline");
  await file.edit("D'you", "add");
  assert.deepEqual(await readFile(path), Buffer.from("\uFEFF# no newline\nd'you\n"));
  await writeFile(path, "\uFEFFword");
  await file.edit("word", "remove");
  assert.deepEqual(await readFile(path), Buffer.from("\uFEFF"));
  await file.edit("word", "add");
  assert.deepEqual(await readFile(path), Buffer.from("\uFEFFword\n"));
});

test("removing the first word does not reinterpret an embedded BOM", async (t) => {
  const { path, file } = await fixture(t);
  await writeFile(path, "first\r\n\uFEFFsecond\nkeep\n");
  assert.deepEqual(await file.read(), new Set(["first", "keep"]));
  assert.deepEqual(await file.edit("first", "remove"), { words: new Set(["keep"]), changed: true });
  assert.equal(await readFile(path, "utf8"), "\r\n\uFEFFsecond\nkeep\n");
  assert.deepEqual(await file.edit("second", "remove"), { words: new Set(["keep"]), changed: false });
});

test("duplicate adds and absent removes leave the file untouched", async (t) => {
  const { path, file } = await fixture(t);
  const original = Buffer.from("\uFEFF# Keep this\r\nCan’t\nCAN'T");
  await writeFile(path, original);
  await utimes(path, 1, 1);
  const before = await stat(path);
  const expected = { words: new Set(["can't"]), changed: false };
  assert.deepEqual(await file.edit("CAN’T", "add"), expected);
  assert.deepEqual(await file.edit("absent", "remove"), expected);
  const after = await stat(path);
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.equal(after.ctimeMs, before.ctimeMs);
  assert.deepEqual(await readFile(path), original);
});

test("serializes concurrent editors in the same process and in other processes", async (t) => {
  const { root, path, file } = await fixture(t);
  const moduleUrl = new URL("../src/personal-word-file.ts", import.meta.url).href;
  const script = `
    import { PersonalWordFile } from ${JSON.stringify(moduleUrl)};
    const file = new PersonalWordFile(process.argv[1]);
    for (const word of process.argv.slice(2)) await file.edit(word, "add");
  `;
  const first = ["alpha", "bravo", "charlie"];
  const second = ["delta", "echo", "foxtrot"];
  await Promise.all([
    exec(process.execPath, ["--input-type=module", "--eval", script, path, ...first]),
    exec(process.execPath, ["--input-type=module", "--eval", script, path, ...second]),
    file.edit("golf", "add"),
    new PersonalWordFile(path).edit("hotel", "add"),
  ]);
  assert.deepEqual(await file.read(), new Set([...first, ...second, "golf", "hotel"]));
  assert.deepEqual(await readdir(root), ["en.txt"]);
});

test("rejects oversized reads and writes, and malformed UTF-8 without changing data", async (t) => {
  const { root, path, file } = await fixture(t);
  const oversized = Buffer.alloc(64 * 1024 + 1, "x");
  const invalid = Buffer.from([0x61, 0x0a, 0xed, 0xa0, 0x80]);
  const rejectsWithoutChanges = async (data: Buffer, error: RegExp) => {
    await writeFile(path, data);
    await assert.rejects(file.read(), error);
    await assert.rejects(file.edit("word", "add"), error);
    assert.deepEqual(await readFile(path), data);
    assert.deepEqual(await readdir(root), ["en.txt"]);
  };
  await rejectsWithoutChanges(oversized, /exceeds/);
  await rejectsWithoutChanges(invalid, /encoded data|encoding/i);

  const full = Buffer.from("#" + "é".repeat(32767) + "\n");
  await writeFile(path, full);
  assert.deepEqual(await file.read(), new Set());
  await assert.rejects(file.edit("word", "add"), /exceeds/);
  assert.deepEqual(await readFile(path), full);
  assert.deepEqual(await readdir(root), ["en.txt"]);
});

test("refuses symlinks (even when dangling), directories and FIFOs", async (t) => {
  const { root, path, file } = await fixture(t);
  const target = join(root, "target");
  await writeFile(target, "keep\n");
  await symlink(target, path);
  await assert.rejects(file.read(), { code: "ELOOP" });
  await assert.rejects(file.edit("word", "add"), { code: "ELOOP" });
  assert.equal(await readFile(target, "utf8"), "keep\n");
  await rm(target);
  await assert.rejects(file.read(), { code: "ELOOP" });
  await rm(path);
  await mkdir(path);
  await assert.rejects(file.read(), /not a regular file/);
  await assert.rejects(file.edit("word", "add"), /not a regular file/);
  await rm(path, { recursive: true });
  await exec("mkfifo", [path]);
  await assert.rejects(file.read(), /not a regular file/);
});

test("waits boundedly without stealing a stale lock or changing the file", async (t) => {
  const { path, file } = await fixture(t);
  const lock = `${path}.lock`;
  await writeFile(path, "keep\n");
  await mkdir(lock);
  const before = await stat(lock);
  assert.deepEqual(await file.read(), new Set(["keep"]));
  const start = performance.now();
  await assert.rejects(file.edit("word", "add"), (error) => error instanceof Error
    && error.message.includes(`Timed out waiting for lock: ${lock}`)
    && error.message.includes("close all Pi processes using this agent directory before removing it"));
  assert.ok(performance.now() - start < 5000);
  assert.equal((await stat(lock)).ino, before.ino);
  assert.equal(await readFile(path, "utf8"), "keep\n");
  await rm(lock, { recursive: true });
  assert.deepEqual(await file.edit("word", "add"), { words: new Set(["keep", "word"]), changed: true });
});
