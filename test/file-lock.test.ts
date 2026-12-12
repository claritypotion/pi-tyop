import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { withFileLock } from "../src/file-lock.ts";

test("lock cleanup cannot hide a failed update", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tyop-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const updateError = new Error("update failed");
  const failedPath = join(dir, "failed");
  await assert.rejects(withFileLock(failedPath, async () => {
    // A nonempty directory makes rmdir fail regardless of process permissions.
    await writeFile(join(`${failedPath}.lock`, "blocker"), "");
    throw updateError;
  }), (error) => error === updateError);
});

test("lock cleanup returns a successful no-op result with a warning", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tyop-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const path = join(dir, "success");
  const outcome = await withFileLock(path, async () => {
    await writeFile(join(`${path}.lock`, "blocker"), "");
    return "unchanged";
  });
  assert.equal(outcome.result, "unchanged");
  assert.ok(outcome.lockReleaseWarning?.includes(`could not release lock ${path}.lock`));
});

test("a vanished lock warns about unexpected removal, not future timeouts", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tyop-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const path = join(dir, "vanished");
  const outcome = await withFileLock(path, async () => {
    await rm(`${path}.lock`, { recursive: true });
    return "saved";
  });
  assert.equal(outcome.result, "saved");
  const warning = outcome.lockReleaseWarning;
  assert.ok(warning);
  assert.ok(warning.includes(`${path}.lock disappeared before release`));
  assert.doesNotMatch(warning, /time out/);
});

const moduleUrl = new URL("../src/file-lock.ts", import.meta.url).href;
const exec = promisify(execFile);

async function holdLock(t: TestContext, path: string) {
  const script = `
    import { withFileLock } from ${JSON.stringify(moduleUrl)};
    await withFileLock(process.argv[1], async () => {
      process.stdout.write("locked");
      await new Promise(() => setInterval(() => {}, 1000));
    });
  `;
  const child = spawn(process.execPath, ["--input-type=module", "--eval", script, path], { stdio: ["ignore", "pipe", "inherit"] });
  const exited = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  });
  await Promise.race([once(child.stdout, "data"), exited.then(() => assert.fail("lock owner exited before acquiring"))]);
  return { child, exited };
}

test("a paused owner keeps its lock, then two writers recover after it is killed", { timeout: 10_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tyop-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "en.txt");
  const lock = `${path}.lock`;
  const { child, exited } = await holdLock(t, path);
  const before = await readdir(lock);
  assert.ok(child.kill("SIGSTOP"));
  await utimes(lock, 1, 1);
  await assert.rejects(withFileLock(path, async () => assert.fail("stole a live lock")), /Timed out waiting for lock/);
  assert.deepEqual(await readdir(lock), before);
  assert.ok(child.kill("SIGKILL"));
  await exited;

  const script = `
    import { withFileLock } from ${JSON.stringify(moduleUrl)};
    import { mkdir, readFile, rmdir, writeFile } from "node:fs/promises";
    import { setTimeout } from "node:timers/promises";
    const [, path, word] = process.argv;
    await withFileLock(path, async () => {
      await mkdir(path + ".writing");
      const text = await readFile(path, "utf8");
      await setTimeout(100);
      await writeFile(path, text + word);
      await rmdir(path + ".writing");
    });
  `;
  await writeFile(path, "");
  await Promise.all(["a", "b"].map(word => exec(process.execPath, ["--input-type=module", "--eval", script, path, word])));
  assert.match(await readFile(path, "utf8"), /^(ab|ba)$/);
  assert.deepEqual(await readdir(dir), ["en.txt"]);
});

test("an old owner cannot release a replacement lock, even on update failure", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tyop-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await Promise.all([true, false].map(async (fail) => {
    const path = join(dir, fail ? "failed" : "saved");
    const lock = `${path}.lock`;
    let marker: string[] = [];
    const result = withFileLock(path, async () => {
      await rm(lock, { recursive: true });
      await holdLock(t, path);
      marker = await readdir(lock);
      if (fail) throw new Error("update failed");
      return "saved";
    });
    if (fail) await assert.rejects(result, /update failed/);
    else assert.ok((await result).lockReleaseWarning);
    assert.equal(marker.length, 1);
    assert.deepEqual(await readdir(lock), marker);
  }));
});

test("without permission to run the helper, fresh writes work and abandoned locks require manual recovery", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "tyop-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "tyop.json");
  const script = `
    import { withFileLock } from ${JSON.stringify(moduleUrl)};
    import { writeFile } from "node:fs/promises";
    const path = process.argv[1];
    await withFileLock(path, () => writeFile(path, "saved"));
    await withFileLock(path, async () => process.exit(0));
  `;
  await exec(process.execPath, ["--permission", "--allow-fs-read=*", `--allow-fs-write=${dir}`, "--input-type=module", "--eval", script, path]);
  assert.equal(await readFile(path, "utf8"), "saved");
  const lock = `${path}.lock`;
  const before = await readdir(lock);
  assert.equal(before.length, 1);
  await assert.rejects(withFileLock(path, async () => assert.fail("reclaimed an unverified lock")), /close all Pi processes/);
  assert.deepEqual(await readdir(lock), before);
});
